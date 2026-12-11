import {DrawingDocumentsService} from "../drawing/drawing-documents.service";
import {DrawingToolsService} from "../drawing/drawing-tools.service";
import type {SpatialExtentBounds} from "./spatial-extent.model";
import {SpatialExtentFocus} from "./spatial-extent-focus.presentation";
import {stylePickerColor} from "../mapstyle/style-color.util";
import { Component, OnDestroy, output, ViewChild } from "@angular/core";
import { MenuItem, TreeNode } from "primeng/api";
import { Menu } from "primeng/menu";
import { Popover } from "primeng/popover";
import { ColorPickerChangeEvent } from "primeng/colorpicker";
import {
    BehaviorSubject,
    combineLatest,
    distinctUntilChanged,
    filter,
    map,
    Observable,
    of,
    startWith,
    Subscription,
    switchMap,
    timer
} from "rxjs";
import { AppConfigService } from "../config/appconfig.service";
import { AppModeService } from "../config/appmode.service";
import {
    BackgroundLayerConfig,
    WMS_BACKGROUND_EXPERIMENTAL_TOOLTIP
} from "../mapview/background-layer.model";
import { InspectionPanelService } from "../inspection/inspection-panel.service";
import { SelectedSourceData } from "../inspection/inspection.model";
import { GeoMath, Rectangle } from "../integrations/geo.adapter";
import { coreLib } from "../integrations/wasm.adapter";
import { AppDialogComponent } from "../layout/app-dialog.component";
import { LayoutState } from "../layout/layout.state";
import { DialogStackService } from "../layout/dialog-stack.service";
import {
    DEFAULT_TILE_GRID_COLOR,
    DEFAULT_TILE_GRID_OPACITY,
    tileGridMaxLevel,
    TileGridMode
} from "../mapview/mapview.model";
import { MapViewService } from "../mapview/mapview.service";
import { MapViewState } from "../mapview/mapview.state";
import type { FeatureSearchMapLayerRef } from "../search/search-definition.model";
import { SearchService } from "../search/search.service";
import { InfoMessageService } from "../diagnostics/info.service";
import { KeyboardService } from "../keyboard/keyboard.service";
import { deepEquals } from "../appstate/appstate.model";
import { AppStateService } from "../appstate/appstate.service";
import {
    MapPresetService
} from "../mapstyle/map-preset.service";
import { StyleEditorRequestService } from "../mapstyle/style-editor-request.service";
import { MapStyleService } from "../mapstyle/mapstyle.service";
import { MapDataService } from "./mapdata.service";
import { MapDataState } from "./mapdata.state";
import {
    filterMapTreeNodes,
    LayerPresetNode,
    MapTreeViewNode,
    removeGroupPrefix,
    StyleOptionNode
} from "./map-tree.controller";
import { CoverageRectItem, dataSourceReadinessStatus, MapInfoItem } from "./source-catalog.model";

/** One rendered select option in the per-view background-layer dropdown. */
interface BackgroundLayerOption {
    label: string;
    value: string | null;
    disabled: boolean;
    experimental: boolean;
}

/** Searchable metadata-layer choice shown by a map node. */
interface MetadataLayerOption {
    label: string;
    layerId: string;
    labelIsSet: boolean;
    mapTileKey: string;
}

/** Map-tree data projected for display without changing the canonical map or datasource state. */
interface MapPanelTreeView {
    size: number;
    nodesByView: MapTreeViewNode[][];
}

/** Mirrors PrimeNG TreeTable's default delay so rapid typing produces one applied map filter. */
const MAP_FILTER_DELAY_MS = 300;

