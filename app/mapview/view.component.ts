import {GeolocationState} from "../geolocation/geolocation.state";
import {
    AfterViewInit,
    ChangeDetectorRef,
    Component,
    ElementRef,
    input,
    InputSignal,
    NgZone,
    OnDestroy,
    OnInit,
    ViewChild
} from "@angular/core";
import { MenuItem } from "primeng/api";
import { ContextMenu } from "primeng/contextmenu";
import { combineLatest, Subscription } from "rxjs";
import { filter } from "rxjs/operators";
import { CoordinatesService } from "../coordinates/coordinates.service";
import { environment } from "../environments/environment";
import { InfoMessageService } from "../diagnostics/info.service";
import { InspectionSelectionService } from "../inspection/inspection-selection.service";
import { type TileFeatureId } from "../inspection/inspection.model";
import { InspectionPanelService } from "../inspection/inspection-panel.service";
import { inspectionValueBubbleClasses } from "../inspection/inspection-value-bubble.presentation";
import { coreLib } from "../integrations/wasm.adapter";
import { CacheResetService } from "../mapdata/cache-reset.service";
import {
    HoverDetailService,
    type HoverDetailField,
    type HoverFeatureDetails
} from "../mapdata/hover-detail.service";
import { MapDataService } from "../mapdata/mapdata.service";
import { MapTileStreamService } from "../mapdata/map-tile-stream.service";
import { SearchService } from "../search/search.service";
import { JumpTargetService } from "../navigation/jump.service";
import { AppConfigService } from "../config/appconfig.service";
import { AppModeService } from "../config/appmode.service";
import { deepEquals } from "../appstate/appstate.model";
import { AppStateService } from "../appstate/appstate.service";
import { KeyboardService } from "../keyboard/keyboard.service";
import {
    StyleValidationReportService
} from "../mapstyle/style-validation-report.service";
import { MapStyleService } from "../mapstyle/mapstyle.service";
import { DeckMapView2D } from "./deck/deck-view2d.controller";
import { DeckMapView3D } from "./deck/deck-view3d.controller";
import {
    TileSubsetLayerRenderService
} from "./deck/tile-subset-layer-render.service";
import { MapViewState } from "./mapview.state";
import { MapViewService, ViewRecalculationReason } from "./mapview.service";
import {
    IRenderView,
    MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT,
    RenderNavigationTarget
} from "./render-view.model";
import {
    FirstPersonViewMenuRequest,
    RightClickMenuService,
    SourceDataDropdownOption,
    TileDiagnosticsMenuOption
} from "./rightclickmenu.service";
import {
    ViewLayerDiagnosticsService
} from "./view-layer-diagnostics.service";
import { ViewLayerController } from "./view-layer.controller";

interface PreparedContextMenuPosition {
    screenPos: { x: number; y: number };
    cartographic: { lon: number; lat: number; alt: number };
    navigationTarget?: RenderNavigationTarget;
    featureIds: TileFeatureId[];
}

@Component({
    selector: 'map-view',
    template: `
        <div #viewer
             [ngClass]="{'border': outlined}"
             [id]="canvasId"
             [attr.data-testid]="canvasId"
             class="mapviewer-renderlayer"
             [style.--erdblick-map-bg]="'#' + viewSettings.backgroundState.getValue(viewIndex()).color"
             style="z-index: 0"></div>
        @if (viewerInitError) {
            <div class="mapviewer-error-state" role="alert">
                <span class="material-symbols-outlined">warning</span>
                <div>
                    <strong>Map renderer unavailable</strong>
                    <p>{{ viewerInitError }}</p>
                </div>
            </div>
        }
        @if (mapView?.isFirstPersonViewActive()) {
            <p-button class="first-person-exit-button"
                      [attr.data-testid]="'exit-first-person-view-' + viewIndex()"
                      label="Exit First Person View"
                      severity="primary"
                      size="small"
                      (onClick)="exitFirstPersonView()">
                <ng-template #icon let-iconClass="class">
                    <span [class]="iconClass + ' material-symbols-outlined'">ar_on_you</span>
                </ng-template>
            </p-button>
        }
        @if (!environment.visualizationOnly && showSyncMenu) {
            <p-buttonGroup class="viewsync-select" data-testid="viewsync-select">
                @for (option of viewSettings.syncOptions; track option.code) {
                    <p-toggleButton onIcon="" offIcon=""
                                    [ngModel]="isSyncOptionSelected(option.code)"
                                    [ngClass]="{'green': isSyncOptionSelected(option.code)}"
                                    (ngModelChange)="onSyncOptionToggle(option.code, $event)"
                                    onLabel="" offLabel="" pTooltip="{{option.tooltip}}" tooltipPosition="bottom">
                        <ng-template #icon>
                            <span class="material-symbols-outlined">{{ option.icon }}</span>
                        </ng-template>
                    </p-toggleButton>
                }
            </p-buttonGroup>
        }
        @if (!appModeService.isVisualizationOnly && !isNarrow) {
            <p-contextMenu #viewerContextMenu [model]="menuItems" (onShow)="onContextMenuShow()"
                           (onHide)="onContextMenuHide()" appendTo="body">
                <ng-template #item let-item>
                    <a pRipple class="p-contextmenu-item-link"
                       [attr.data-automationid]="item.automationId"
                       [attr.title]="item.title"
                       (mouseenter)="onContextMenuItemHover(item)"
                       (mouseleave)="onContextMenuItemHoverExit(item)">
                        @if (item.icon) {
                            <span class="p-contextmenu-item-icon" [ngClass]="item.icon"></span>
                        }
                        @if (item.mapIdLabel) {
                            <p-tag class="picked-feature-map-tag"
                                   severity="contrast"
                                   [rounded]="true"
                                   [value]="item.mapIdLabel"/>
                        }
                        <span class="p-contextmenu-item-label">{{ item.label }}</span>
                        @if (item.items?.length) {
                            <span class="p-contextmenu-submenu-icon pi pi-angle-right"></span>
                        }
                    </a>
                </ng-template>
            </p-contextMenu>
        }
        @if (!appModeService.isVisualizationOnly) {
            <sourcedatadialog></sourcedatadialog>
        }
        @defer (when mapView) {
            <erdblick-view-ui [mapView]="mapView!" [is2D]="is2DMode"></erdblick-view-ui>
        }
        @if (hoverDetailsContent.length) {
            <div class="feature-hover-hud hover-label-surface"
                 role="tooltip"
                 [style.left.px]="hoverHudCenterX"
                 [style.--hover-hud-layout-width]="hoverHudMaxWidth + 'px'">
                @for (feature of hoverDetailsContent; track feature.featureId) {
                    <div class="hover-label-feature">
                        @if (feature.showFeatureId) {
                            <span class="hover-label-feature-id">{{ feature.featureId }}</span>
                        }
                        @for (field of feature.fields; track $index) {
                            <span class="hover-label-field"
                                  [ngClass]="hoverValuePillClasses(field)">
                                <span class="hover-label-key">{{ field.key }}</span>
                                <span class="hover-label-value">{{ field.value }}</span>
                            </span>
                        }
                    </div>
                }
            </div>
        }
    `,
    standalone: false
})
/**
 * Host component for one interactive map view.
 * It owns renderer setup/teardown, hover UI, right-click context-menu preparation,
 * and view-local mode toggles. Its layer controller survives renderer generations;
 * rebuilds are serialized and obsolete generations cannot be installed.
 */
