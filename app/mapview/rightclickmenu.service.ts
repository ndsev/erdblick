import { Injectable } from "@angular/core";
import {displayFeatureId} from "../inspection/feature-identity.model";
import { MenuItem } from "primeng/api";
import { BehaviorSubject, Subject } from "rxjs";
import { DiagnosticsFacadeService } from "../diagnostics/diagnostics-facade.service";
import { PerformanceDiagnosticsScope } from "../diagnostics/diagnostics.model";
import { InspectionPanelService } from "../inspection/inspection-panel.service";
import { InspectionSelectionService } from "../inspection/inspection-selection.service";
import { type TileFeatureId } from "../inspection/inspection.model";
import { Color, HeightReference, Rectangle } from "../integrations/geo.adapter";
import { coreLib } from "../integrations/wasm.adapter";
import { parseMapPartitionKey } from "../mapdata/partition.model";
import { ExternalViewerLocation, ExternalViewerService } from "../navigation/external-viewer.service";
import type { FeatureSearchMapLayerRef } from "../search/search-definition.model";
import { SearchService } from "../search/search.service";
import { InfoMessageService } from "../diagnostics/info.service";
import { AppStateService } from "../appstate/appstate.service";
import type { RenderNavigationTarget } from "./render-view.model";

/** One selectable source-data tile candidate shown in the context-menu flow. */
export interface SourceDataDropdownOption {
    id: number | string,
    name: string,
    disabled?: boolean
    tileLevel?: number;
}

/** Rectangle payload that the views use to render a temporary tile outline. */
export interface TileOutlinePayload {
    rectangle: {
        coordinates: {
            west: number;
            south: number;
            east: number;
            north: number;
        };
        [key: string]: unknown;
    };
}

/** View-local search scope prepared when the user opens the map context menu. */
export interface FeatureSearchContextMenuScope {
    viewIndex: number;
    selectedMapLayers: FeatureSearchMapLayerRef[];
}

/** One grouped tile-diagnostics action prepared for the current right-click context. */
export interface TileDiagnosticsMenuOption {
    tileId: string;
    level: number;
    layers: PerformanceDiagnosticsScope["layers"];
}

/** Transient first-person action offered by the context menu for one render view. */
export type FirstPersonViewMenuContext =
    | { viewIndex: number; active: true }
    | { viewIndex: number; active: false; target: RenderNavigationTarget };

/** View-scoped first-person request emitted when a context-menu action is selected. */
export type FirstPersonViewMenuRequest =
    | { viewIndex: number; action: "enter"; target: RenderNavigationTarget }
    | { viewIndex: number; action: "exit" };

/** One flat context-menu row retaining its topmost concrete tile hit. */
interface PickedFeatureMenuRow {
    identity: string;
    feature: TileFeatureId;
    mapIdLabel: string;
    editDrawing?: () => void;
}

@Injectable({ providedIn: "root" })
/**
 * Owns the dynamic right-click menu content for the map view.
 * The service tracks source-data context so the menu can offer quick repeat actions across tiles.
 */
export class RightClickMenuService {

    menuItems: BehaviorSubject<MenuItem[]> = new BehaviorSubject<MenuItem[]>([]);
    preferredTileIdForSourceData: number | null = null;
    sourceDataRequestViewId?: string;
    lastInspectedTileSourceDataOption: BehaviorSubject<{ tileId: number, mapId: string, layerId: string } | null> =
        new BehaviorSubject<{ tileId: number, mapId: string, layerId: string } | null>(null);
    closeContextMenus: Subject<void> = new Subject<void>();
    tileIdsForSourceData: Subject<SourceDataDropdownOption[]> = new Subject<SourceDataDropdownOption[]>();
    tileOutline: Subject<TileOutlinePayload | null> = new Subject<TileOutlinePayload | null>();
    customTileAndMapId: Subject<[string, string]> = new Subject<[string, string]>();
    firstPersonViewRequests: Subject<FirstPersonViewMenuRequest> = new Subject<FirstPersonViewMenuRequest>();
    private tileDiagnosticsOptions: TileDiagnosticsMenuOption[] = [];
    private sourceDataDialogVisible = false;
    private sourceDataShortcut: { tileId: number, mapId: string, layerId: string } | null = null;
    private featureSearchScope: FeatureSearchContextMenuScope | null = null;
    private externalViewerLocation: ExternalViewerLocation | null = null;
    private firstPersonViewContext: FirstPersonViewMenuContext | null = null;
    private pickedFeatureRows: PickedFeatureMenuRow[] = [];