@Component({
    selector: 'map-panel',
    template: `
        <app-dialog #mapLayerDialog class="map-layer-dialog" data-testid="map-layer-dialog" header=""
                  [visible]="layerDialogVisible"
                  (visibleChange)="setMapsPanelVisible($event)"
                  [position]="'left'" [draggable]="false" [resizeFrom]="['e', 'se', 'sw']"
                  (onShow)="onMapLayerDialogShow()"
                  [style]="{ 'max-height': '100%', 
                  'border-top-left-radius': '0 !important',
                  'border-bottom-left-radius': '0 !important' }">
            <p-button class="close-maps-button" icon="pi pi-times" severity="secondary" (click)="closeMapsPanel()"
                      (mousedown)="$event.stopPropagation()"/>
            <ng-container *ngIf="mapTreeView$ | async as mapTreeView">
            <p-accordion data-testid="map-tabs" [(value)]="mapAccordionValue" [multiple]="true">
                @for (index of viewIndices; track index) {
                    <p-accordion-panel class="map-tab" [value]="index" [attr.data-testid]="getMapTabTestId(index)">
                        <p-accordion-header>
                            <div class="maps-header">
                                <div class="maps-view-title">
                                    @if (viewSettings.numViews > 1) {
                                        <p-tag severity="info" [rounded]="true">
                                            @if (index < 1) {
                                                <div>
                                                    <span class="material-symbols-outlined" style="font-size: 1.2em; margin: 0 auto;">
                                                        splitscreen_left
                                                    </span>
                                                    <span>Left</span>
                                                </div>
                                            } @else {
                                                <div>
                                                    <span class="material-symbols-outlined" style="font-size: 1.2em; margin: 0 auto;">
                                                        splitscreen_right
                                                    </span>
                                                    <span>Right</span>
                                                </div>
                                            }
                                        </p-tag>
                                    }
                                    <span>Maps</span>
                                </div>
                                <div class="maps-config">
                                    <button pButton type="button" (click)="toggleSourceGrouping($event)" (mousedown)="$event.stopPropagation()" (keydown)="$event.stopPropagation()"
                                            [attr.data-testid]="'source-grouping-' + index" aria-label="Group local and remote datasources"
                                            [attr.aria-pressed]="layerState.groupLocalRemoteSources.value"
                                            [ngClass]="layerState.groupLocalRemoteSources.value ? 'map-controls-button p-button-success' : 'map-controls-button p-button-primary'"
                                            icon="pi pi-sitemap" pTooltip="Toggle Local/Remote grouping" tooltipPosition="bottom"></button>

                                    <p-button onEnterClick (click)="syncOptionsForView($event, index)"
                                              [styleClass]="syncedOptions[index] ? 'map-controls-button p-button-success' : 'map-controls-button p-button-primary'"
                                              [style]="{'padding-left': '0', 'padding-right': '0'}"
                                              icon="" label="" pTooltip="Sync visualization options in this view"
                                              tooltipPosition="bottom" tabindex="0">
                                        <span class="material-symbols-outlined" style="font-size: 1.2em; margin: 0 auto;">
                                            {{ syncedOptions[index] ? "sync" : "sync_disabled" }}
                                        </span>
                                    </p-button>
                                    <map-display-options [viewIndex]="index"
                                                         (menuToggle)="toggleViewPopover($event.event, $event.popover)"
                                                         (generalPreferencesRequested)="generalPreferencesRequested.emit()"
                                                         (menuHidden)="viewPopoverHidden($event)">
                                        <ng-template mapDisplayOption="vertices" label="Vertices" icon="polyline"
                                                     [enabled]="viewSettings.verticesState.getValue(index)"
                                                     (enabledChange)="viewSettings.verticesState.next(index, $event)">
                                            <div class="map-header-switch-row">
                                                <label [for]="'occluded-vertices-' + index">Show occluded vertices</label>
                                                <p-toggleswitch [inputId]="'occluded-vertices-' + index"
                                                                [ngModel]="viewSettings.showOccludedVerticesState.getValue(index)"
                                                                (ngModelChange)="viewSettings.showOccludedVerticesState.next(index, $event)"/>
                                            </div>
                                        </ng-template>
                                        <ng-template mapDisplayOption="digitization-direction" label="Digitization direction" icon="arrow_forward"
                                                     [enabled]="viewSettings.digitizationDirectionState.getValue(index)"
                                                     (enabledChange)="viewSettings.digitizationDirectionState.next(index, $event)"/>
                                        <ng-template mapDisplayOption="background" label="Background" icon="opacity"
                                                     [enabled]="isBackgroundEnabled(index)" (enabledChange)="setBackgroundEnabled(index, $event)">
                                            <p-select class="background-layer-select" ariaLabel="Background layer"
                                                      [attr.data-testid]="getBackgroundSelectTestId(index)"
                                                      [options]="backgroundOptions[index]"
                                                      [(ngModel)]="backgroundLayerIds[index]"
                                                      (ngModelChange)="updateBackgroundLayer(index)"
                                                      optionLabel="label"
                                                      optionValue="value"
                                                      optionDisabled="disabled"
                                                      [disabled]="!isBackgroundEnabled(index) || !backgroundOptions[index]?.length"
                                                      placeholder="Select Background"
                                                      appendTo="self"
                                                      tabindex="0">
                                                <ng-template let-option pTemplate="selectedItem">
                                                    <div class="background-option">
                                                        <span class="background-option-label">{{ option?.label ?? 'Select Background' }}</span>
                                                        @if (option?.experimental) {
                                                            <span class="background-badges" [pTooltip]="wmsExperimentalTooltip" tooltipPosition="bottom">
                                                                <p-tag severity="warn" value="EXPERIMENTAL" />
                                                            </span>
                                                        }
                                                    </div>
                                                </ng-template>
                                                <ng-template let-option pTemplate="item">
                                                    <div class="background-option">
                                                        <span class="background-option-label">{{ option.label }}</span>
                                                        @if (option.experimental) {
                                                            <span class="background-badges">
                                                                <p-tag severity="warn" value="EXPERIMENTAL" />
                                                                <span class="material-symbols-outlined background-info"
                                                                      [pTooltip]="wmsExperimentalTooltip"
                                                                      tooltipPosition="bottom">info</span>
                                                            </span>
                                                        }
                                                    </div>
                                                </ng-template>
                                            </p-select>
                                            <div class="map-appearance-row">
                                                <p-colorpicker [ngModel]="viewSettings.backgroundState.getValue(index).color"
                                                               (ngModelChange)="setBackgroundColor(index, $event)"
                                                               [pt]="{preview: {'aria-label': 'Background color', title: 'Background color'}}"
                                                               format="hex" appendTo="self"
                                                               [overlayOptions]="{autoZIndex: true, baseZIndex: 30010}"
                                                               [attr.data-testid]="'background-color-' + index"/>
                                                <span class="opacity-value">{{ backgroundOpacityValue[index] }}%</span>
                                                <p-slider ariaLabel="Background opacity" [(ngModel)]="backgroundOpacityValue[index]"
                                                          (ngModelChange)="updateBackgroundLayer(index)"
                                                          [disabled]="!isBackgroundEnabled(index)"
                                                          [attr.data-testid]="getBackgroundOpacitySliderTestId(index)"/>
                                            </div>
                                        </ng-template>
                                        <ng-template #gridModeControl>
                                            <p-selectbutton class="grid-mode-select" [options]="gridModeOptions"
                                                            optionLabel="label" optionValue="value" [allowEmpty]="false"
                                                            [ariaLabelledBy]="'tile-grid-enabled-' + index + '-label'"
                                                            [attr.data-testid]="'tile-grid-mode-' + index"
                                                            [ngModel]="tileBordersEnabled[index] ? tileGridModes[index] : 'off'"
                                                            (ngModelChange)="selectGridMode(index, $event)"/>
                                        </ng-template>
                                        <ng-template mapDisplayOption="tile-grid" label="Tile Grid" [headerControl]="gridModeControl"
                                                     [icon]="tileBordersEnabled[index] ? 'border_outer' : 'border_clear'"
                                                     [enabled]="tileBordersEnabled[index]" (enabledChange)="setViewTileBorders(index, $event)">
                                            <div class="tile-grid-level-row" [ngClass]="{'disabled': !tileBordersEnabled[index]}">
                                                <label [for]="'tile-grid-level-' + index">Level</label>
                                                <div class="tile-grid-level-controls">
                                                    <p-inputNumber [ngModel]="displayTileGridLevel(index)"
                                                                   (ngModelChange)="onTileGridLevelChanged(index, $event)"
                                                                   [showButtons]="true"
                                                                   [min]="0"
                                                                   [max]="maxTileGridLevel(tileGridModes[index])"
                                                                   buttonLayout="horizontal"
                                                                   spinnerMode="horizontal"
                                                                   [inputId]="'tile-grid-level-' + index"
                                                                   decrementButtonClass="p-button-secondary"
                                                                   incrementButtonClass="p-button-secondary"
                                                                   incrementButtonIcon="pi pi-plus"
                                                                   decrementButtonIcon="pi pi-minus"
                                                                   pTooltip="Change grid level"
                                                                   tooltipPosition="bottom"
                                                                   [disabled]="!tileBordersEnabled[index]"
                                                                   [attr.data-testid]="getTileGridLevelTestId(index)"
                                                                   tabindex="0"/>
                                                    <p-button onEnterClick
                                                              (click)="toggleTileGridAutoLevel(index)"
                                                              [styleClass]="tileGridAutoLevels[index] ? 'map-controls-button p-button-success' : 'map-controls-button p-button-secondary'"
                                                              [style]="{'min-width': '3.75em', 'padding-left': '0.35em', 'padding-right': '0.35em'}"
                                                              label="AUTO"
                                                              pTooltip="Automatically select the grid level"
                                                              tooltipPosition="bottom"
                                                              [disabled]="!tileBordersEnabled[index]"
                                                              [attr.data-testid]="getTileGridAutoLevelTestId(index)"
                                                              tabindex="0"/>
                                                </div>
                                            </div>
                                            <div class="map-appearance-row" [ngClass]="{'disabled': !tileBordersEnabled[index]}">
                                                <p-colorpicker [pt]="{preview: {'aria-label': 'Tile grid color', title: 'Tile grid color'}}"
                                                               [ngModel]="tileGridColors[index]"
                                                               (onChange)="$event.originalEvent.preventDefault()"
                                                               (ngModelChange)="setTileGridColor(index, $event)"
                                                               format="hex"
                                                               appendTo="self"
                                                               [overlayOptions]="{autoZIndex: true, baseZIndex: 30010}"
                                                               [disabled]="!tileBordersEnabled[index]"
                                                               [attr.data-testid]="getTileGridColorTestId(index)"/>
                                                <span class="opacity-value">{{ tileGridOpacities[index] }}%</span>
                                                <p-slider ariaLabel="Tile grid opacity"
                                                          [ngModel]="tileGridOpacities[index]"
                                                          (ngModelChange)="setTileGridOpacity(index, $event)"
                                                          orientation="horizontal"
                                                          [min]="0"
                                                          [max]="100"
                                                          [disabled]="!tileBordersEnabled[index]"
                                                          [attr.data-testid]="getTileGridOpacityTestId(index)"/>
                                            </div>
                                        </ng-template>
                                    </map-display-options>
                                    @if (viewIndices.length > 1) {
                                        <p-button onEnterClick (click)="removeView($event, index)" class="close-view-button"
                                                  [attr.data-testid]="'close-view-button-' + index"
                                                  icon="pi pi-times" label="" pTooltip="Remove the view from comparison"
                                                  [styleClass]="'map-controls-button p-button-secondary'"
                                                  tooltipPosition="bottom" tabindex="0">
                                        </p-button>
                                    }
                                </div>
                            </div>
                        </p-accordion-header>

                        <p-accordion-content>
                            @if (mapAccordionValue.includes(index)) {
                            @if (!mapTreeView.size) {
                                    <div class="map-tree-message">
                                        No maps loaded.
                                    </div>
                            } @else if (!mapTreeView.nodesByView[index]?.length) {
                                <div class="map-tree-message" data-testid="map-filter-empty">
                                    No matching maps, layers, presets, or options.
                                </div>
                            } @else {
                            <div class="maps-container">
                                <p-tree [value]="mapTreeView.nodesByView[index]" [trackBy]="trackMapTreeNode"
                                        (onNodeExpand)="updateMapTreeNodeExpansion($event.node, true)"
                                        (onNodeCollapse)="updateMapTreeNodeExpansion($event.node, false)"
                                        [attr.data-testid]="'map-tree-' + index">
                                    <ng-template let-node pTemplate="OriginGroup">
                                        <div class="flex-container map-group-row" [attr.data-testid]="node.key">
                                            <span class="checkbox-entry map-tree-title">
                                                <p-checkbox [ngModel]="node.visible[index]" [binary]="true"
                                                            [indeterminate]="node.indeterminate[index]"
                                                            (click)="$event.stopPropagation()" (ngModelChange)="toggleOriginGroup(index, node, $event)"
                                                            [inputId]="index + '_' + node.key"/>
                                                <label [for]="index + '_' + node.key">{{node.label}}</label>
                                            </span>
                                        </div>
                                    </ng-template>
                                    <!-- Template for Group nodes -->
                                    <ng-template let-node pTemplate="Group">
                                        <div class="flex-container map-group-row">
                                            <span class="checkbox-entry map-tree-title">
                                                <span onEnterClick class="material-symbols-outlined menu-toggler" tabindex="0"
                                                      (click)="showLayersToggleMenu($event, index, node.id+'/', '')">
                                                    more_vert
                                                </span>
                                                <p-checkbox [ngModel]="node.visible[index]"
                                                            (click)="$event.stopPropagation()"
                                                            (ngModelChange)="toggleLayer(index, node.id, '', !node.visible[index])"
                                                            [binary]="true"
                                                            [inputId]="index + '_' + node.id"
                                                            [name]="index + '_' + node.id" tabindex="0"/>
                                                <label [for]="index + '_' + node.id">{{
                                                    node.info?.displayName || removeGroupPrefix(node.id)
                                                }}
                                                    @if (drawingDocuments.activeId === node.id) {
                                                        <p-tag value="Editing" severity="warn" />
                                                    }
                                                    @if (node.info?.origin === "virtual") {
                                                        <p-tag value="local" severity="info" />
                                                    }
                                                </label>
                                            </span>
                                        </div>
                                    </ng-template>
                                    <!-- Template for Map nodes -->
                                    <ng-template let-node pTemplate="Map">
                                        <p-popover #metadataPopover (onHide)="viewPopoverHidden(metadataPopover)"
                                                   styleClass="metadata-layer-popover"
                                                   [baseZIndex]="30000"
                                                   appendTo="body">
                                            <p-listbox class="metadata-layer-listbox"
                                                       [options]="metadataLayerOptions.get(node.id) ?? []"
                                                       optionLabel="label"
                                                       [filter]="true"
                                                       filterBy="label,layerId"
                                                       filterPlaceHolder="Search metadata"
                                                       ariaFilterLabel="Search metadata"
                                                       emptyFilterMessage="No matching metadata"
                                                       scrollHeight="min(24rem, calc(100vh - 10rem))"
                                                       [ngModel]="null"
                                                       (onChange)="inspectMetadataLayer($event.value, metadataPopover, index)">
                                                <ng-template let-option pTemplate="item">
                                                    <span class="metadata-layer-option"
                                                          [title]="option.label">{{ option.label }}</span>
                                                    @if (option.labelIsSet) {
                                                        <i class="pi pi-info-circle" tabindex="0"
                                                           [pTooltip]="node.id + ' / ' + option.layerId" tooltipEvent="both"
                                                           [attr.aria-label]="node.id + ' / ' + option.layerId"
                                                           (click)="$event.stopPropagation()"></i>
                                                    }
                                                </ng-template>
                                            </p-listbox>
                                        </p-popover>
                                        <div class="flex-container map-tree-row"
                                             [class.has-map-presets]="node.mapPresets.length > 0"
                                             [ngClass]="{'has-datasource-status': dataSourceStatus(node.info) !== 'ready'}">
                                            <span class="checkbox-entry map-tree-title">
                                                @if (dataSourceStatus(node.info) !== 'ready') {
                                                    <span class="datasource-status"
                                                          [ngClass]="dataSourceStatusClass(node.info)"
                                                          [style.--datasource-progress]="dataSourceProgressIndicator(node.info)"
                                                          [pTooltip]="dataSourceStatusTooltip(node.info)"
                                                          tooltipPosition="bottom">
                                                    </span>
                                                }
                                                <p-checkbox [(ngModel)]="node.visible[index]"
                                                            (click)="$event.stopPropagation()"
                                                            (ngModelChange)="toggleLayer(index, node.id, '', node.visible[index])"
                                                            [binary]="true"
                                                            [disabled]="dataSourceStatus(node.info) !== 'ready'"
                                                            [inputId]="index + '_' + node.id"
                                                            [name]="index + '_' + node.id" tabindex="0"/>
                                                <label [for]="index + '_' + node.id"
                                                       [ngClass]="{'disabled-label': dataSourceStatus(node.info) !== 'ready'}">
                                                    {{ node.displayLabel }}
                                                    @if (drawingDocuments.activeId === node.id) { <p-tag value="Editing" severity="warn"/> }
                                                    @if (node.info?.origin === "virtual") { <p-tag value="local" severity="info"/> }
                                                </label>
                                                @if (node.labelIsSet) {
                                                    <i class="pi pi-info-circle" tabindex="0" [pTooltip]="node.id"
                                                       tooltipEvent="both" [attr.aria-label]="node.id"
                                                       (click)="$event.stopPropagation()"></i>
                                                }
                                            </span>
                                            <div class="row-control-space">
                                                <div class="map-controls row-controls">
                                                    @if (node.info?.origin === 'virtual') {
                                                        <p-button icon="pi pi-pencil" [text]="true" [ariaLabel]="'Edit ' + node.displayLabel"
                                                                  pTooltip="Edit drawing" (click)="$event.stopPropagation(); editDrawing(node.id)"/>
                                                        <p-button icon="pi pi-trash" [text]="true" severity="danger" [ariaLabel]="'Delete ' + node.displayLabel"
                                                                  pTooltip="Delete local datasource" (click)="$event.stopPropagation(); drawingDocuments.remove(node.id)"/>
                                                    }
                                                    <div class="row-quick-actions">
                                                        @if (node.canFocus) {
                                                            <p-button icon="pi pi-compass" [ariaLabel]="'Focus on ' + node.id"
                                                                      pTooltip="Focus on map" (click)="focusMap($event, index, node.id)"/>
                                                        }
                                                        <p-button data-testid="map-row-settings" [attr.data-map-id]="node.id"
                                                                  icon="pi pi-cog" [ariaLabel]="'Map configuration for ' + node.id"
                                                                  pTooltip="Map configuration" (click)="toggleViewPopover($event, coverageSettings)"/>
                                                        <p-button icon="pi pi-code" [ariaLabel]="'Service metadata for ' + node.id"
                                                                  [disabled]="!metadataLayerOptions.get(node.id)?.length"
                                                                  pTooltip="Service metadata" (click)="toggleViewPopover($event, metadataPopover)"/>
                                                    </div>
                                                    <p-button class="row-actions-trigger" icon="pi pi-ellipsis-v"
                                                              [ariaLabel]="'Map actions for ' + node.id" aria-haspopup="menu"
                                                              (click)="showMapActions($event, index, node, coverageSettings, metadataPopover)"/>
                                                    @if (node.mapPresets.length) {
                                                        <p-select class="row-preset map-preset-select"
                                                                  [options]="mapPresetOptionsForView(node.id, index)"
                                                                  [ngModel]="node.selectedMapPresetIds[index]"
                                                                  (ngModelChange)="selectMapPreset(node.id, index, $event)"
                                                                  optionLabel="label" optionValue="value" optionDisabled="disabled"
                                                                  appendTo="body" [disabled]="!node.visible[index] || dataSourceStatus(node.info) !== 'ready'"
                                                                  [ariaLabel]="'Map preset for ' + node.id"/>
                                                    }
                                                </div>
                                            </div>
                                            <p-popover #coverageSettings (onHide)="viewPopoverHidden(coverageSettings)" [baseZIndex]="30000" appendTo="body">
                                                <div class="map-coverage-settings" data-testid="map-spatial-options">
                                                    <label>
                                                        <p-checkbox data-testid="map-limit-to-coverage" [binary]="true"
                                                                    [ngModel]="mapService.spatialExtentSettings(index, node.id).limitToSpatialExtent"
                                                                    (ngModelChange)="mapService.setSpatialExtentSettings(index, node.id, {limitToSpatialExtent: $event})"
                                                                    ariaLabel="Limit data to coverage"/>Limit data to coverage
                                                    </label>
                                                    <label>
                                                        <p-checkbox [binary]="true"
                                                                    [ngModel]="mapService.spatialExtentSettings(index, node.id).showSpatialExtent"
                                                                    (ngModelChange)="mapService.setSpatialExtentSettings(index, node.id, {showSpatialExtent: $event})"
                                                                    ariaLabel="Show coverage"/>Show coverage
                                                    </label>
                                                    @if (node.hasIncompleteSpatialExtent) {
                                                        <small>Some layers report partial or unknown coverage. Tiles outside their reported areas can still be requested.</small>
                                                    }
                                                </div>
                                            </p-popover>
                                        </div>
                                    </ng-template>
                                    <!-- Template for Feature Layer nodes -->
                                    <ng-template let-node pTemplate="Features">
                                        <div class="flex-container map-layer-row">
                                            <div class="font-bold white-space-nowrap layer-tree-title">

                                                <span class="checkbox-entry">
                                                    <p-checkbox [(ngModel)]="node.viewConfig[index].visible"
                                                                (click)="$event.stopPropagation()"
                                                                (ngModelChange)="toggleLayer(index, node.mapId, node.id, node.viewConfig[index].visible)"
                                                                [binary]="true"
                                                                [inputId]="index + '_' + node.key"
                                                                [name]="index + '_' + node.key" tabindex="0"/>
                                                    <label [for]="index + '_' + node.key">{{ node.displayLabel }}</label>
                                                    @if (node.labelIsSet) {
                                                        <i class="pi pi-info-circle" tabindex="0" [pTooltip]="node.mapId + ' / ' + node.id"
                                                           tooltipEvent="both" [attr.aria-label]="node.mapId + ' / ' + node.id"
                                                           (click)="$event.stopPropagation()"></i>
                                                    }
                                                </span>
                                            </div>
                                            <div class="row-control-space">
                                                <div class="row-controls layer-controls">
                                                    <div class="row-quick-actions">
                                                        @if (node.canFocus) {
                                                            <p-button icon="pi pi-compass" [ariaLabel]="'Focus on ' + node.id"
                                                                      pTooltip="Focus on layer" (click)="focusLayer($event, index, node.mapId, node.id)"/>
                                                        }
                                                        <p-inputNumber [ngModel]="viewState.getEffectiveMapLayerLevel(index, node.mapId, node.id)"
                                                                       (ngModelChange)="onLayerLevelChanged($event, index, node.mapId, node.id)"
                                                                       [showButtons]="true" [min]="0" [max]="15" buttonLayout="horizontal"
                                                                       incrementButtonIcon="pi pi-plus" decrementButtonIcon="pi pi-minus"
                                                                       [inputId]="index + '_' + node.key + '_level'" [ariaLabel]="'Data level for ' + node.id"/>
                                                        <p-button label="Auto" [ariaLabel]="'Automatic data level for ' + node.id"
                                                                  [severity]="node.viewConfig[index].autoLevel ? 'success' : 'secondary'"
                                                                  (click)="toggleLayerAutoLevel(index, node.mapId, node.id)"/>
                                                    </div>
                                                    <span class="level-indicator" [attr.aria-label]="'Data level ' + viewState.getEffectiveMapLayerLevel(index, node.mapId, node.id)">
                                                        {{ viewState.getEffectiveMapLayerLevel(index, node.mapId, node.id) }}
                                                    </span>
                                                    <p-button class="row-actions-trigger" icon="pi pi-ellipsis-v"
                                                              [ariaLabel]="'Layer actions for ' + node.id" aria-haspopup="menu"
                                                              (click)="showLayerActions($event, index, node.mapId, node.id, node.canFocus)"/>
                                                    @if (!node.expanded && node.rowPreset; as preset) {
                                                        <ng-container *ngTemplateOutlet="layerPresetSelector; context: {$implicit: preset}"/>
                                                    }
                                                </div>
                                            </div>
                                        </div>
                                    </ng-template>
                                    <ng-template #layerPresetSelector let-preset>
                                        <p-select class="row-preset style-preset-select"
                                                  [options]="preset.selectOptions" [ngModel]="preset.selectedPresetKeys[index]"
                                                  (ngModelChange)="selectLayerPreset(preset, index, $event)"
                                                  optionLabel="label" optionValue="value" appendTo="body"
                                                  [disabled]="!mapService.maps.getMapLayerVisibility(index, preset.mapId, preset.layerId)"
                                                  [ariaLabel]="'Layer preset for ' + preset.layerId"/>
                                    </ng-template>
                                    <!-- Template for the leading layer-preset control. -->
                                    <ng-template let-node pTemplate="Preset">
                                        <div class="style-preset-row"
                                             [attr.data-testid]="stylePresetRowTestId(node, index)">
                                            <ng-container *ngTemplateOutlet="layerPresetSelector; context: {$implicit: node}"/>
                                            @if (node.selectedPresetKeys[index]) {
                                                <p-button onEnterClick
                                                          class="style-preset-expand-button"
                                                          [attr.data-testid]="stylePresetExpandTestId(node, index)"
                                                          [pTooltip]="node.expandedPresetOptions[index]
                                                              ? 'Hide preset options'
                                                              : 'Show preset options'"
                                                          tooltipPosition="bottom"
                                                          (click)="toggleStylePresetOptions($event, node, index)">
                                                    <span class="material-symbols-outlined">
                                                        {{ node.expandedPresetOptions[index] ? "unfold_less" : "unfold_more" }}
                                                    </span>
                                                </p-button>
                                                @for (styleId of selectedPresetStyleIds(node, index); track styleId) {
                                                    <p-button onEnterClick
                                                              class="style-option-edit-button"
                                                              [attr.data-testid]="stylePresetEditButtonTestId(node, index, styleId)"
                                                              pTooltip="Edit style sheet"
                                                              tooltipPosition="bottom"
                                                              (click)="openPresetStyleSheet($event, styleId)">
                                                        <span class="material-symbols-outlined">brush</span>
                                                    </p-button>
                                                }
                                            }
                                        </div>
                                    </ng-template>
                                    <!-- All native option kinds share the same persisted update path and editor action. -->
                                    <ng-template let-node pTemplate="Bool"><ng-container *ngTemplateOutlet="styleOption; context: {$implicit: node}"/></ng-template>
                                    <ng-template let-node pTemplate="String"><ng-container *ngTemplateOutlet="styleOption; context: {$implicit: node}"/></ng-template>
                                    <ng-template let-node pTemplate="Color"><ng-container *ngTemplateOutlet="styleOption; context: {$implicit: node}"/></ng-template>
                                    <ng-template #styleOption let-node>
                                        <div class="map-option-row"
                                             [class.style-option-group-highlight]="isStyleOptionGroupActive(node, index)"
                                             [attr.data-style-option-group]="styleOptionGroupKey(node, index)"
                                             (mouseenter)="activateStyleOptionGroup(node, index)"
                                             (mouseleave)="deactivateStyleOptionGroup($event, node, index)"
                                             (focusin)="activateStyleOptionGroup(node, index)"
                                             (focusout)="deactivateStyleOptionGroup($event, node, index)">
                                        <span class="checkbox-entry oblique"
                                              [pTooltip]="node.info.description" tooltipPosition="bottom" tooltipEvent="both"
                                              [ngClass]="{'disabled': !mapService.maps.getMapLayerVisibility(index, node.mapId, node.layerId)}">
                                            @if (node.type === 'Bool') {
                                            <p-checkbox
                                                    [attr.data-testid]="styleOptionCheckboxTestId(node, index)"
                                                    [(ngModel)]="node.value[index]"
                                                    (ngModelChange)="updateStyleOption(node, index)"
                                                    [binary]="true"
                                                    [inputId]="index + '_' + node.key"
                                                    [name]="index + '_' + node.key"/>
                                            } @else {
                                                @if (node.type === 'Color') {
                                                    <p-colorpicker [ngModel]="optionPickerColor(node.value[index])" format="hex" appendTo="body"
                                                        [overlayOptions]="{baseZIndex: 31000}"
                                                        [pt]="{preview: {'aria-label': 'Color picker for ' + node.info.label}}"
                                                        (keydown.escape)="$event.stopPropagation()"
                                                        (onChange)="setStyleColorOption(node, index, $event)"/>
                                                }
                                                <input pInputText [attr.data-testid]="styleOptionCheckboxTestId(node, index)"
                                                    [id]="index + '_' + node.key" [attr.aria-label]="node.info.label"
                                                    [(ngModel)]="node.value[index]"
                                                    (change)="updateStyleOption(node, index)"
                                                    [placeholder]="node.type === 'Color' ? 'Named color or RGB hex' : ''">
                                            }
                                            <label [for]="index + '_' + node.key">{{ node.info.label }}</label>
                                        </span>
                                        @if (node.firstInStyleGroup) {
                                            <p-button onEnterClick class="style-option-edit-button"
                                                      [attr.data-testid]="styleOptionEditButtonTestId(node, index)"
                                                      (click)="openStyleSheet($event, node)"
                                                      pTooltip="Edit style sheet"
                                                      tooltipPosition="bottom"
                                                      tabindex="0">
                                                <span class="material-symbols-outlined">brush</span>
                                            </p-button>
                                        }
                                        </div>
                                    </ng-template>
                                </p-tree>
                            </div>
                            }
                            }
                        </p-accordion-content>
                    </p-accordion-panel>
                }
            </p-accordion>
            @if (viewIndices.length < 2) {
                <p-button onEnterClick class="add-view-button" data-testid="add-view-button" (click)="addView()" icon="" label="Add View"
                          pTooltip="Add split view for comparison" tooltipPosition="bottom" tabindex="0">
                        <span class="material-symbols-outlined" style="margin: 0 auto;">
                            add_column_right
                        </span>
                </p-button>
            }
            <div class="map-filter" data-testid="map-filter">
                <p-iconfield class="input-container">
                    <p-inputicon class="pi pi-filter"/>
                    <input class="filter-input" data-testid="map-filter-input" type="text" pInputText
                           placeholder="Filter maps, layers, and options"
                           aria-label="Filter maps, layers, and options"
                           [ngModel]="mapFilterText"
                           (ngModelChange)="updateMapFilter($event)"
                           (keydown.escape)="clearMapFilter(); $event.stopPropagation()"/>
                    @if (mapFilterText) {
                        <i onEnterClick class="pi pi-times clear-icon" data-testid="map-filter-clear"
                           role="button" tabindex="0" aria-label="Clear map filter"
                           (click)="clearMapFilter()"></i>
                    }
                </p-iconfield>
            </div>
            </ng-container>
        </app-dialog>
        <p-menu #menu [model]="toggleMenuItems" [popup]="true" appendTo="body" [baseZIndex]="1000"
                (onHide)="rowMenuEscape?.abort()"
                [style]="{'font-size': '0.9em'}"></p-menu>
    `,
    standalone: false
})
/**
 * Renders the maps-and-layers panel and translates its UI controls into map-service and
 * app-state updates for the active views, including tile-grid and background-layer controls.
 */