export class MapViewComponent implements AfterViewInit, OnDestroy, OnInit {
    private static readonly RIGHT_DRAG_SUPPRESS_THRESHOLD_PX = 4;
    private static readonly SOURCE_DATA_TILE_LEVEL_COUNT = 16;
    private static readonly WEBGL_SETUP_HINT =
        "Ensure WebGL2 is available and browser hardware acceleration is enabled. " +
        "If hardware acceleration is unavailable, switch the browser to a supported software WebGL renderer " +
        "(this is controlled by the browser). Reload the page afterwards.";
    protected readonly isSyncOptionSelected = (code: string) => this.viewSettings.viewSync.includes(code);

    subscriptions: Subscription[] = [];
    menuItems: MenuItem[] = [];
    is2DMode: boolean = false;
    mapView?: IRenderView;
    viewerInitError = "";
    viewIndex: InputSignal<number> = input.required<number>();
    outlined: boolean = false;
    showSyncMenu: boolean = false;
    isNarrow: boolean = false;
    @ViewChild('viewer', { static: true }) viewerElement!: ElementRef<HTMLDivElement>;

    private modeSubscription?: Subscription;
    private hoverSubscription?: Subscription;
    private firstPersonViewActiveSubscription?: Subscription;
    private firstPersonViewRequestSubscription?: Subscription;
    private rendererInvalidatedSubscription?: Subscription;
    private unregisterRenderView?: () => void;
    private mediaQueryList?: MediaQueryList;
    private mediaQueryChangeListener?: (event: MediaQueryListEvent) => void;
    private deckAntialiasingEnabled = true;
    private semanticCompositingEnabled = true;
    private contextMenuVisible = false;
    private pendingContextMenuOpenEvent: { clientX: number; clientY: number; pageX: number; pageY: number } | null = null;
    private pendingContextMenuOpenTimeout?: ReturnType<typeof setTimeout>;
    private rightPressStart: { x: number; y: number } | null = null;
    private rightPressMoved = false;
    private contextMenuPickSerial = 0;
    private viewerPointerDownCapture?: (event: PointerEvent) => void;
    private viewerPointerMoveCapture?: (event: PointerEvent) => void;
    private viewerPointerUpCapture?: (_event: PointerEvent) => void;
    private viewerPointerCancelCapture?: (_event: PointerEvent) => void;
    private viewerContextMenuCapture?: (event: MouseEvent) => void;
    private layoutResizePrepareListener?: (event: Event) => void;
    private hoverHudLayoutObserver?: ResizeObserver;
    private viewerSetupGeneration = 0;
    private viewerSetupQueue: Promise<void> = Promise.resolve();
    private initializingMapView?: IRenderView;
    private layerController?: ViewLayerController;
    private cacheResetSubscription?: Subscription;

    @ViewChild('viewerContextMenu') viewerContextMenu?: ContextMenu;
    hoverDetailsContent: HoverFeatureDetails[] = [];
    hoverHudCenterX = 0;
    hoverHudMaxWidth = 0;
    private lastHoverFeatureIds: TileFeatureId[] = [];

    /**
     * Constructs the host component for one deck-backed view, wiring in the shared
     * map, search, config, and input services the renderer depends on.
     */
    constructor(public mapService: MapDataService,
        public mapViewState: MapViewService,
        public tileStream: MapTileStreamService,
        public inspectionSelection: InspectionSelectionService,
        public featureSearchService: SearchService,
        public stateService: AppStateService,
        public jumpService: JumpTargetService,
        public keyboardService: KeyboardService,
        public menuService: RightClickMenuService,
        public coordinatesService: CoordinatesService,
        public appModeService: AppModeService,
        public configService: AppConfigService,
        private styleService: MapStyleService,
        private subsetRenderService: TileSubsetLayerRenderService,
        private cacheResetService: CacheResetService,
        private hoverDetails: HoverDetailService,
        private viewLayerDiagnostics: ViewLayerDiagnosticsService,
        private styleValidationReports: StyleValidationReportService,
        private infoMessages: InfoMessageService,
        private cdr: ChangeDetectorRef,
        private ngZone: NgZone,
        public readonly viewSettings: MapViewState,
        public readonly inspectionState: InspectionPanelService,
        public readonly locationState: GeolocationState
    ) {
        this.subscriptions.push(
            this.viewSettings.focusedViewChanges.subscribe(focusedViewIndex => {
                this.outlined = this.viewSettings.numViews > 1 && this.mapView?.viewIndex === focusedViewIndex;
            })
        );
    }