    /** Seeds the default menu and keeps the “inspect last layer” shortcut synchronized with context. */
    constructor(private stateService: AppStateService,
        private featureSearchService: SearchService,
        private infoMessageService: InfoMessageService,
        private diagnostics: DiagnosticsFacadeService,
        private externalViewerService: ExternalViewerService,
        private inspectionSelection: InspectionSelectionService,
        public readonly inspectionState: InspectionPanelService) {
        this.rebuildMenuItems();
        this.tileIdsForSourceData.subscribe(tileIds => {
            this.sourceDataShortcut = null;
            const lastOption = this.lastInspectedTileSourceDataOption.getValue();
            if (lastOption) {
                const tileId = this.preferredSourceDataTile(tileIds);
                if (tileId) {
                    this.sourceDataShortcut = {
                        tileId: Number(tileId.id),
                        mapId: lastOption.mapId,
                        layerId: lastOption.layerId
                    };
                }
            }
            this.rebuildMenuItems();
        });
    }

    /** Requests every map view to hide its PrimeNG context menu before another one opens. */
    closeAllContextMenus(): void {
        this.closeContextMenus.next();
    }

    /** Returns whether the source-data picker dialog is currently visible. */
    isSourceDataDialogOpen(): boolean {
        return this.sourceDataDialogVisible;
    }

    /** Opens the source-data picker dialog. */
    openTileSourceDataDialog(): void {
        this.sourceDataDialogVisible = true;
    }

    /** Closes the source-data picker dialog. */
    closeTileSourceDataDialog(): void {
        this.sourceDataDialogVisible = false;
    }

    /** Opens a picker result with its original view policy and remembers the chosen layer. */
    inspectTileSourceData(selection: {tileId: number, mapId: string, layerId: string}, requestViewId?: string): void {
        if (requestViewId && !this.inspectionState.state.viewSettings.viewIds.includes(requestViewId)) {
            this.infoMessageService.showInfo("The source view is no longer available.");
            return;
        }
        this.inspectionState.setSelection({
            mapTileKey: coreLib.getSourceDataLayerKey(selection.mapId, selection.layerId, selection.tileId)
        }, undefined, false, false, requestViewId);
        this.lastInspectedTileSourceDataOption.next(selection);
    }

    /** Updates the context-menu action that starts a view-scoped feature search. */
    setFeatureSearchScope(scope: FeatureSearchContextMenuScope | null): void {
        this.featureSearchScope = scope;
        this.rebuildMenuItems();
    }

    /** Replaces the tile-scoped Performance Diagnostics entries for the current context. */
    setTileDiagnosticsOptions(options: TileDiagnosticsMenuOption[]): void {
        this.tileDiagnosticsOptions = [...options];
        this.rebuildMenuItems();
    }

    /** Sets the exact WGS84 position represented by the currently open context menu. */
    setExternalViewerLocation(location: ExternalViewerLocation | null): void {
        this.externalViewerLocation = location;
        this.rebuildMenuItems();
    }

    /** Sets the ephemeral first-person action represented by the currently open context menu. */
    setFirstPersonViewContext(context: FirstPersonViewMenuContext | null): void {
        this.firstPersonViewContext = context;
        this.rebuildMenuItems();
    }