export class MapPanelComponent implements OnDestroy {
    protected readonly wmsExperimentalTooltip = WMS_BACKGROUND_EXPERIMENTAL_TOOLTIP;

    mapFilterText = "";
    private readonly mapFilterTextChanges = new BehaviorSubject("");
    private readonly appliedMapFilterTextChanges = this.mapFilterTextChanges.pipe(
        map(filterText => filterText.trim()),
        switchMap(filterText => filterText
            ? timer(MAP_FILTER_DELAY_MS).pipe(map(() => filterText))
            : of(filterText)
        ),
        distinctUntilChanged()
    );
    private readonly originExpansion: Record<string, boolean> = {};
    private readonly stylePresetProjectionChanges = new BehaviorSubject(0);
    private readonly spatialFocus = new SpatialExtentFocus((mapId, layerId, level) =>
        this.mapService.tileLayerParser.coverageDisplayBounds(mapId, layerId, -1, level) as SpatialExtentBounds[]);
    readonly mapTreeView$: Observable<MapPanelTreeView> = combineLatest([
        // A catalog refresh replaces the tree after this panel may already be
        // open. Observe the replacement's completed option updates, rather than
        // racing its subscriptions to the style and preset catalogs.
        this.mapService.maps$.pipe(switchMap(tree => tree.presentationChanged.pipe(
            startWith(undefined),
            map(() => tree)
        ))),
        this.appliedMapFilterTextChanges,
        this.stateService.observe(() => ({
            numViews: this.viewSettings.numViews,
            ids: this.viewSettings.viewIds,
            layerPresets: this.layerState.layerPresetSelectionState.appState.value,
            mapPresets: this.layerState.mapPresetSelectionState.appState.value,
            groupSources: this.layerState.groupLocalRemoteSources.value,
            levels: this.layerState.layerZoomLevelState.appState.value,
            autoLevels: this.layerState.layerAutoZoomLevelState.appState.value,
        }), deepEquals),
        this.stylePresetProjectionChanges,
        this.mapService.layerStateChanged.pipe(
            filter(reason => reason === "visibility" || reason === "external-state"),
            startWith("visibility")
        )
    ]).pipe(
        map(([mapTree, filterText, { numViews, groupSources }]) => ({
            size: mapTree.size,
            nodesByView: Array.from(
                { length: numViews },
                (_, viewIndex) => this.projectSpatialExtentNodes(
                    filterMapTreeNodes(mapTree.nodes, filterText, viewIndex, groupSources, this.originExpansion), viewIndex))
        }))
    );