    /** Mirrors one sync toggle button back into the canonical view-sync selection. */
    onSyncOptionToggle(code: string, enabled: boolean): void {
        const nextSelection = enabled
            ? [...this.viewSettings.viewSync, code]
            : this.viewSettings.viewSync.filter(currentCode => currentCode !== code);
        this.viewSettings.updateSelectedSyncOptions(nextSelection);
    }

    /** Registers menu subscriptions and viewport-size listeners once the component inputs are available. */
    ngOnInit() {
        this.layerController = this.ngZone.runOutsideAngular(() =>
            new ViewLayerController(
                this.viewIndex(),
                this.mapService,
                this.mapViewState,
                this.tileStream,
                this.styleService,
                this.subsetRenderService,
                this.featureSearchService,
                this.inspectionSelection,
                this.hoverDetails,
                this.viewLayerDiagnostics,
                this.styleValidationReports,
                this.ngZone,
                this.infoMessages
            )
        );
        this.cacheResetSubscription =
            this.cacheResetService.completed$.subscribe(mapId => {
                this.layerController?.refreshMap(mapId);
            });
        this.subscriptions.push(
            this.mapViewState.beforeViewRemoval.subscribe(({ cameras }) => {
                if (this.mapView) {
                    cameras.set(this.viewIndex(), this.mapView.prepareForViewRemoval());
                }
                this.initializingMapView?.prepareForViewRemoval();
                this.disposeView();
            }),
            this.menuService.menuItems.subscribe(items => {
                this.menuItems = [...items];
                if (this.viewSettings.numViews === 1) {
                    this.menuItems.push({
                        label: 'Split View',
                        icon: 'pi pi-plus',
                        command: () => {
                            this.viewSettings.numViews += 1;
                        }
                    });
                } else {
                    this.menuItems.push({
                        label: 'Close View',
                        icon: 'pi pi-times',
                        command: () => {
                            this.mapViewState.removeView(this.viewIndex());
                        }
                    });
                }
            })
        );
        this.subscriptions.push(
            this.menuService.closeContextMenus.subscribe(() => {
                this.pendingContextMenuOpenEvent = null;
                this.clearPendingContextMenuOpenTimeout();
                this.viewerContextMenu?.hide();
            })
        );
        this.subscriptions.push(this.hoverDetails.valuesChanged.subscribe(mapTileKey => {
            if (!this.lastHoverFeatureIds.length ||
                (mapTileKey && !this.lastHoverFeatureIds.some(feature =>
                    feature.mapTileKey === mapTileKey))) {
                return;
            }
            this.refreshHoverDetailsHud();
        }));
        this.firstPersonViewRequestSubscription = this.menuService.firstPersonViewRequests.subscribe(request => {
            if (request.viewIndex !== this.viewIndex()) {
                return;
            }
            this.applyFirstPersonViewRequest(request);
        });
        this.mediaQueryList = window.matchMedia('(max-width: 56em)');
        this.isNarrow = this.mediaQueryList.matches;
        this.mediaQueryChangeListener = (event: MediaQueryListEvent) => {
            this.isNarrow = event.matches;
            this.mapView?.setDesktopDrillPickingEnabled(!event.matches);
            this.cdr.markForCheck();
        };
        this.mediaQueryList.addEventListener('change', this.mediaQueryChangeListener);
        this.layoutResizePrepareListener = () => {
            if (!this.mapView) {
                return;
            }
            const rect = this.viewerElement?.nativeElement.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) {
                return;
            }
            this.ngZone.runOutsideAngular(() => {
                this.mapView?.prepareForLayoutResize({
                    width: rect.width,
                    height: rect.height
                });
            });
        };
        window.addEventListener(MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT, this.layoutResizePrepareListener);
    }

    /** Recreates the renderer when projection or construction-time rendering preferences change. */
    ngAfterViewInit() {
        const viewerLayout = this.viewerElement.nativeElement.closest<HTMLElement>(".viewer-layout");
        if (viewerLayout) {
            const updateHoverHudBounds = () => {
                const rect = viewerLayout.getBoundingClientRect();
                this.hoverHudCenterX = rect.left + rect.width / 2;
                this.hoverHudMaxWidth = Math.max(0, rect.width - 16);
                this.cdr.markForCheck();
            };
            this.hoverHudLayoutObserver = new ResizeObserver(updateHoverHudBounds);
            this.hoverHudLayoutObserver.observe(viewerLayout);
            updateHoverHudBounds();
        }
        this.setupViewerContextMenuHandling();
        const logicalViewId = this.viewSettings.viewIdAt(this.viewIndex());
        this.modeSubscription = combineLatest([
            this.stateService.ready.pipe(filter(ready => ready)),
            this.stateService.observe(() => this.viewSettings.viewIds.includes(logicalViewId) ? [
                this.viewSettings.mode2dState.getValue(logicalViewId),
                this.viewSettings.deckAntialiasingEnabled,
                this.viewSettings.semanticCompositingEnabled
            ] as const : undefined, deepEquals).pipe(filter(value => value !== undefined))
        ]).subscribe(([_, [mode2d, antialiasingEnabled, semanticCompositingEnabled]]) => {
            const needsRebuild =
                this.is2DMode !== mode2d ||
                this.deckAntialiasingEnabled !== antialiasingEnabled ||
                this.semanticCompositingEnabled !== semanticCompositingEnabled || !this.mapView;
            this.is2DMode = mode2d;
            this.deckAntialiasingEnabled = antialiasingEnabled;
            this.semanticCompositingEnabled = semanticCompositingEnabled;
            if (needsRebuild) {
                this.initializeViewer(mode2d);
            }
        });
    }

    /** Handles context-menu teardown and queued reopen requests when the menu is toggled while already open. */
    onContextMenuHide() {
        this.contextMenuVisible = false;
        this.inspectionSelection.setHoveredFeatures([]);
        if (this.pendingContextMenuOpenEvent && this.viewerContextMenu) {
            const event = this.pendingContextMenuOpenEvent;
            this.pendingContextMenuOpenEvent = null;
            this.pendingContextMenuOpenTimeout = setTimeout(() => {
                this.pendingContextMenuOpenTimeout = undefined;
                this.openContextMenu(this.viewerContextMenu!, event);
            }, 0);
            return;
        }
        this.resetPreparedSourceData(false, false);
        this.menuService.setFeatureSearchScope(null);
        if (!this.menuService.isSourceDataDialogOpen()) {
            this.menuService.tileOutline.next(null);
        }
    }

    /** Tracks whether the PrimeNG context menu is currently visible. */
    onContextMenuShow() {
        this.contextMenuVisible = true;
    }

    /** Highlights the exact already-rendered feature represented by a context-menu row. */
    onContextMenuItemHover(item: MenuItem): void {
        const feature = item["hoverFeature"] as TileFeatureId | undefined;
        if (feature) {
            this.inspectionSelection.setHoveredFeatures([feature]);
        }
    }

    /** Clears a context-menu-owned feature hover when the pointer leaves its row. */
    onContextMenuItemHoverExit(item: MenuItem): void {
        if (item["hoverFeature"]) {
            this.inspectionSelection.setHoveredFeatures([]);
        }
    }

    /**
     * Recreate the viewer with a different projection for 2D/3D modes.
     * Tears down the previous renderer and sets up the requested projection
     * outside Angular. Returns the installed view, or undefined if this generation
     * became obsolete; setup failures propagate to the queue's error UI.
     */
    private async createViewerForMode(
        is2D: boolean,
        setupGeneration: number
    ): Promise<IRenderView | undefined> {
        this.unregisterRenderView?.();
        this.unregisterRenderView = undefined;
        this.rendererInvalidatedSubscription?.unsubscribe();
        this.rendererInvalidatedSubscription = undefined;
        this.hoverSubscription?.unsubscribe();
        this.hoverSubscription = undefined;
        this.lastHoverFeatureIds = [];
        this.hoverDetailsContent = [];
        this.firstPersonViewActiveSubscription?.unsubscribe();
        this.firstPersonViewActiveSubscription = undefined;

        if (this.mapView) {
            this.layerController?.detachScene();
            await this.ngZone.runOutsideAngular(() => this.mapView!.destroy());
            this.mapView = undefined;
        }
        if (setupGeneration !== this.viewerSetupGeneration) {
            return undefined;
        }

        const mapView: IRenderView = is2D
            ? new DeckMapView2D(
                this.viewIndex(), this.canvasId, this.mapService, this.mapViewState, this.tileStream,
                this.inspectionSelection, this.featureSearchService,
                this.menuService, this.coordinatesService, this.stateService, this.configService,
                this.layerController!, this.viewSettings, this.inspectionState,
                this.mapService.state, this.locationState
            )
            : new DeckMapView3D(
                this.viewIndex(), this.canvasId, this.mapService, this.mapViewState, this.tileStream,
                this.inspectionSelection, this.featureSearchService,
                this.menuService, this.coordinatesService, this.stateService, this.configService,
                this.layerController!, this.viewSettings, this.inspectionState,
                this.mapService.state, this.locationState
            );
        mapView.setDesktopDrillPickingEnabled(!this.isNarrow);
        this.initializingMapView = mapView;

        // Keep renderer setup out of Angular zone to avoid global change detection on pointer/move loops.
        try {
            await this.ngZone.runOutsideAngular(() => mapView.setup());
        } finally {
            this.initializingMapView = undefined;
        }
        if (setupGeneration !== this.viewerSetupGeneration) {
            mapView.prepareForViewRemoval();
            await this.ngZone.runOutsideAngular(() => mapView.destroy());
            return undefined;
        }

        const retainedCamera = this.mapViewState.takeRetainedCamera(this.viewIndex());
        if (retainedCamera) {
            mapView.restoreCameraState(retainedCamera);
        }
        this.rendererInvalidatedSubscription = mapView.rendererInvalidated.subscribe(() => {
            if (setupGeneration === this.viewerSetupGeneration) {
                this.initializeViewer(this.is2DMode);
            }
        });
        this.mapView = mapView;
        this.unregisterRenderView = this.mapViewState.registerRenderView(mapView);
        this.layerController?.attachScene(mapView.getSceneHandle());
        this.viewerInitError = "";
        return mapView;
    }

    /** Retire this logical view and its UI bindings when Angular destroys the host. */
    ngOnDestroy() {
        this.disposeView();
    }

    /**
     * Stop view subscriptions and renderer ownership before destruction or reindexing.
     * Invalidates queued setup and releases the layer owner. Active renderer
     * destruction runs asynchronously; setup already in progress sees the changed
     * generation and retires itself after successful setup.
     */
    private disposeView(): void {
        this.unregisterRenderView?.();
        this.unregisterRenderView = undefined;
        this.viewerSetupGeneration++;

        this.pendingContextMenuOpenEvent = null;
        this.clearPendingContextMenuOpenTimeout();
        this.viewerContextMenu?.hide();
        this.teardownViewerContextMenuHandling();
        if (this.mediaQueryList && this.mediaQueryChangeListener) {
            this.mediaQueryList.removeEventListener('change', this.mediaQueryChangeListener);
        }
        if (this.layoutResizePrepareListener) {
            window.removeEventListener(MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT, this.layoutResizePrepareListener);
            this.layoutResizePrepareListener = undefined;
        }
        this.hoverHudLayoutObserver?.disconnect();
        this.hoverHudLayoutObserver = undefined;

        this.modeSubscription?.unsubscribe();
        this.hoverSubscription?.unsubscribe();
        this.firstPersonViewActiveSubscription?.unsubscribe();
        this.firstPersonViewRequestSubscription?.unsubscribe();
        this.cacheResetSubscription?.unsubscribe();
        this.rendererInvalidatedSubscription?.unsubscribe();
        this.subscriptions.splice(0).forEach(subscription =>
            subscription.unsubscribe());

        if (this.mapView) {
            const mapView = this.mapView;
            this.mapView = undefined;
            this.layerController?.detachScene();
            void this.ngZone.runOutsideAngular(() => mapView.destroy());
        }
        this.layerController?.dispose();
        this.layerController = undefined;
    }

    /**
     * Queue a renderer rebuild and refresh hover UI, sync toggles, and the initial
     * viewport only for the latest setup generation. Rapid preference changes
     * skip obsolete queued work; an active setup settles before the next starts.
     */
    private initializeViewer(mode2d: boolean) {
        const setupGeneration = ++this.viewerSetupGeneration;
        // Persisted projection and antialiasing state may both emit while Angular creates the
        // component. Serialize those rebuilds: two Deck instances must never initialize against
        // the same container, because stale teardown would remove the current instance's canvas.
        this.viewerSetupQueue = this.viewerSetupQueue.then(async () => {
            if (setupGeneration !== this.viewerSetupGeneration) {
                return;
            }
            try {
                await this.createViewerForMode(mode2d, setupGeneration);
            } catch (error) {
                if (setupGeneration !== this.viewerSetupGeneration) {
                    return;
                }
                console.error('Failed to initialize viewer:', error);
                const detail = error instanceof Error ? error.message : String(error);
                const summary = detail.split(" userAgent=")[0] || "WebGL2 context could not be created.";
                this.viewerInitError = `${summary} ${MapViewComponent.WEBGL_SETUP_HINT}`;
            } finally {
                if (setupGeneration === this.viewerSetupGeneration) {
                    const spinner = document.getElementById('global-spinner-container');
                    if (spinner) {
                        spinner.style.display = 'none';
                    }
                    const mapView = this.mapView;
                    this.outlined = this.viewSettings.numViews > 1 &&
                        mapView?.viewId === this.viewSettings.focusedViewIdState.value;
                    if (!mapView) {
                        this.cdr.markForCheck();
                    } else {
                        this.showSyncMenu = this.viewSettings.numViews > 1 && mapView.viewIndex > 0;
                        this.firstPersonViewActiveSubscription = mapView.firstPersonViewActive.subscribe(() => {
                            this.cdr.markForCheck();
                        });
                        this.hoverSubscription = mapView.hoveredFeatureIds.subscribe(result => {
                            this.lastHoverFeatureIds = result;
                            this.refreshHoverDetailsHud();
                        });
                        this.mapViewState.requestViewRecalculation(ViewRecalculationReason.HoverPopover);
                        this.cdr.markForCheck();
                    }
                }
            }
        });
    }

    /** Renders the latest picked feature values in the fixed bottom HUD without requesting data. */
    private refreshHoverDetailsHud(): void {
        this.hoverDetailsContent = this.lastHoverFeatureIds.length && this.mapView
            ? this.hoverDetails.detailsFor(
                this.viewIndex(),
                this.lastHoverFeatureIds
            )
            : [];
        // Deck emits outside Angular; update only this view instead of entering
        // the zone and checking every open inspection/search panel.
        this.cdr.detectChanges();
    }

    /** Applies the inspection value-bubble presentation to one joined hover key/value pill. */
    protected hoverValuePillClasses(field: HoverDetailField): Record<string, boolean> {
        return inspectionValueBubbleClasses({
            kind: "scalar",
            colorKey: field.colorKey,
            label: field.key
        }, {
            varyColors: this.inspectionState.state.inspectionValueVaryColors,
            varyOutlines: this.inspectionState.state.inspectionValueVaryOutlines,
            varyStriping: this.inspectionState.state.inspectionValueVaryStriping
        });
    }

    /** Returns the DOM id used for this map view canvas. */
    get canvasId(): string {
        return `mapViewContainer-${this.viewIndex()}`;
    }

    /** Clears the transient state used to distinguish a right-click from a right-drag gesture. */
    private resetRightPressTracking(): void {
        this.rightPressStart = null;
        this.rightPressMoved = false;
    }

    /** Cancels a queued same-view context-menu reopen when another view is about to open one. */
    private clearPendingContextMenuOpenTimeout(): void {
        if (this.pendingContextMenuOpenTimeout === undefined) {
            return;
        }
        clearTimeout(this.pendingContextMenuOpenTimeout);
        this.pendingContextMenuOpenTimeout = undefined;
    }

    /**
     * Installs capturing pointer listeners directly on the viewer DOM element.
     * This avoids PrimeNG/Cesium/deck interaction quirks and lets us suppress
     * context menus after drags. Listeners run outside Angular; a right press
     * moving more than four CSS pixels on either axis suppresses the menu. Menu
     * UI changes re-enter Angular, and the matching teardown removes the listeners.
     */
    private setupViewerContextMenuHandling(): void {
        const viewer = this.viewerElement?.nativeElement;
        if (!viewer) {
            return;
        }

        this.viewerPointerDownCapture = (event: PointerEvent) => {
            if (event.button === 0 && this.contextMenuVisible && this.viewerContextMenu) {
                this.ngZone.run(() => this.viewerContextMenu?.hide());
            }
            if (event.button !== 2) {
                return;
            }
            this.rightPressStart = { x: event.clientX, y: event.clientY };
            this.rightPressMoved = false;
        };
        this.viewerPointerMoveCapture = (event: PointerEvent) => {
            if (!this.rightPressStart || this.rightPressMoved) {
                return;
            }
            const dx = event.clientX - this.rightPressStart.x;
            const dy = event.clientY - this.rightPressStart.y;
            const threshold = MapViewComponent.RIGHT_DRAG_SUPPRESS_THRESHOLD_PX;
            if (Math.abs(dx) <= threshold && Math.abs(dy) <= threshold) {
                return;
            }
            this.rightPressMoved = true;
        };
        this.viewerPointerUpCapture = (event: PointerEvent) => {
            if (event.button !== 2) {
                return;
            }
            const menu = this.viewerContextMenu;
            const start = this.rightPressStart;
            const threshold = MapViewComponent.RIGHT_DRAG_SUPPRESS_THRESHOLD_PX;
            const movedSinceRightDown = !!start && (
                Math.abs(event.clientX - start.x) > threshold ||
                Math.abs(event.clientY - start.y) > threshold
            );
            if (menu && !this.rightPressMoved && !movedSinceRightDown) {
                this.ngZone.run(() => {
                    const menuEvent = this.copyContextMenuEvent(event);
                    if (this.contextMenuVisible) {
                        this.pendingContextMenuOpenEvent = menuEvent;
                        this.resetPreparedSourceData();
                        menu.hide();
                    } else {
                        queueMicrotask(() => this.openContextMenu(menu, menuEvent));
                    }
                });
            }
            this.resetRightPressTracking();
        };
        this.viewerPointerCancelCapture = (_event: PointerEvent) => {
            this.resetRightPressTracking();
        };
        this.viewerContextMenuCapture = (event: MouseEvent) => {
            event.preventDefault();
            event.stopPropagation();
        };

        this.ngZone.runOutsideAngular(() => {
            viewer.addEventListener("pointerdown", this.viewerPointerDownCapture!, true);
            viewer.addEventListener("pointermove", this.viewerPointerMoveCapture!, true);
            viewer.addEventListener("pointerup", this.viewerPointerUpCapture!, true);
            viewer.addEventListener("pointercancel", this.viewerPointerCancelCapture!, true);
            viewer.addEventListener("contextmenu", this.viewerContextMenuCapture!, true);
        });
    }

    /** Removes the custom pointer/context-menu handlers installed on the viewer element. */
    private teardownViewerContextMenuHandling(): void {
        const viewer = this.viewerElement?.nativeElement;
        if (!viewer) {
            return;
        }
        this.ngZone.runOutsideAngular(() => {
            if (this.viewerPointerDownCapture) {
                viewer.removeEventListener("pointerdown", this.viewerPointerDownCapture, true);
            }
            if (this.viewerPointerMoveCapture) {
                viewer.removeEventListener("pointermove", this.viewerPointerMoveCapture, true);
            }
            if (this.viewerPointerUpCapture) {
                viewer.removeEventListener("pointerup", this.viewerPointerUpCapture, true);
            }
            if (this.viewerPointerCancelCapture) {
                viewer.removeEventListener("pointercancel", this.viewerPointerCancelCapture, true);
            }
            if (this.viewerContextMenuCapture) {
                viewer.removeEventListener("contextmenu", this.viewerContextMenuCapture, true);
            }
        });
        this.viewerPointerDownCapture = undefined;
        this.viewerPointerMoveCapture = undefined;
        this.viewerPointerUpCapture = undefined;
        this.viewerPointerCancelCapture = undefined;
        this.viewerContextMenuCapture = undefined;
        this.resetRightPressTracking();
    }

    /**
     * Prepares source-data context and opens the PrimeNG context menu at the
     * supplied screen position. Drill-picks asynchronously, discarding replies
     * superseded within this host or produced by a replaced renderer. Pick failures
     * abort opening; source-data or search preparation failures still allow the
     * remaining menu actions to open.
     */
    private async openContextMenu(menu: ContextMenu, event: { clientX: number; clientY: number; pageX: number; pageY: number }) {
        this.menuService.closeAllContextMenus();
        const screenPos = this.contextMenuScreenPosition(event);
        const view = this.mapView;
        const serial = ++this.contextMenuPickSerial;
        let featureIds: TileFeatureId[];
        try {
            featureIds = screenPos && view
                ? (await view.drillPickFeatures(
                    screenPos,
                    this.inspectionState.state.drillPickRadius,
                    this.inspectionState.state.inspectionsLimit
                )).featureIds
                : [];
        } catch (error) {
            console.error("Could not locate context-menu features.", error);
            return;
        }
        if (view !== this.mapView || serial !== this.contextMenuPickSerial) return;

        const viewId = view?.viewId;
        this.menuService.setPickedFeatures(featureIds, viewId
            ? feature => this.mapViewState.drawingInput?.editAction?.(viewId, feature)
            : undefined);
        let contextPosition: PreparedContextMenuPosition | null = null;
        try {
            contextPosition = screenPos
                ? this.contextMenuPosition(screenPos, featureIds)
                : null;
            this.prepareSourceDataContextMenu(contextPosition);
        } catch (error) {
            console.error("Failed to prepare source-data context menu.", error);
            this.menuService.tileIdsForSourceData.next([]);
            this.menuService.setTileDiagnosticsOptions([]);
        }

        this.prepareFirstPersonViewContextMenu(contextPosition);
        this.menuService.setExternalViewerLocation(contextPosition
            ? { lon: contextPosition.cartographic.lon, lat: contextPosition.cartographic.lat }
            : null);
        try {
            this.prepareFeatureSearchContextMenu();
        } catch (error) {
            console.error("Failed to prepare feature-search context menu.", error);
            this.menuService.setFeatureSearchScope(null);
        }
        menu.show(this.contextMenuShowEvent(event) as MouseEvent);
    }

    /** Converts a context-menu client position to CSS pixels relative to the render canvas. */
    private contextMenuScreenPosition(event: { clientX: number; clientY: number }): { x: number; y: number } | null {
        if (!this.mapView) {
            return null;
        }
        this.viewSettings.focusedView = this.viewIndex();
        const canvasRect = this.mapView.getCanvasClientRect();
        return {
            x: event.clientX - canvasRect.left,
            y: event.clientY - canvasRect.top
        };
    }

    /**
     * Resolve a canvas-relative CSS position to WGS84 degrees and altitude metres.
     * In 3D, prefer the renderer's physical navigation anchor; otherwise use its
     * cartographic pick. No resolved position yields null.
     */
    private contextMenuPosition(
        screenPos: { x: number; y: number },
        featureIds: TileFeatureId[]
    ): PreparedContextMenuPosition | null {
        if (!this.mapView) {
            return null;
        }
        const navigationTarget = this.is2DMode ? undefined : this.mapView.pickNavigationTarget(screenPos);
        const cartographic = navigationTarget
            ? {
                lon: navigationTarget.position[0],
                lat: navigationTarget.position[1],
                alt: navigationTarget.position[2]
            }
            : this.mapView.pickCartographic(screenPos);
        return cartographic ? { screenPos, cartographic, navigationTarget, featureIds } : null;
    }

    /** Applies a view-scoped ephemeral first-person request without persisting it in app state. */
    private applyFirstPersonViewRequest(request: FirstPersonViewMenuRequest): void {
        if (!this.mapView) {
            return;
        }
        this.ngZone.runOutsideAngular(() => {
            if (request.action === "enter") {
                this.mapView?.enterFirstPersonView(request.target);
            } else {
                this.mapView?.exitFirstPersonView();
            }
        });
        this.cdr.markForCheck();
    }

    /** Leaves this renderer's ephemeral first-person camera and restores its map camera. */
    protected exitFirstPersonView(): void {
        const mapView = this.mapView;
        if (!mapView?.isFirstPersonViewActive()) {
            return;
        }
        this.ngZone.runOutsideAngular(() => mapView.exitFirstPersonView());
    }

    /**
     * Offer entry for a renderer-resolved 3D navigation target, which need not have
     * a feature identity. Exit remains available over empty space.
     */
    private prepareFirstPersonViewContextMenu(contextPosition: PreparedContextMenuPosition | null): void {
        if (!this.mapView) {
            this.menuService.setFirstPersonViewContext(null);
            return;
        }
        const viewIndex = this.viewIndex();
        if (this.mapView.isFirstPersonViewActive()) {
            this.menuService.setFirstPersonViewContext({ viewIndex, active: true });
        } else if (!this.is2DMode && contextPosition?.navigationTarget) {
            this.menuService.setFirstPersonViewContext({
                viewIndex,
                active: false,
                target: contextPosition.navigationTarget
            });
        } else {
            this.menuService.setFirstPersonViewContext(null);
        }
    }

    /** Copies the event coordinates we need because the original pointer event may no longer be usable later. */
    private copyContextMenuEvent(event: MouseEvent | PointerEvent): { clientX: number; clientY: number; pageX: number; pageY: number } {
        return {
            clientX: event.clientX,
            clientY: event.clientY,
            pageX: event.pageX,
            pageY: event.pageY
        };
    }

    /** Creates the minimal event-like object PrimeNG needs to position a context menu. */
    private contextMenuShowEvent(event: { pageX: number; pageY: number }): { pageX: number; pageY: number; preventDefault: () => void; stopPropagation: () => void } {
        return {
            pageX: event.pageX,
            pageY: event.pageY,
            preventDefault: () => { },
            stopPropagation: () => { }
        };
    }

    /**
     * Derives source-data tile choices from the clicked world position and updates
     * the menu service. Builds choices for levels 0–15, preferring the deepest
     * enabled picked tile, then an enabled visible feature level. The menu service
     * applies its remembered-level/default fallback afterward.
     */
    private prepareSourceDataContextMenu(contextPosition: PreparedContextMenuPosition | null): void {
        if (!this.mapView || this.appModeService.isVisualizationOnly) {
            this.resetPreparedSourceData(true);
            this.menuService.setTileDiagnosticsOptions([]);
            return;
        }

        if (!contextPosition) {
            this.resetPreparedSourceData(true);
            this.menuService.setTileDiagnosticsOptions([]);
            return;
        }
        const { featureIds, cartographic } = contextPosition;
        const requestViewId = this.viewSettings.viewIdAt(this.viewIndex());
        this.menuService.sourceDataRequestViewId = requestViewId;

        const tileIds = Array.from({ length: MapViewComponent.SOURCE_DATA_TILE_LEVEL_COUNT }, (_, level) => {
            const tileId = coreLib.getTileIdFromPosition(cartographic.lon, cartographic.lat, level);
            return {
                id: tileId,
                name: `${tileId} (level ${level})`,
                tileLevel: level,
                disabled: this.mapService.findSourceDataMapsForTileId(tileId, requestViewId).length === 0
            };
        });
        const preferredPickedTileId = this.preferredPickedTileId(featureIds, tileIds);
        const preferredVisibleLevelTileId = this.preferredVisibleLevelTileId(tileIds);
        this.menuService.preferredTileIdForSourceData =
            preferredPickedTileId ??
            preferredVisibleLevelTileId;
        this.menuService.tileIdsForSourceData.next(tileIds);

        const outlinedTile = this.menuService.preferredSourceDataTile(tileIds);
        if (outlinedTile) {
            this.menuService.outlineTile(Number(outlinedTile.id));
        } else {
            this.menuService.tileOutline.next(null);
        }
        this.prepareTileDiagnosticsContextMenu(cartographic.lon, cartographic.lat);
    }

    /**
     * Builds grouped tile diagnostics entries for visible feature layers at the
     * clicked position when occupancy is known to be non-empty. Unknown, empty
     * and error states do not create rows.
     */
    private prepareTileDiagnosticsContextMenu(lon: number, lat: number): void {
        const viewIndex = this.viewIndex();
        const groupsByTileId = new Map<string, TileDiagnosticsMenuOption>();

        for (const layer of this.mapService.maps.allFeatureLayers()) {
            if (!this.mapService.maps.getMapLayerVisibility(viewIndex, layer.mapId, layer.id)) {
                continue;
            }

            const level = this.mapViewState.getEffectiveMapLayerLevel(viewIndex, layer.mapId, layer.id);
            const tileId = coreLib.getTileIdFromPosition(lon, lat, level);
            if (!this.mapViewState.showsFeatureTileInView(viewIndex, layer.mapId, layer.id, tileId)) {
                continue;
            }

            if (this.layerController?.occupancyForTile(
                tileId,
                [{ mapId: layer.mapId, layerId: layer.id }]
            ) !== "non-empty") {
                continue;
            }

            const tileIdString = tileId.toString();
            const group = groupsByTileId.get(tileIdString);
            if (group) {
                group.layers.push({ mapId: layer.mapId, layerId: layer.id });
                continue;
            }
            groupsByTileId.set(tileIdString, {
                tileId: tileIdString,
                level,
                layers: [{ mapId: layer.mapId, layerId: layer.id }]
            });
        }

        const options = Array.from(groupsByTileId.values())
            .sort((left, right) => right.level - left.level || left.tileId.localeCompare(right.tileId));
        this.menuService.setTileDiagnosticsOptions(options);
    }

    /** Prepares a view-scoped feature-search action for the right-click menu. */
    private prepareFeatureSearchContextMenu(): void {
        if (!this.mapView || this.appModeService.isVisualizationOnly) {
            this.menuService.setFeatureSearchScope(null);
            return;
        }
        const viewIndex = this.viewIndex();
        this.menuService.setFeatureSearchScope({
            viewIndex,
            selectedMapLayers: this.featureSearchService.featureSearchLayersWithDataForView(viewIndex)
        });
    }

    /** Chooses the deepest available source-data tile among the features picked under the cursor. */
    private preferredPickedTileId(
        featureIds: TileFeatureId[],
        tileIds: SourceDataDropdownOption[]
    ): number | null {
        const availableTileIds = new Set(
            tileIds
                .filter(tileId => !tileId.disabled)
                .map(tileId => Number(tileId.id))
        );
        let bestTileId: number | null = null;
        for (const featureId of featureIds) {
            const parsed = this.tileStream.parseMapTileKeySafe(
                featureId.mapTileKey
            );
            if (!parsed) {
                continue;
            }
            const [, , tileId] = parsed;
            if (!availableTileIds.has(tileId)) {
                continue;
            }
            if (bestTileId === null || coreLib.getTileLevel(tileId) > coreLib.getTileLevel(bestTileId)) {
                bestTileId = tileId;
            }
        }
        return bestTileId;
    }

    /**
     * Choose the last enabled option at a visible feature level. The caller supplies
     * choices in ascending level order, making this the deepest eligible tile.
     */
    private preferredVisibleLevelTileId(tileIds: SourceDataDropdownOption[]): number | null {
        const visibleLevels = this.mapViewState.visibleFeatureLevelsInView(this.viewIndex());
        const preferredTile = [...tileIds]
            .reverse()
            .find(tileId => !tileId.disabled && visibleLevels.has(tileId.tileLevel ?? -1));
        return preferredTile === undefined ? null : Number(preferredTile.id);
    }

    /** Clears the transient source-data context prepared for the right-click menu. */
    private resetPreparedSourceData(clearTileIds: boolean = false, clearOutline: boolean = true): void {
        this.menuService.preferredTileIdForSourceData = null;
        this.menuService.setFeatureSearchScope(null);
        this.menuService.setExternalViewerLocation(null);
        this.menuService.setFirstPersonViewContext(null);
        this.menuService.setPickedFeatures([]);
        if (clearOutline) {
            this.menuService.tileOutline.next(null);
        }
        if (clearTileIds) {
            this.menuService.tileIdsForSourceData.next([]);
            this.menuService.setTileDiagnosticsOptions([]);
        }
    }

    protected readonly environment = environment;
}