    /**
     * Replaces the ordered first-section rows from a desktop drill-pick.
     * Keeps the first concrete hit for each map/layer/feature identity, ignoring
     * partition in deduplication. The caller supplies hit order and any pick limit.
     */
    setPickedFeatures(features: TileFeatureId[], editAction?: (feature: TileFeatureId) => (() => void) | undefined): void {
        const rows: PickedFeatureMenuRow[] = [];
        const seen = new Set<string>();
        for (const feature of features) {
            const [mapId, layerId] = parseMapPartitionKey(
                coreLib,
                feature.mapTileKey
            );
            const identity = JSON.stringify([mapId, layerId, feature.featureId]);
            if (seen.has(identity)) {
                continue;
            }
            seen.add(identity);
            rows.push({
                identity,
                feature,
                editDrawing: editAction?.(feature),
                mapIdLabel: mapId.slice(mapId.lastIndexOf("/") + 1)
            });
        }
        this.pickedFeatureRows = rows;
        this.rebuildMenuItems();
    }

    /**
     * Chooses the best source-data tile candidate for the current context.
     * Prefer an enabled explicit choice, then the first enabled candidate at the
     * last inspected level, then the last enabled entry. The caller must order
     * candidates from shallow to deep for that final choice to mean deepest.
     */
    preferredSourceDataTile(tileIds: SourceDataDropdownOption[]): SourceDataDropdownOption | undefined {
        if (this.preferredTileIdForSourceData !== null) {
            const preferredTile = tileIds.find(tileId => tileId.id === this.preferredTileIdForSourceData && !tileId.disabled);
            if (preferredTile) {
                return preferredTile;
            }
        }

        const lastOption = this.lastInspectedTileSourceDataOption.getValue();
        if (lastOption) {
            const level = coreLib.getTileLevel(lastOption.tileId);
            const matchingTile = tileIds.find(tileId => tileId.tileLevel === level && !tileId.disabled);
            if (matchingTile) {
                return matchingTile;
            }
        }

        for (let index = tileIds.length - 1; index >= 0; index--) {
            const tileId = tileIds[index];
            if (!tileId.disabled) {
                return tileId;
            }
        }
        return undefined;
    }

    /** Publishes a temporary outline rectangle for a tile id, mainly for source-data picking. */
    outlineTile(tileId: number, color: Color = Color.HOTPINK) {
        const tileBox = coreLib.getTileBox(tileId);
        this.tileOutline.next({
            rectangle: {
                coordinates: Rectangle.fromDegrees(...tileBox),
                height: HeightReference.CLAMP_TO_GROUND,
                material: color.withAlpha(0.2),
                outline: true,
                outlineWidth: 3.,
                outlineColor: color
            }
        });
    }

    /** Rebuilds context-menu items from the latest source-data, diagnostics, and search scopes. */
    private rebuildMenuItems(): void {
        const items: MenuItem[] = [];
        if (this.pickedFeatureRows.length) {
            const inspectable = this.pickedFeatureRows.filter(row => !row.editDrawing);
            if (inspectable.length > 1) {
                items.push(this.selectAllPickedFeaturesMenuItem(inspectable));
            }
            items.push(...this.pickedFeatureRows.map((row, index) =>
                this.pickedFeatureMenuItem(row, index)));
            items.push({ separator: true });
        }
        items.push(...this.sourceDataMenuItems());
        if (this.firstPersonViewContext) {
            items.push({ separator: true }, this.firstPersonViewMenuItem(this.firstPersonViewContext));
        }
        if (this.externalViewerLocation && this.externalViewerService.providers.length) {
            items.push({ separator: true }, this.externalViewerMenuItem(this.externalViewerLocation));
        }
        if (this.tileDiagnosticsOptions.length) {
            items.push({ separator: true });
            for (const option of this.tileDiagnosticsOptions) {
                items.push(this.tileDiagnosticsMenuItem(option));
            }
        }
        if (this.featureSearchScope) {
            items.push({ separator: true }, this.featureSearchMenuItem(this.featureSearchScope));
        }
        this.menuItems.next(items);
    }

    /** Builds one direct feature-inspection row in rendered hit order. */
    private pickedFeatureMenuItem(row: PickedFeatureMenuRow, index: number): MenuItem {
        return {
            id: row.identity,
            automationId: row.editDrawing ? `edit-drawing-${index}` : `inspect-picked-feature-${index}`,
            label: (row.editDrawing ? "Edit drawing · " : "") + displayFeatureId(row.feature, true),
            mapIdLabel: row.mapIdLabel,
            hoverFeature: row.feature,
            command: row.editDrawing ?? (() => this.inspectionSelection.inspectFeatureIds([row.feature]))
        };
    }