    subscriptions: Subscription[] = [];
    viewIndices: number[] = [];
    mapAccordionValue: number[] = [0];

    mapsCollapsed: boolean[] = [];

    backgroundLayerIds: Array<string | null> = [null];
    backgroundOpacityValue: number[] = [100];
    backgroundOptions: BackgroundLayerOption[][] = [[]];
    readonly generalPreferencesRequested = output<void>();
    readonly gridModeOptions = [
        {label: "Off", value: "off"}, {label: "XYZ", value: "xyz"}, {label: "NDS", value: "nds"}
    ];
    lastEnabledBackgroundLayerIds: Array<string | null> = [];
    protected openViewPopover?: Popover;
    private outsideViewPopoverClick?: AbortController;
    protected rowMenuEscape?: AbortController;
    tileBordersEnabled: boolean[] = [];
    tileGridModes: TileGridMode[] = [];
    tileGridAutoLevels: boolean[] = [false];
    tileGridColors: string[] = [DEFAULT_TILE_GRID_COLOR];
    tileGridOpacities: number[] = [DEFAULT_TILE_GRID_OPACITY];
    activeStyleOptionGroup: string | null = null;

    syncedOptions: boolean[] = [];
    layerDialogVisible: boolean = false;

    @ViewChild('menu') toggleMenu!: Menu;
    toggleMenuItems: MenuItem[] | undefined;

    @ViewChild('mapLayerDialog') mapLayerDialog: AppDialogComponent | undefined;

    metadataLayerOptions = new Map<string, MetadataLayerOption[]>();

    /** Subscribes the panel UI to map, app-state, and dialog-stack updates. */
    constructor(public readonly drawingDocuments: DrawingDocumentsService, private readonly drawingTools: DrawingToolsService, public mapService: MapDataService,
        protected readonly viewState: MapViewService,
        public appModeService: AppModeService,
        public stateService: AppStateService,
        public keyboardService: KeyboardService,
        private readonly configService: AppConfigService,
        private readonly dialogStack: DialogStackService,
        private readonly featureSearchService: SearchService,
        private readonly infoMessageService: InfoMessageService,
        private readonly styleEditorRequestService: StyleEditorRequestService,
        private readonly mapPresetService: MapPresetService,
        private readonly styleService: MapStyleService,
        public readonly layerState: MapDataState,
        public readonly layout: LayoutState,
        public readonly inspectionState: InspectionPanelService,
        public readonly viewSettings: MapViewState) {
        this.keyboardService.registerShortcut('m', this.toggleLayerDialog.bind(this), true);

        this.subscriptions.push(
            this.mapService.dataSourceInfoChanged.subscribe(mapIds => this.spatialFocus.invalidateMaps(mapIds)),
            this.viewSettings.viewIdsState.subscribe(viewIds => this.spatialFocus.retainViews(viewIds))
        );

        this.subscriptions.push(
            // Replace metadata menus from the current catalog so removed maps disappear.
            this.mapService.maps$.pipe(switchMap(tree => tree.presentationChanged.pipe(
                startWith(undefined), map(() => tree)))).subscribe(mapTree => {
                this.metadataLayerOptions.clear();
                for (const [_, mapItem] of mapTree.maps) {
                    this.metadataLayerOptions.set(
                        mapItem.id,
                        this.mapService.findLayersForMapId(mapItem.id, true)
                            .map(layer => ({
                                label: layer.name,
                                layerId: layer.id,
                                labelIsSet: !!mapItem.layers.get(layer.id)?.labelIsSet,
                                mapTileKey: coreLib.getSourceDataLayerKey(mapItem.id, layer.id, 0)
                            }))
                    );
                }
                const numViews = this.viewSettings.numViews;
                this.tileBordersEnabled = Array.from({ length: numViews }, (_, index) =>
                    this.mapService.maps.getViewTileBorderState(index));
                this.tileGridModes = Array.from({ length: numViews }, (_, index) =>
                    this.mapService.maps.getViewTileGridMode(index));
                this.refreshTileGridControls();
            })
        );

        this.subscriptions.push(
            this.viewState.beforeViewRemoval.subscribe(({ retainedIndices }) => {
                this.lastEnabledBackgroundLayerIds = retainedIndices.map(index =>
                    this.lastEnabledBackgroundLayerIds[index]);
            }),
            this.viewSettings.numViewsState.subscribe(numViews => {
                const previousViewIndices = new Set(this.viewIndices);
                this.viewIndices = Array.from({ length: numViews }, (_, i) => i);
                const validViewIndices = new Set(this.viewIndices);
                this.mapAccordionValue = this.mapAccordionValue.filter(index => validViewIndices.has(index));
                for (const viewIndex of this.viewIndices) {
                    if (!previousViewIndices.has(viewIndex) && !this.mapAccordionValue.includes(viewIndex)) {
                        this.mapAccordionValue.push(viewIndex);
                    }
                }
                if (numViews === 1) {
                    this.mapAccordionValue = [0];
                }
                this.tileBordersEnabled = [];
                this.tileGridModes = [];
                this.viewIndices.forEach(viewIndex => {
                    this.tileBordersEnabled.push(this.mapService.maps.getViewTileBorderState(viewIndex));
                    this.tileGridModes.push(this.mapService.maps.getViewTileGridMode(viewIndex));
                });
                this.refreshTileGridControls();
                this.refreshBackgroundControls();
                while (this.mapsCollapsed.length < this.viewIndices.length) {
                    this.mapsCollapsed.push(false);
                }
                if (this.mapsCollapsed.length > this.viewIndices.length) {
                    this.mapsCollapsed.length = this.viewIndices.length;
                }
                this.syncedOptions = this.viewIndices.map(viewIndex => this.viewState.isSyncOptionsForViewEnabled(viewIndex));
            })
        );

        this.subscriptions.push(
            this.layerState.layerSyncOptionsState.appState.subscribe(_ => {
                const numViews = this.viewSettings.numViews;
                this.syncedOptions = Array.from({ length: numViews }, (_, viewIndex) =>
                    this.viewState.isSyncOptionsForViewEnabled(viewIndex));
            })
        );

        this.subscriptions.push(
            this.viewSettings.backgroundState.appState.subscribe(_ => this.refreshBackgroundControls())
        );

        this.subscriptions.push(
            this.viewSettings.mode2dState.appState.subscribe(_ => this.refreshBackgroundControls())
        );

        this.subscriptions.push(
            this.configService.config$.subscribe(_ => this.refreshBackgroundControls())
        );

        this.subscriptions.push(
            this.viewSettings.viewTileBordersState.appState.subscribe(_ => {
                const numViews = this.viewSettings.numViews;
                this.tileBordersEnabled = Array.from({ length: numViews }, (_, index) =>
                    this.viewSettings.viewTileBordersState.getValue(index));
            })
        );

        this.subscriptions.push(
            this.viewSettings.viewTileGridModeState.appState.subscribe(_ => {
                const numViews = this.viewSettings.numViews;
                this.tileGridModes = Array.from({ length: numViews }, (_, index) =>
                    this.viewSettings.viewTileGridModeState.getValue(index));
                this.refreshTileGridControls();
            })
        );

        this.subscriptions.push(
            this.viewSettings.viewTileGridLevelState.appState.subscribe(_ => this.refreshTileGridControls())
        );
        this.subscriptions.push(
            this.viewSettings.viewTileGridAutoLevelState.appState.subscribe(_ => this.refreshTileGridControls())
        );
        this.subscriptions.push(
            this.viewSettings.viewTileGridColorState.appState.subscribe(_ => this.refreshTileGridControls())
        );
        this.subscriptions.push(
            this.viewSettings.viewTileGridOpacityState.appState.subscribe(_ => this.refreshTileGridControls())
        );

        this.subscriptions.push(
            this.layout.mapsOpenState.subscribe(isOpen => this.setMapsPanelVisible(isOpen))
        );
    }

    /** Brings the floating maps dialog to the top of the dialog stack when shown. */
    onMapLayerDialogShow() {
        this.dialogStack.bringToFront(this.mapLayerDialog);
    }

    /**
     * Applies one presentation filter to the map trees rendered for every view.
     * Input is trimmed; nonempty filters are delayed, while clearing applies immediately.
     */
    updateMapFilter(filterText: string) {
        this.mapFilterText = filterText;
        this.mapFilterTextChanges.next(filterText);
    }

    /** Clears the session-local map-tree filter and restores the canonical tree presentation. */
    clearMapFilter() {
        this.updateMapFilter("");
    }

    /** Keeps PrimeNG tree components attached to the same logical nodes across filter projections. */
    readonly trackMapTreeNode = (
        _index: number,
        node: MapTreeViewNode
    ): string => node.key;

    /** Persists normal tree expansion while keeping filtered projection expansion temporary. */
    updateMapTreeNodeExpansion(node: TreeNode, expanded: boolean): void {
        if (!this.mapFilterText.trim() && node.key !== undefined) {
            if (node.type === "OriginGroup") this.originExpansion[node.key] = expanded;
            else this.mapService.maps.setNodeExpanded(node.key, expanded);
        }
    }

    /** Refreshes independent tile-grid controls from their per-view AppState values. */
    private refreshTileGridControls(): void {
        const numViews = this.viewSettings.numViews;
        this.tileGridAutoLevels = Array.from({ length: numViews }, (_, index) =>
            this.mapService.maps.getViewTileGridAutoLevel(index));
        this.tileGridColors = Array.from({ length: numViews }, (_, index) =>
            this.mapService.maps.getViewTileGridColor(index));
        this.tileGridOpacities = Array.from({ length: numViews }, (_, index) =>
            this.mapService.maps.getViewTileGridOpacity(index));
    }

    /** Rebuilds the background dropdown contents and resolved per-view selection state. */
    private refreshBackgroundControls() {
        const numViews = this.viewSettings.numViews;
        const backgroundLayers = this.configService.snapshot.backgroundLayers;
        const defaultBackgroundLayerId = this.configService.snapshot.defaultBackgroundLayerId;

        this.backgroundLayerIds = Array.from({ length: numViews }, (_, index) =>
            this.viewSettings.resolveBackgroundState(index, backgroundLayers, defaultBackgroundLayerId).layerId);
        this.backgroundOpacityValue = Array.from({ length: numViews }, (_, index) =>
            this.viewSettings.getBackgroundOpacity(index));
        this.backgroundOptions = Array.from({ length: numViews }, (_, index) =>
            this.createBackgroundOptions(index, backgroundLayers));
        this.backgroundLayerIds.forEach((layerId, index) => {
            if (layerId !== null) {
                this.lastEnabledBackgroundLayerIds[index] = layerId;
            }
        });
        this.lastEnabledBackgroundLayerIds.length = numViews;
    }

    /** Builds the background-layer dropdown options for one view, including 3D WMS gating. */
    private createBackgroundOptions(viewIndex: number, backgroundLayers: readonly BackgroundLayerConfig[]): BackgroundLayerOption[] {
        const is2d = this.viewSettings.mode2dState.getValue(viewIndex);
        return backgroundLayers.map(layer => ({
            label: layer.name,
            value: layer.id,
            disabled: !is2d && layer.type === "wms",
            experimental: layer.type === "wms"
        }));
    }