    /** Builds the explicit multi-selection action for all current deduplicated picks under the cursor. */
    private selectAllPickedFeaturesMenuItem(rows: PickedFeatureMenuRow[]): MenuItem {
        return {
            automationId: "inspect-all-picked-features",
            label: "Select all",
            icon: "pi pi-list-check",
            title: `Select all ${rows.length} features under the cursor`,
            command: () => this.inspectionSelection.inspectFeatureIds(
                rows.map(row => row.feature))
        };
    }

    /** Builds the enter or exit first-person action for the view that opened the menu. */
    private firstPersonViewMenuItem(context: FirstPersonViewMenuContext): MenuItem {
        if (context.active) {
            return {
                label: "Exit First Person View",
                icon: "pi pi-sign-out",
                command: () => this.firstPersonViewRequests.next({
                    viewIndex: context.viewIndex,
                    action: "exit"
                })
            };
        }
        return {
            label: "Show First Person View",
            icon: "pi pi-eye",
            command: () => this.firstPersonViewRequests.next({
                viewIndex: context.viewIndex,
                action: "enter",
                target: context.target
            })
        };
    }

    /** Builds the provider submenu for the exact right-click position. */
    private externalViewerMenuItem(location: ExternalViewerLocation): MenuItem {
        return {
            label: "Open in…",
            icon: "pi pi-external-link",
            items: this.externalViewerService.providers.map(provider => ({
                label: provider.name,
                icon: "pi pi-map-marker",
                command: () => this.externalViewerService.open(provider, location)
            }))
        };
    }

    /** Returns the source-data actions for the currently prepared context. */
    private sourceDataMenuItems(): MenuItem[] {
        if (!this.sourceDataShortcut) {
            return [this.sourceDataPickerMenuItem()];
        }
        return [
            this.buildLastInspectedSourceDataMenuItem(this.sourceDataShortcut),
            this.sourceDataPickerMenuItem()
        ];
    }

    /** Builds the source-data picker action for the currently prepared tile candidates. */
    private sourceDataPickerMenuItem(): MenuItem {
        return {
            label: 'Inspect Source Data for Tile',
            icon: 'pi pi-database',
            command: () => {
                this.openTileSourceDataDialog();
            }
        };
    }

    /** Builds a shortcut that reuses the last inspected source-data layer for the current tile. */
    private buildLastInspectedSourceDataMenuItem(sourceDataParams: { tileId: number, mapId: string, layerId: string }): MenuItem {
        const requestViewId = this.sourceDataRequestViewId;
        return {
            label: 'Inspect Source Data with Last Layer',
            icon: 'pi pi-database',
            command: () => {
                this.inspectTileSourceData(sourceDataParams, requestViewId);
            }
        };
    }

    /** Builds a tile-scoped Performance Diagnostics action for one grouped tile option. */
    private tileDiagnosticsMenuItem(option: TileDiagnosticsMenuOption): MenuItem {
        return {
            label: `Diagnostics for Tile ${option.tileId}`,
            icon: 'pi pi-chart-line',
            command: () => {
                this.diagnostics.openPerformanceDialog({
                    tileIds: [option.tileId],
                    layers: option.layers,
                    source: 'context-menu'
                });
            }
        };
    }

    /** Returns the feature-search action for the currently prepared view scope. */
    private featureSearchMenuItem(scope: FeatureSearchContextMenuScope): MenuItem {
        const disabled = !scope.selectedMapLayers.length;
        return {
            label: disabled ? 'No loaded feature data in this view' : 'Search all features in this view',
            icon: 'pi pi-search',
            disabled,
            command: () => {
                if (!scope.selectedMapLayers.length) {
                    return;
                }
                this.featureSearchService.run("true", {
                    selectedMapLayers: scope.selectedMapLayers,
                    selectedViewIndices: [scope.viewIndex],
                    selectedMapLayersManual: true
                });
                this.infoMessageService.showInfo("Started search in this view");
            }
        };
    }
}