    /** Reuse drawing selection and autosave ownership; raw editing remains an explicit action. */
    async editDrawing(mapId: string): Promise<void> {
        try { await this.drawingTools.openDocument(mapId); }
        catch (error) { this.drawingDocuments.notify('edit', String(error)); }
    }

    /** Keep submenus anchored to the row after the overflow menu closes. */
    showMapActions(event: MouseEvent, index: number, node: MapTreeViewNode, settings: Popover, metadata: Popover) {
        const anchor = event.currentTarget as HTMLElement;
        const items: MenuItem[] = [
            {label: `Map configuration for ${node.id}`, icon: 'pi pi-cog', command: () => this.toggleViewPopover(event, settings, anchor)},
            {label: 'Service metadata', icon: 'pi pi-code', disabled: !this.metadataLayerOptions.get(node.id)?.length,
                command: () => this.toggleViewPopover(event, metadata, anchor)}
        ];
        if (node.canFocus) items.unshift({label: 'Focus on map', icon: 'pi pi-compass', command: () => this.focusMap(event, index, node.id)});
        this.showLayersToggleMenu(event, index, node.id, '', items);
    }

    showLayerActions(event: MouseEvent, index: number, mapId: string, layerId: string, canFocus: boolean) {
        const level = this.viewState.getEffectiveMapLayerLevel(index, mapId, layerId);
        const auto = this.viewState.isMapLayerAutoLevelEnabled(index, mapId, layerId);
        const layer = this.mapService.maps.getFeatureLayer(mapId, layerId);
        const levels = layer?.info.zoomLevelsKnown ? layer.info.zoomLevels : undefined;
        const items: MenuItem[] = [
            {label: 'Increase data level', icon: 'pi pi-plus', disabled: level >= (levels?.at(-1) ?? 15) || levels?.length === 0,
                command: () => this.onLayerLevelChanged(level + 1, index, mapId, layerId)},
            {label: 'Decrease data level', icon: 'pi pi-minus', disabled: level <= (levels?.[0] ?? 0) || levels?.length === 0,
                command: () => this.onLayerLevelChanged(level - 1, index, mapId, layerId)},
            {label: auto ? 'Use manual level' : 'Use automatic level', command: () => this.toggleLayerAutoLevel(index, mapId, layerId)}
        ];
        if (canFocus) items.unshift({label: 'Focus on layer', icon: 'pi pi-compass', command: () => this.focusLayer(event, index, mapId, layerId)});
        this.showLayersToggleMenu(event, index, mapId, layerId, items);
    }

    /** Add the visibility and scoped-search commands shared by map, group and layer rows. */
    showLayersToggleMenu(event: MouseEvent, viewIndex: number, mapId: string, layerId: string, actions: MenuItem[] = []) {
        event.stopPropagation();
        const selectedMapLayers = this.featureSearchMapLayersForMenuScope(mapId, layerId);
        this.toggleMenuItems = [
            ...actions,
            ...(actions.length ? [{separator: true}] : []),
            ...(!layerId && this.drawingDocuments.documents.has(mapId) ? [
                {label: 'Open in Editor', command: () => this.drawingDocuments.open(mapId)},
                {label: 'Edit drawing', command: () => this.editDrawing(mapId)},
                {label: 'Remove local map', command: () => { void this.drawingDocuments.remove(mapId); }},
                {separator: true}
            ] : []),
            {
                label: 'Toggle All Off But This',
                command: () => {
                    for (const layer of this.mapService.maps.allFeatureLayers()) {
                        this.viewState.setMapLayerVisibility(viewIndex, layer.mapId, layer.id, layer.mapId.startsWith(mapId) && (!layerId || layer.id === layerId));
                    }
                }
            },
            {
                label: 'Toggle All On But This',
                command: () => {
                    for (const layer of this.mapService.maps.allFeatureLayers()) {
                        this.viewState.setMapLayerVisibility(viewIndex, layer.mapId, layer.id, !layer.mapId.startsWith(mapId) || !!(layerId && layer.id !== layerId));
                    }
                }
            },
            {
                label: 'Toggle All Off',
                command: () => {
                    for (const layer of this.mapService.maps.allFeatureLayers()) {
                        this.viewState.setMapLayerVisibility(viewIndex, layer.mapId, layer.id, false);
                    }
                }
            },
            {
                label: 'Toggle All On',
                command: () => {
                    for (const layer of this.mapService.maps.allFeatureLayers()) {
                        this.viewState.setMapLayerVisibility(viewIndex, layer.mapId, layer.id, true);
                    }
                }
            },
            { separator: true },
            {
                label: this.featureSearchMenuLabel(mapId, layerId, selectedMapLayers.length),
                icon: 'pi pi-search',
                disabled: selectedMapLayers.length === 0,
                command: () => {
                    this.startScopedFeatureSearch(viewIndex, selectedMapLayers);
                }
            }
        ];
        this.toggleMenu.toggle(event);
        this.rowMenuEscape?.abort();
        if (this.toggleMenu.overlayVisible) {
            this.rowMenuEscape = this.capturePopupEscape(event.currentTarget as HTMLElement, () => this.toggleMenu.hide());
        }
    }

    /** Collects feature layers covered by one maps-panel row, preserving tree order and excluding SourceData. */
    private featureSearchMapLayersForMenuScope(mapId: string, layerId: string): FeatureSearchMapLayerRef[] {
        const isExactMap = this.mapService.maps.maps.has(mapId);
        const result: FeatureSearchMapLayerRef[] = [];
        for (const layer of this.mapService.maps.allFeatureLayers()) {
            if (this.mapService.maps.maps.get(layer.mapId)?.info.origin === "virtual") continue;
            const mapMatches = isExactMap ? layer.mapId === mapId : layer.mapId.startsWith(mapId);
            if (!mapMatches || (layerId && layer.id !== layerId)) {
                continue;
            }
            result.push({ mapId: layer.mapId, layerId: layer.id });
        }
        return result;
    }

    /** Labels the row-scoped feature-search action for map, group, and layer rows. */
    private featureSearchMenuLabel(mapId: string, layerId: string, layerCount: number): string {
        if (!layerCount) {
            return "No Feature Layers to Search";
        }
        if (layerId) {
            return "Search Features in This Layer";
        }
        return this.mapService.maps.maps.has(mapId)
            ? "Search Features in This Map"
            : "Search Features in This Group";
    }

    /** Starts a feature search scoped to the selected maps-panel row and current view. */
    private startScopedFeatureSearch(viewIndex: number, selectedMapLayers: FeatureSearchMapLayerRef[]): void {
        if (!selectedMapLayers.length) {
            return;
        }
        this.featureSearchService.run("true", {
            selectedMapLayers,
            selectedMapLayersManual: true,
            selectedViewIndices: [viewIndex]
        });
        this.infoMessageService.showInfo(
            selectedMapLayers.length === 1
                ? "Started search in selected layer"
                : `Started search in ${selectedMapLayers.length} selected layers`
        );
    }

    /** Toggles the visibility of the maps panel dialog. */
    toggleLayerDialog() {
        this.setMapsPanelVisible(!this.layerDialogVisible);
    }

    /** Publish scalar controls without geometry reads, including layers hidden by the tree filter. */
    private projectSpatialExtentNodes(nodes: MapTreeViewNode[], viewIndex: number, mapId = ""): MapTreeViewNode[] {
        for (const node of nodes) {
            const owner = node.type === "Map" ? node.id : mapId;
            if (node.type === "Map") {
                node.hasIncompleteSpatialExtent = this.mapService.hasIncompleteSpatialExtent(owner);
                const source = this.mapService.maps.maps.get(owner);
                node.canFocus = !!source && Object.keys(source.info.layers).some(layerId =>
                    this.focusLayerLevel(owner, layerId, viewIndex) !== null);
            } else if (node.type === "Features") {
                node.canFocus = this.focusLayerLevel(owner, node.id, viewIndex) !== null;
                node.rowPreset = node.children?.find(child => child.type === "Preset");
            }
            if (node.children) this.projectSpatialExtentNodes(node.children, viewIndex, owner);
        }
        return nodes;
    }

    /** Resolve an eligible layer using accepted scalar metadata and the current display level. */
    private focusLayerLevel(mapId: string, layerId: string, viewIndex: number): number | null {
        const layer = this.mapService.mapgetLayer(mapId, layerId);
        if (!layer || layer.info.serviceMetadata || !this.mapService.spatialExtentSummary(mapId, layerId)?.hasBounds) return null;
        const level = layer.partitionKind === "object" ? layer.tileAssociationLevel :
            this.viewState.getEffectiveMapLayerLevel(viewIndex, mapId, layerId);
        return level !== null && Number.isInteger(level) && level >= 0 && level <= 15 ? level : null;
    }

    /** Map focus includes hidden layers independently of overlay visibility. */
    focusMap(event: Event, viewIndex: number, mapId: string): void {
        this.focusSpatialExtent(event, viewIndex, mapId);
    }

    /** Read full region bounds only when the user activates this layer's Focus control. */
    focusLayer(event: Event, viewIndex: number, mapId: string, layerId: string): void {
        this.focusSpatialExtent(event, viewIndex, mapId, layerId);
    }

    /** Cache the final envelope by logical view, metadata generation and current layer levels. */
    private focusSpatialExtent(event: Event, viewIndex: number, mapId: string, layerId?: string): void {
        event.stopPropagation();
        const source = this.mapService.maps.maps.get(mapId);
        if (!source || !this.viewSettings.viewIds[viewIndex]) return;
        const layers = (layerId === undefined ? Object.keys(source.info.layers) : [layerId]).flatMap(id => {
            const level = this.focusLayerLevel(mapId, id, viewIndex);
            return level === null ? [] : [{layerId: id, level}];
        });
        const rectangle = this.spatialFocus.rectangle({viewId: this.viewSettings.viewIdAt(viewIndex), mapId, layerId,
            generation: this.mapService.mapMetadataGeneration(mapId), layers});
        if (!rectangle) return;
        this.viewSettings.focusedView = viewIndex;
        this.viewState.moveToRectangleTopic.next({targetView: viewIndex, rectangle});
    }

    /** Writes the current background-layer selection and opacity for one view back into app state. */
    updateBackgroundLayer(viewIndex: number) {
        if (this.backgroundLayerIds[viewIndex] !== null) {
            this.lastEnabledBackgroundLayerIds[viewIndex] = this.backgroundLayerIds[viewIndex];
        }
        this.viewSettings.setBackgroundState(viewIndex, this.backgroundLayerIds[viewIndex], this.backgroundOpacityValue[viewIndex]);
        this.viewState.syncBackgroundSettings(viewIndex);
    }

    /** Changing the canvas colour never implicitly enables or replaces the imagery. */
    setBackgroundColor(viewIndex: number, color: string) {
        const {layerId, opacity} = this.viewSettings.getBackgroundState(viewIndex);
        this.viewSettings.setBackgroundState(viewIndex, layerId, opacity, color);
        this.viewState.syncBackgroundSettings(viewIndex);
    }

    /** Returns whether the selected view currently has a background layer enabled. */
    isBackgroundEnabled(viewIndex: number): boolean {
        return this.backgroundLayerIds[viewIndex] !== null;
    }

    /** Enables or disables the selected view background while remembering the last active layer id locally. */
    setBackgroundEnabled(viewIndex: number, enabled: boolean) {
        if (!enabled) {
            if (this.backgroundLayerIds[viewIndex] !== null) {
                this.lastEnabledBackgroundLayerIds[viewIndex] = this.backgroundLayerIds[viewIndex];
            }
            this.backgroundLayerIds[viewIndex] = null;
            this.updateBackgroundLayer(viewIndex);
            return;
        }

        const restoredLayerId = this.lastEnabledBackgroundLayerIds[viewIndex];
        const restoredOption = this.backgroundOptions[viewIndex]?.find(option =>
            option.value === restoredLayerId && !option.disabled);
        const fallbackOption = this.backgroundOptions[viewIndex]?.find(option => !option.disabled);
        this.backgroundLayerIds[viewIndex] = restoredOption?.value ?? fallbackOption?.value ?? null;
        this.updateBackgroundLayer(viewIndex);
    }

    /** Release the document listener and state observers when the panel is removed. */
    ngOnDestroy(): void {
        this.dismissViewPopover();
        this.rowMenuEscape?.abort();
        this.spatialFocus.clear();
        for (const subscription of this.subscriptions) subscription.unsubscribe();
    }

    /** A single open popup can belong to either view. Capture outside presses before
     * the map canvas or an accordion button consumes the event. Nested pickers
     * open inside their owning popup so using them keeps the popup open. */
    toggleViewPopover(event: MouseEvent, popover: Popover, trigger = event.currentTarget as HTMLElement): void {
        event.stopPropagation();
        const wasOpen = popover.overlayVisible;
        this.dismissViewPopover();
        if (wasOpen) return;

        popover.show(event, trigger);
        this.openViewPopover = popover;
        this.outsideViewPopoverClick = this.capturePopupEscape(trigger, () => this.dismissViewPopover());
        const doc = trigger.ownerDocument;
        doc.addEventListener("pointerdown", outside => {
            const target = outside.target;
            if (!(target instanceof Node) || trigger.contains(target) || popover.container?.contains(target)) return;
            this.dismissViewPopover();
        }, {capture: true, signal: this.outsideViewPopoverClick.signal});
    }

    /** A popup and its Maps dialog both listen for Escape on the document.
     * Consume it once before either bubbling listener can close the other surface. */
    private capturePopupEscape(trigger: HTMLElement, dismiss: () => void): AbortController {
        const controller = new AbortController();
        trigger.ownerDocument.addEventListener("keydown", event => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            dismiss();
            trigger.focus();
        }, {capture: true, signal: controller.signal});
        return controller;
    }

    /** PrimeNG also closes popups on Escape. Ignore delayed hide events from an earlier popup. */
    viewPopoverHidden(popover: Popover): void {
        if (this.openViewPopover === popover && !popover.overlayVisible) {
            this.outsideViewPopoverClick?.abort();
            this.openViewPopover = undefined;
        }
    }

    private dismissViewPopover(): void {
        this.outsideViewPopoverClick?.abort();
        this.openViewPopover?.hide();
        this.openViewPopover = undefined;
    }

    /** Opens the selected tile-zero metadata layer and closes its picker. */
    inspectMetadataLayer(option: MetadataLayerOption | null, popover: Popover, viewIndex: number): void {
        if (!option) {
            return;
        }
        this.inspectionState.setSelection({
            mapTileKey: option.mapTileKey
        } as SelectedSourceData, undefined, false, false, this.viewSettings.viewIdAt(viewIndex));
        popover.hide();
    }

    /** Toggle the persisted presentation preference without changing datasource ownership. */
    toggleSourceGrouping(event: Event): void {
        event.stopPropagation();
        this.layerState.groupLocalRemoteSources.next(!this.layerState.groupLocalRemoteSources.value);
    }

    /** Group controls target real map IDs; synthetic grouping IDs never reach acquisition. */
    toggleOriginGroup(viewIndex: number, node: MapTreeViewNode, visible: boolean): void {
        for (const mapId of node.mapIds ?? []) this.toggleLayer(viewIndex, mapId, '', visible);
    }

    /** Sets the visibility of one map or layer entry for a specific view. */
    toggleLayer(viewIndex: number, mapName: string, layerName: string = "", state: boolean) {
        this.viewState.setMapLayerVisibility(viewIndex, mapName, layerName, state);
    }

    /** Returns the stable test id for one map tab. */
    getMapTabTestId(viewIndex: number): string {
        return `map-tab-${viewIndex}`;
    }

    /** Returns the stable test id for one background-layer selector. */
    getBackgroundSelectTestId(viewIndex: number): string {
        return `background-select-${viewIndex}`;
    }

    /** Returns the stable test id for one tile-grid level input. */
    getTileGridLevelTestId(viewIndex: number): string {
        return `tile-grid-level-${viewIndex}`;
    }

    /** Returns the stable test id for one tile-grid auto-level button. */
    getTileGridAutoLevelTestId(viewIndex: number): string {
        return `tile-grid-auto-level-${viewIndex}`;
    }

    /** Returns the stable test id for one tile-grid colour picker. */
    getTileGridColorTestId(viewIndex: number): string {
        return `tile-grid-color-${viewIndex}`;
    }

    /** Returns the stable test id for one tile-grid opacity slider. */
    getTileGridOpacityTestId(viewIndex: number): string {
        return `tile-grid-opacity-${viewIndex}`;
    }

    /** Returns the stable test id for one background opacity slider. */
    getBackgroundOpacitySliderTestId(viewIndex: number): string {
        return `background-opacity-slider-${viewIndex}`;
    }

    /** Sets per-view tile-border visualization. */
    setViewTileBorders(viewIndex: number, enabled: boolean) {
        this.viewState.setViewTileBorderVisibility(viewIndex, enabled);
        this.tileBordersEnabled[viewIndex] = this.mapService.maps.getViewTileBorderState(viewIndex);
    }

    /** Off retains the last coordinate mode for the header's quick toggle. */
    selectGridMode(viewIndex: number, mode: TileGridMode | "off") {
        this.stateService.transaction(() => {
            if (mode !== "off") this.viewState.setViewTileGridMode(viewIndex, mode);
            this.setViewTileBorders(viewIndex, mode !== "off");
        });
        this.refreshTileGridControls();
    }

    /** Returns the highest grid level supported by one coordinate mode. */
    maxTileGridLevel(mode: TileGridMode): number {
        return tileGridMaxLevel(mode);
    }

    /** Applies a manually chosen grid level and disables automatic level selection. */
    onTileGridLevelChanged(viewIndex: number, level: number | null): void {
        if (level === null || !Number.isFinite(level)) {
            return;
        }
        if (this.viewState.isViewTileGridAutoLevelEnabled(viewIndex)) {
            this.viewState.setViewTileGridAutoLevel(viewIndex, false);
        }
        this.viewState.setViewTileGridLevel(viewIndex, Math.max(0, Math.floor(level)));
        this.refreshTileGridControls();
    }

    /** Toggles automatic viewport-based level selection for one grid. */
    toggleTileGridAutoLevel(viewIndex: number): void {
        const nextState = !this.viewState.isViewTileGridAutoLevelEnabled(viewIndex);
        this.viewState.setViewTileGridAutoLevel(viewIndex, nextState);
        this.refreshTileGridControls();
    }

    /** Returns the grid level currently shown or rendered for one view. */
    displayTileGridLevel(viewIndex: number): number {
        return this.viewState.getEffectiveViewTileGridLevel(viewIndex);
    }

    /** Sets the line-grid RGB colour for one view. */
    setTileGridColor(viewIndex: number, color: string): void {
        this.viewState.setViewTileGridColor(viewIndex, color);
        this.refreshTileGridControls();
    }

    /** Sets the line-grid opacity percentage for one view. */
    setTileGridOpacity(viewIndex: number, opacity: number | null): void {
        if (opacity === null) {
            return;
        }
        this.viewState.setViewTileGridOpacity(viewIndex, opacity);
        this.refreshTileGridControls();
    }

    /** Returns the view/layer-qualified identity of one stylesheet option group. */
    styleOptionGroupKey(node: StyleOptionNode, viewIndex: number): string {
        return `${viewIndex}:${node.mapId}:${node.layerId}:${node.styleOptionGroupId}`;
    }

    /** Marks every option from the hovered or focused stylesheet group as active. */
    activateStyleOptionGroup(node: StyleOptionNode, viewIndex: number): void {
        this.activeStyleOptionGroup = this.styleOptionGroupKey(node, viewIndex);
    }

    /** Clears the group unless pointer or focus moved to another row in the same group. */
    deactivateStyleOptionGroup(event: MouseEvent | FocusEvent, node: StyleOptionNode, viewIndex: number): void {
        const groupKey = this.styleOptionGroupKey(node, viewIndex);
        const relatedTarget = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
        const relatedGroup = relatedTarget?.closest<HTMLElement>(".map-option-row")?.dataset["styleOptionGroup"];
        if (relatedGroup !== groupKey && this.activeStyleOptionGroup === groupKey) {
            this.activeStyleOptionGroup = null;
        }
    }

    /** Returns whether one rendered option belongs to the current hover or focus group. */
    isStyleOptionGroupActive(node: StyleOptionNode, viewIndex: number): boolean {
        return this.activeStyleOptionGroup === this.styleOptionGroupKey(node, viewIndex);
    }

    /** Requests the existing guarded style editor for a map option's stylesheet. */
    openStyleSheet(event: Event, node: StyleOptionNode): void {
        event.preventDefault();
        event.stopPropagation();
        this.styleEditorRequestService.open(node.styleId);
    }

    /** Returns the stable editor-button test id for one style group in one view. */
    styleOptionEditButtonTestId(node: StyleOptionNode, viewIndex: number): string {
        const suffix = `${node.mapId}-${node.layerId}-${node.styleOptionGroupId}`
            .replace(/[^a-zA-Z0-9_-]+/g, "-");
        return `style-option-edit-${viewIndex}-${suffix}`;
    }

    /** Returns a stable selector for one concrete option checkbox. */
    styleOptionCheckboxTestId(node: StyleOptionNode, viewIndex: number): string {
        const suffix = `${node.mapId}-${node.layerId}-${node.styleId}-${node.id}`
            .replace(/[^a-zA-Z0-9_-]+/g, "-");
        return `style-option-${viewIndex}-${suffix}`;
    }

    /** Applies a manually chosen layer level and disables auto-level for that layer. */
    onLayerLevelChanged(level: number | null, viewIndex: number, mapName: string, layerName: string) {
        if (level === null || !Number.isFinite(level)) {
            return;
        }
        const previous = this.viewState.getEffectiveMapLayerLevel(viewIndex, mapName, layerName);
        if (this.viewState.isMapLayerAutoLevelEnabled(viewIndex, mapName, layerName)) {
            this.viewState.setMapLayerAutoLevel(viewIndex, mapName, layerName, false);
        }
        this.viewState.setMapLayerLevel(viewIndex, mapName, layerName, Math.max(0, Math.floor(level)), level > previous);
    }

    /** Toggles automatic level selection for one layer in one view. */
    toggleLayerAutoLevel(viewIndex: number, mapName: string, layerName: string) {
        const nextState = !this.viewState.isMapLayerAutoLevelEnabled(viewIndex, mapName, layerName);
        this.viewState.setMapLayerAutoLevel(viewIndex, mapName, layerName, nextState);
    }

    /** Returns the catalog startup status for a map tree entry. */
    dataSourceStatus(mapInfo: MapInfoItem) {
        return dataSourceReadinessStatus(mapInfo);
    }

    /** Maps datasource startup status to the small connectivity indicator class. */
    dataSourceStatusClass(mapInfo: MapInfoItem): string {
        return dataSourceReadinessStatus(mapInfo);
    }

    /** Returns a concise datasource status tooltip for ready, initializing, and failed entries. */
    dataSourceStatusTooltip(mapInfo: MapInfoItem): string {
        return this.mapService.dataSourceStatusText(mapInfo);
    }

    /** Returns the CSS percentage used by the datasource loading pie indicator. */
    dataSourceProgressIndicator(mapInfo: MapInfoItem): string {
        const progress = this.mapService.dataSourceProgressPercent(mapInfo);
        return progress === null ? "0%" : `${progress}%`;
    }

    protected readonly optionPickerColor = stylePickerColor;

    /** Routes picker edits through the same option state owner as text and Boolean controls. */
    setStyleColorOption(node: StyleOptionNode, viewIndex: number, event: ColorPickerChangeEvent): void {
        event.originalEvent.preventDefault();
        if (typeof event.value !== "string") return;
        node.value[viewIndex] = event.value;
        this.updateStyleOption(node, viewIndex);
    }

    /** Persists a style option change and triggers visualization refresh for the affected view. */
    updateStyleOption(node: StyleOptionNode, viewIndex: number) {
        this.mapService.applyStyleOptionChange(node, viewIndex);
    }

    /** Applies one embedded preset through the shared map/style owner. */
    selectLayerPreset(node: LayerPresetNode, viewIndex: number, presetKey: string): void {
        const preset = node.presets.find(candidate => candidate.key === presetKey);
        this.mapService.applyLayerPreset(viewIndex, node.mapId, node.layerId, preset?.ref ?? null);
        this.stylePresetProjectionChanges.next(this.stylePresetProjectionChanges.getValue() + 1);
    }

    /** Applies a map composition through the shared owner, preserving sync-conflict feedback. */
    selectMapPreset(mapId: string, viewIndex: number, presetId: string): void {
        if (!this.mapService.applyMapPreset(viewIndex, mapId, presetId || null)) {
            this.mapService.maps.setMapPresetSelection(viewIndex, mapId, null);
            if (presetId && this.syncedOptions[viewIndex]) {
                this.infoMessageService.showError(`Map preset '${presetId}' is unavailable or conflicts with synchronized layer options.`);
            }
        }
        this.stylePresetProjectionChanges.next(this.stylePresetProjectionChanges.getValue() + 1);
    }

    /** Disables map compositions that contradict the current view's layer-sync mode. */
    mapPresetOptionsForView(mapId: string, viewIndex: number): Array<{
        label: string;
        value: string;
        disabled?: boolean;
    }> {
        const map = this.mapService.maps.maps.get(mapId);
        if (!map || !this.syncedOptions[viewIndex]) {
            return map?.mapPresetOptions ?? [];
        }
        return map.mapPresetOptions.map(option => {
            const preset = map.mapPresets.find(candidate => candidate.id === option.value);
            return {
                ...option,
                disabled: !!preset && this.mapService.maps.mapPresetHasSyncConflict(map, preset)
            };
        });
    }

    /** Toggles projection of editable options owned by the current preset. */
    toggleStylePresetOptions(event: Event, node: LayerPresetNode, viewIndex: number): void {
        event.preventDefault();
        event.stopPropagation();
        this.mapService.maps.setLayerPresetExpanded(
            viewIndex,
            node.mapId,
            node.layerId,
            !node.expandedPresetOptions[viewIndex]);
        this.stylePresetProjectionChanges.next(this.stylePresetProjectionChanges.getValue() + 1);
    }

    /** Returns the selected preset's single stylesheet for editor shortcuts, or an empty list when no preset resolves. */
    selectedPresetStyleIds(node: LayerPresetNode, viewIndex: number): string[] {
        const preset = node.presets.find(candidate => candidate.key === node.selectedPresetKeys[viewIndex]);
        return preset ? [preset.styleId] : [];
    }

    /** Opens one style sheet from the preset row's retained edit shortcut. */
    openPresetStyleSheet(event: Event, styleId: string): void {
        event.preventDefault();
        event.stopPropagation();
        this.styleEditorRequestService.open(styleId);
    }

    /** Returns the stable test id for one layer/view preset row. */
    stylePresetRowTestId(node: LayerPresetNode, viewIndex: number): string {
        return `style-preset-${viewIndex}-${this.stylePresetTestIdSuffix(node)}`;
    }

    /** Returns the stable test id for one preset owned-option expansion control. */
    stylePresetExpandTestId(node: LayerPresetNode, viewIndex: number): string {
        return `style-preset-expand-${viewIndex}-${this.stylePresetTestIdSuffix(node)}`;
    }

    /** Returns the stable test id for one preset-row stylesheet shortcut. */
    stylePresetEditButtonTestId(node: LayerPresetNode, viewIndex: number, styleId: string): string {
        const styleSuffix = styleId.replace(/[^a-zA-Z0-9_-]+/g, "-");
        return `style-preset-edit-${viewIndex}-${this.stylePresetTestIdSuffix(node)}-${styleSuffix}`;
    }

    /** Produces a DOM-safe suffix from one concrete preset row identity. */
    private stylePresetTestIdSuffix(node: LayerPresetNode): string {
        return `${node.mapId}-${node.layerId}`.replace(/[^a-zA-Z0-9_-]+/g, "-");
    }

    /** Adds the comparison view exposed by the Maps panel's two-view controls. */
    addView() {
        if (this.viewSettings.numViews < 2) {
            this.viewSettings.numViews += 1;
        }
    }

    /** Removes one view, keeping at least a single map view alive. */
    removeView(event: MouseEvent, index: number) {
        event.stopPropagation();
        this.viewState.removeView(index);
    }

    /** Toggles option synchronization for the selected view. */
    syncOptionsForView(event: Event, viewIndex: number) {
        event.stopPropagation();
        const nextState = !this.viewState.isSyncOptionsForViewEnabled(viewIndex);
        this.viewState.setSyncOptionsForView(viewIndex, nextState);
        const numViews = this.viewSettings.numViews;
        this.syncedOptions = Array.from({ length: numViews }, (_, index) =>
            this.viewState.isSyncOptionsForViewEnabled(index));
    }

    /** Closes the maps panel through shared app state. */
    protected closeMapsPanel() {
        this.setMapsPanelVisible(false);
    }

    /** Keeps direct PrimeNG dialog closes, Escape, shortcuts, and the main-bar button in one state path. */
    protected setMapsPanelVisible(isVisible: boolean) {
        if (!isVisible) this.dismissViewPopover();
        this.layerDialogVisible = isVisible;
        if (this.layout.mapsOpenState.getValue() !== isVisible) {
            this.layout.mapsOpenState.next(isVisible);
        }
    }

    protected readonly removeGroupPrefix = removeGroupPrefix;
}
