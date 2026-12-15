import {EditorWorkspaceService} from "../editor/editor-workspace.service";
import { DrawingState } from "../drawing/drawing.state";
import {NgModel} from "@angular/forms";
import {ToggleSwitchChangeEvent} from "primeng/toggleswitch";
import {LocationPolicyService} from "../geolocation/location-policy.service";
import {
    Component,
    ChangeDetectorRef,
    OnDestroy,
    OnInit,
    ViewChild
} from '@angular/core';
import { Subscription } from "rxjs";
import { CoordinatesPolicyService } from "../coordinates/coordinates-policy.service";
import { environment } from "../environments/environment";
import {
    DEFAULT_DRILL_PICK_RADIUS,
    defaultHoverLabelFieldKey,
    MAX_DRILL_PICK_RADIUS,
    MAX_SIMULTANEOUS_INSPECTIONS,
    MIN_DRILL_PICK_RADIUS,
    type HoverLabelFieldConfig
} from "../inspection/inspection.model";
import { InspectionState } from "../inspection/inspection.state";
import { AppDialogComponent } from "../layout/app-dialog.component";
import { PREFERENCES_DIALOG_LAYOUT_ID } from "../layout/layout.model";
import { LayoutService } from "../layout/layout.service";
import { DialogStackService } from "../layout/dialog-stack.service";
import { MapDataService } from "../mapdata/mapdata.service";
import { searchStyleFieldCandidates, type FeatureSearchStyleFieldCandidate } from "../search/search.model";
import {
    getTileSubsetLayerRenderAutoWorkerCount
} from "../mapview/deck/tile-subset-layer-render.service";
import {
    clampFeatureZoomClearanceMeters,
    clampMapZoomStep,
    DEFAULT_FEATURE_ZOOM_CLEARANCE_METERS,
    DEFAULT_MAP_ZOOM_STEP,
    MAX_FEATURE_ZOOM_CLEARANCE_METERS,
    MAX_MAP_ZOOM_STEP,
    MIN_FEATURE_ZOOM_CLEARANCE_METERS,
    MIN_MAP_ZOOM_STEP
} from "../mapview/mapview.model";
import { MapViewService, ViewRecalculationReason } from "../mapview/mapview.service";
import { MapViewState } from "../mapview/mapview.state";
import { FeatureSearchSchemaService } from "../search/feature-search-schema.service";
import {
    DEFAULT_LOCATION_SEARCH_RESULT_LIMIT,
    MAX_LOCATION_SEARCH_RESULT_LIMIT
} from "../geolocation/geolocation.model";
import { GeolocationState } from "../geolocation/geolocation.state";
import { connectionRetryPolicySchema } from "../mapdata/connection-retry-policy.model";
import { InfoMessageService } from "../diagnostics/info.service";
import {
    clampLod3TileThreshold,
    DEFAULT_LOD3_TILE_THRESHOLD,
    MAX_LOD3_TILE_THRESHOLD,
    MIN_LOD3_TILE_THRESHOLD
} from "../mapview/presentation-lod.model";
import {
    DEFAULT_POINT_CLOUD_MAX_POINTS,
    MIN_POINT_CLOUD_MAX_POINTS,
    MAX_POINT_CLOUD_MAX_POINTS,
    pointCloudMaxPointsSchema
} from "../mapview/point-cloud-policy.model";
import {
    AUTO_TILE_SUBSET_RENDER_WORKER_COUNT,
    clampTileSubsetRenderWorkerCount,
    DEFAULT_VISIBLE_TILE_LIMIT,
    MAX_TILE_SUBSET_RENDER_WORKER_COUNT
} from "../mapview/tile-render-policy.model";
import { AppStateService } from "../appstate/appstate.service";
import { MapStyleService } from "../mapstyle/mapstyle.service";

@Component({
    selector: 'preferences',
    template: `
        <app-dialog header="Preferences" [(visible)]="dialogVisible" [position]="'center'"
                    [resizable]="false" [modal]="false" [draggable]="true" #pref class="pref-dialog"
                    [persistLayout]="true" [layoutId]="dialogLayoutId"
                    (onShow)="onDialogShow()">
            <p-tabs [(value)]="activeTab" class="preferences-tabs" data-testid="preferences-tabs" scrollable>
                <p-tablist>
                    <p-tab value="general" data-testid="preferences-tab-general">General</p-tab>
                    <p-tab value="inspection" data-testid="preferences-tab-inspection">Inspect & Search</p-tab>
                    <p-tab value="hover-labels" data-testid="preferences-tab-hover-labels">Hover Labels</p-tab>
                    <p-tab value="rendering" data-testid="preferences-tab-rendering">Rendering</p-tab>
                    <p-tab value="storage" data-testid="preferences-tab-storage">Storage</p-tab>
                    <p-tab value="connection" data-testid="preferences-tab-connection">Connection</p-tab>
                </p-tablist>
                <p-tabpanels>
                    <p-tabpanel value="general">
                        <div class="slider-container">
                            <label for="drawing-compact-toolbar">Always show compact tray for drawing tools</label>
                            <p-toggleswitch inputId="drawing-compact-toolbar"
                                [ngModel]="drawing.compactToolbar.value"
                                (ngModelChange)="drawing.compactToolbar.next($event)"/>
                        </div>
                        @for (viewId of viewSettings.viewIds; track viewId; let index = $index) {
                            <div class="slider-container">
                                <label [for]="'map-scale-' + viewId">Map scale{{viewSettings.viewIds.length > 1 ? ' · View ' + (index + 1) : ''}}</label>
                                <p-toggleswitch [inputId]="'map-scale-' + viewId" [attr.data-testid]="'map-scale-preference-' + index"
                                    [ngModel]="viewSettings.viewScaleState.getValue(viewId)"
                                    (ngModelChange)="viewSettings.viewScaleState.next(viewId, $event)"/>
                            </div>
                        }
                        <div class="slider-container">
                            <label [for]="mapZoomStepInput">Zoom Speed
                                <i class="pi pi-info-circle"
                                   pTooltip="Controls mouse-wheel zoom sensitivity and the Q/E / +/- zoom step."
                                   tooltipPosition="top"></i>
                            </label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="mapZoomStepInput"
                                           (ngModelChange)="onMapZoomStepInputChange($event)"
                                           (keydown.enter)="applyMapZoomStep()"/>
                                    <p-slider [(ngModel)]="mapZoomStepInput"
                                              (ngModelChange)="onMapZoomStepSliderChange($event)"
                                              class="w-full"
                                              [min]="MIN_MAP_ZOOM_STEP"
                                              [max]="MAX_MAP_ZOOM_STEP"
                                              [step]="0.05"></p-slider>
                                </div>
                                <p-button (click)="applyMapZoomStep()"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!mapZoomStepChanged"></p-button>
                            </div>
                        </div>
                        <p-divider></p-divider>
                        <map-symbol-scale inputId="preferences-map-symbol-scale"/>
                        <p-divider></p-divider>
                        <div class="slider-container">
                            <label for="max-tiles-to-load">Max Tiles to Load
                                <i class="pi pi-info-circle"
                                   pTooltip="Caps how many visible map tiles may be requested and rendered at once. Lower values reduce load; higher values allow more tiles before throttling."
                                   tooltipPosition="top"></i>
                            </label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input class="tiles-input w-full" id="max-tiles-to-load" data-testid="max-tiles-to-load"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="tilesToLoadInput"
                                           (ngModelChange)="onTilesToLoadInputChange($event)"
                                           (keydown.enter)="applyTileLimits()"/>
                                    <p-slider [(ngModel)]="tilesToLoadInput"
                                              (ngModelChange)="onTilesToLoadSliderChange($event)"
                                              class="w-full"
                                              [min]="0"
                                              [max]="DEFAULT_VISIBLE_TILE_LIMIT"></p-slider>
                                </div>
                                <p-button (click)="applyTileLimits()"
                                          data-testid="apply-tile-limit" ariaLabel="Apply tile limit"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!tilesToLoadChanged"></p-button>
                            </div>
                        </div>
                        <p-divider></p-divider>
                        <div class="slider-container">
                            <label for="feature-zoom-clearance-input">
                                3D Feature Zoom Clearance (m)
                                <i class="pi pi-info-circle"
                                   pTooltip="Minimum camera distance from a picked 3D feature while zooming. Increase it to stop farther away; set it to 0 to disable the limit."
                                   tooltipPosition="top"></i>
                            </label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input id="feature-zoom-clearance-input"
                                           data-testid="feature-zoom-clearance-input"
                                           class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="featureZoomClearanceMetersInput"
                                           (ngModelChange)="onFeatureZoomClearanceInputChange($event)"
                                           (keydown.enter)="applyFeatureZoomClearance()"/>
                                    <p-slider [(ngModel)]="featureZoomClearanceMetersInput"
                                              (ngModelChange)="onFeatureZoomClearanceSliderChange($event)"
                                              class="w-full"
                                              [min]="MIN_FEATURE_ZOOM_CLEARANCE_METERS"
                                              [max]="MAX_FEATURE_ZOOM_CLEARANCE_METERS"
                                              [step]="1"></p-slider>
                                </div>
                                <p-button (click)="applyFeatureZoomClearance()"
                                          data-testid="apply-feature-zoom-clearance"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!featureZoomClearanceMetersChanged"></p-button>
                            </div>
                        </div>
                        <p-divider></p-divider>
                        <div class="button-container">
                            <label>Dark Mode</label>
                            <p-selectButton [options]="darkModeOptions"
                                            [(ngModel)]="darkModeSetting"
                                            optionLabel="label"
                                            optionValue="value"
                                            (ngModelChange)="setDarkMode($event)"></p-selectButton>
                        </div>
                        <div class="button-container">
                            <label for="coordinates-enabled-setting">Show coordinates</label>
                            <p-toggleswitch inputId="coordinates-enabled-setting"
                                            data-testid="coordinates-enabled-setting"
                                            [ngModel]="coordinatesPolicy.effectiveEnabled"
                                            (ngModelChange)="coordinatesPolicy.requestEnabled($event)"/>
                        </div>
                        <div class="button-container">
                            <label>Collapse Dock automatically</label>
                            <p-toggleswitch [(ngModel)]="layout.state.isDockAutoCollapsible"></p-toggleswitch>
                        </div>
                    </p-tabpanel>

                    <p-tabpanel value="inspection">
                        <div class="slider-container">
                            <label [for]="limitSimultaneousInspectionsInput">Max Inspections</label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="limitSimultaneousInspectionsInput"
                                           (ngModelChange)="onInspectionsLimitInputChange($event)"
                                           (keydown.enter)="applyInspectionsLimits()"/>
                                    <p-slider [(ngModel)]="limitSimultaneousInspectionsInput"
                                              (ngModelChange)="onInspectionsLimitSliderChange($event)"
                                              class="w-full"
                                              [min]="1"
                                              [max]="MAX_SIMULTANEOUS_INSPECTIONS"></p-slider>
                                </div>
                                <p-button (click)="applyInspectionsLimits()"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!inspectionsLimitChanged"></p-button>
                            </div>
                        </div>
                        <p-divider></p-divider>
                        <div class="slider-container">
                            <label for="drill-pick-radius-input">Drill Pick Radius (px)
                                <i class="pi pi-info-circle"
                                   pTooltip="Pixel radius used by feature drill-picking."
                                   tooltipPosition="top"></i>
                            </label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input id="drill-pick-radius-input"
                                           data-testid="drill-pick-radius-input"
                                           class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="drillPickRadiusInput"
                                           (ngModelChange)="onDrillPickRadiusInputChange($event)"
                                           (keydown.enter)="applyDrillPickRadius()"/>
                                    <p-slider [(ngModel)]="drillPickRadiusInput"
                                              (ngModelChange)="onDrillPickRadiusSliderChange($event)"
                                              class="w-full"
                                              [min]="MIN_DRILL_PICK_RADIUS"
                                              [max]="MAX_DRILL_PICK_RADIUS"></p-slider>
                                </div>
                                <p-button (click)="applyDrillPickRadius()"
                                          data-testid="apply-drill-pick-radius"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!drillPickRadiusChanged"></p-button>
                            </div>
                        </div>
                        <p-divider></p-divider>
                        <div class="button-container">
                            <label>Expand inspection trees by default</label>
                            <p-toggleswitch [(ngModel)]="inspectionState.inspectionTreeExpandByDefault"></p-toggleswitch>
                        </div>
                        <div class="button-container value-presentation-container">
                            <label for="inspection-value-presentation">Inspection value bubbles</label>
                            <p-multiSelect inputId="inspection-value-presentation"
                                           class="value-presentation-select"
                                           [options]="inspectionValuePresentationOptions"
                                           [ngModel]="inspectionValuePresentationSelection"
                                           optionLabel="label"
                                           optionValue="value"
                                           [filter]="false"
                                           [showToggleAll]="false"
                                           [maxSelectedLabels]="1"
                                           selectedItemsLabel="{0} options"
                                           placeholder="Plain"
                                           appendTo="body"
                                           (ngModelChange)="onInspectionValuePresentationChange($event)">
                            </p-multiSelect>
                        </div>
                        <div class="button-container value-presentation-container">
                            <label for="source-data-default-columns">Source data columns</label>
                            <p-multiSelect inputId="source-data-default-columns"
                                           class="value-presentation-select"
                                           [options]="sourceDataColumnOptions"
                                           [ngModel]="sourceDataColumnSelection"
                                           optionLabel="label"
                                           optionValue="value"
                                           [filter]="false"
                                           [showToggleAll]="false"
                                           [maxSelectedLabels]="1"
                                           selectedItemsLabel="{0} columns"
                                           placeholder="Key and value only"
                                           appendTo="body"
                                           (ngModelChange)="onSourceDataColumnSelectionChange($event)">
                            </p-multiSelect>
                        </div>
                        <p-divider></p-divider>
                        <div class="slider-container" data-testid="location-matches-setting">
                            <label for="location-search-result-limit">Location Matches</label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input id="location-search-result-limit" class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [disabled]="!locationSearch.locationSearchEnabled"
                                           [(ngModel)]="locationSearchResultLimitInput"
                                           (ngModelChange)="onLocationSearchResultLimitInputChange($event)"
                                           (keydown.enter)="applyLocationSearchResultLimit()"/>
                                    <p-slider [(ngModel)]="locationSearchResultLimitInput"
                                              [disabled]="!locationSearch.locationSearchEnabled"
                                              [attr.aria-disabled]="!locationSearch.locationSearchEnabled"
                                              ariaLabel="Location Matches"
                                              (ngModelChange)="onLocationSearchResultLimitSliderChange($event)"
                                              class="w-full"
                                              [min]="1"
                                              [max]="MAX_LOCATION_SEARCH_RESULT_LIMIT"></p-slider>
                                </div>
                                <p-button (click)="applyLocationSearchResultLimit()"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!locationSearch.locationSearchEnabled || !locationSearchResultLimitChanged"></p-button>
                            </div>
                        </div>
                        <section data-testid="location-search-preferences">
                            <div class="button-container" data-testid="location-search-setting">
                                <div>
                                    <label for="location-search-enabled">Enable location search</label>
                                    <div class="location-preference-links">
                                        <a href="#location-disclaimer" (click)="$event.preventDefault(); locationPolicy.showDisclaimer()">Disclaimer</a>
                                        · <location-attribution />
                                    </div>
                                </div>
                                <p-toggleswitch inputId="location-search-enabled"
                                               [ngModel]="locationSearch.locationSearchEnabled"
                                               (ngModelChange)="locationPolicy.setSearchEnabled($event)" />
                            </div>
                            <div class="button-container" data-testid="location-boundaries-setting">
                                <div>
                                    <label for="location-boundaries-enabled">Use location boundaries</label>
                                    <div class="location-preference-links">
                                        <a href="#location-disclaimer" (click)="$event.preventDefault(); locationPolicy.showDisclaimer()">Disclaimer</a>
                                        · <location-attribution />
                                    </div>
                                </div>
                                <!-- Consent can reject a toggle; keep the form control at the accepted state. -->
                                <p-toggleswitch inputId="location-boundaries-enabled" #locationBoundaryModel="ngModel"
                                               [ngModel]="locationPolicy.boundariesAccepted"
                                               [disabled]="!locationSearch.locationSearchEnabled"
                                               (onChange)="onLocationBoundariesChange($event, locationBoundaryModel)" />
                            </div>
                        </section>
                    </p-tabpanel>

                    <p-tabpanel value="hover-labels">
                        <div class="hover-label-preferences" data-testid="hover-label-preferences">
                            <div class="button-container">
                                <label for="hover-labels-enabled">Show hover labels</label>
                                <p-toggleswitch inputId="hover-labels-enabled"
                                                data-testid="hover-labels-enabled"
                                                [(ngModel)]="inspectionState.hoverLabelsEnabled">
                                </p-toggleswitch>
                            </div>
                            <div class="button-container">
                                <label for="hover-point-values">Show point values</label>
                                <p-toggleswitch inputId="hover-point-values"
                                                data-testid="hover-point-values"
                                                [(ngModel)]="inspectionState.hoverPointValues">
                                </p-toggleswitch>
                            </div>
                            <p-divider></p-divider>
                            <section class="hover-label-options" aria-labelledby="hover-label-options-title">
                                <h3 id="hover-label-options-title">Feature fields</h3>
                                <div class="hover-label-field-list">
                                    @for (field of hoverLabelFields; track $index) {
                                        <div class="hover-label-field-row">
                                            <button type="button"
                                                    class="search-style-expression-toggle"
                                                    [class.search-style-expression-toggle-active]="field.customExpression"
                                                    [attr.aria-pressed]="field.customExpression"
                                                    title="Custom expression"
                                                    (click)="toggleHoverLabelExpressionMode($index)">
                                                *
                                            </button>
                                            @if (field.customExpression) {
                                                <simfil-expression-input
                                                    class="hover-label-expression"
                                                    [value]="field.expression"
                                                    (valueChange)="setHoverLabelExpression($index, $event)"
                                                    [singleLine]="true"
                                                    [completionOwnerId]="'hover-label-field-' + $index"
                                                    completionScope="feature"
                                                    [completionZIndex]="30050"
                                                    placeholder="SIMFIL expression">
                                                </simfil-expression-input>
                                            } @else {
                                                <p-select class="hover-label-expression"
                                                          [options]="hoverLabelFieldOptions"
                                                          [ngModel]="field.expression"
                                                          (ngModelChange)="setHoverLabelExpression($index, $event)"
                                                          optionLabel="label"
                                                          optionValue="value"
                                                          [filter]="true"
                                                          [virtualScroll]="true"
                                                          [virtualScrollItemSize]="36"
                                                          scrollHeight="20rem"
                                                          appendTo="body"
                                                          placeholder="Select field">
                                                </p-select>
                                            }
                                            <input class="hover-label-display-key"
                                                   type="text"
                                                   pInputText
                                                   aria-label="Display key"
                                                   title="Display key"
                                                   [disabled]="field.expression.trim() === 'id'"
                                                   [placeholder]="field.expression.trim() === 'id' ? 'No key' : defaultHoverLabelFieldKey(field.expression)"
                                                   [ngModel]="field.displayKey ?? ''"
                                                   (ngModelChange)="setHoverLabelDisplayKey($index, $event)"/>
                                            <p-button icon="pi pi-times"
                                                      size="small"
                                                      severity="danger"
                                                      [outlined]="true"
                                                      pTooltip="Remove field"
                                                      tooltipPosition="bottom"
                                                      (click)="removeHoverLabelField($index)">
                                            </p-button>
                                        </div>
                                    }
                                </div>
                                <p-button icon="pi pi-plus"
                                          label="Add field"
                                          size="small"
                                          severity="secondary"
                                          [outlined]="true"
                                          (click)="addHoverLabelField()">
                                </p-button>
                                <div class="hover-label-notice">
                                    Values are projected without geometry while their map layers are visible. Hovering never starts a request.
                                </div>
                            </section>
                        </div>
                    </p-tabpanel>

                    <p-tabpanel value="rendering">
                        <section data-testid="point-cloud-preferences" aria-label="Point clouds">
                            <div class="button-container">
                                <label id="point-cloud-downsampling-label">Point-cloud downsampling
                                    <i class="pi pi-info-circle" tooltipPosition="top"
                                       pTooltip="Sample large clouds evenly. Turn this off to display every point."></i>
                                </label>
                                <p-selectbutton [options]="toggleOptions" optionLabel="label" optionValue="value"
                                                ariaLabelledBy="point-cloud-downsampling-label"
                                                data-testid="point-cloud-downsampling" [allowEmpty]="false"
                                                [ngModel]="viewSettings.pointCloudDownsamplingEnabledState.getValue()"
                                                (ngModelChange)="setPointCloudDownsampling($event)"/>
                            </div>
                            <div class="slider-container">
                                <label for="point-cloud-max-points">Maximum points per cloud object
                                    <i class="pi pi-info-circle" tooltipPosition="top"
                                       pTooltip="Smaller clouds keep every point. Apply a new limit to reload larger clouds."></i>
                                </label>
                                <div class="slider-controls">
                                    <div>
                                        <input id="point-cloud-max-points" data-testid="point-cloud-max-points"
                                               type="number" pInputText class="tiles-input w-full"
                                               [(ngModel)]="pointCloudMaxPointsInput"
                                               [min]="MIN_POINT_CLOUD_MAX_POINTS" [max]="MAX_POINT_CLOUD_MAX_POINTS"
                                               [disabled]="!viewSettings.pointCloudDownsamplingEnabledState.getValue()"
                                               (keydown.enter)="applyPointCloudLimit()"/>
                                        <p-slider [(ngModel)]="pointCloudMaxPointsInput" class="w-full"
                                                  data-testid="point-cloud-max-points-slider"
                                                  ariaLabel="Maximum points per cloud object"
                                                  [min]="MIN_POINT_CLOUD_MAX_POINTS" [max]="MAX_POINT_CLOUD_MAX_POINTS"
                                                  [step]="100000" [disabled]="!viewSettings.pointCloudDownsamplingEnabledState.getValue()"/>
                                    </div>
                                    <p-button icon="pi pi-check" ariaLabel="Apply point limit" data-testid="point-cloud-apply"
                                              [disabled]="!canApplyPointCloudLimit" (click)="applyPointCloudLimit()"/>
                                </div>
                            </div>
                        </section>
                        <p-divider></p-divider>
                        <div class="button-container">
                            <label>Tile pull compression
                                <i class="pi pi-info-circle"
                                   pTooltip="Use only when the bandwith is low"
                                   tooltipPosition="top"></i>
                            </label>
                            <p-selectButton [options]="toggleOptions"
                                            [(ngModel)]="tilePullCompressionEnabledSetting"
                                            optionLabel="label"
                                            optionValue="value"
                                            (ngModelChange)="setTilePullCompressionEnabled($event)"></p-selectButton>
                        </div>
                        <div class="button-container">
                            <label>WebGL antialiasing
                                <i class="pi pi-info-circle"
                                   pTooltip="Recreates the map renderer. Keep disabled if WebGL context creation fails."
                                   tooltipPosition="top"></i>
                            </label>
                            <p-selectButton [options]="toggleOptions"
                                            [(ngModel)]="deckAntialiasingEnabledSetting"
                                            optionLabel="label"
                                            optionValue="value"
                                            (ngModelChange)="setDeckAntialiasingEnabled($event)"></p-selectButton>
                        </div>
                        <div class="button-container">
                            <label id="semantic-compositing-label">Semantic layer compositing
                                <i class="pi pi-info-circle"
                                   pTooltip="Diagnostic switch. Recreates the map renderer. Disabling hides semantic decorations (such as cinematic lane markings) and their picking. Other rendering effects remain enabled."
                                   tooltipPosition="top"></i>
                            </label>
                            <p-selectButton [options]="toggleOptions"
                                            [(ngModel)]="semanticCompositingEnabledSetting"
                                            optionLabel="label"
                                            optionValue="value"
                                            [allowEmpty]="false"
                                            ariaLabelledBy="semantic-compositing-label"
                                            data-testid="semantic-compositing-setting"
                                            (ngModelChange)="setSemanticCompositingEnabled($event)"></p-selectButton>
                        </div>
                        <div class="button-container">
                            <label>Contact shading
                                <i class="pi pi-info-circle"
                                   pTooltip="Darkens nearby lower surfaces using final scene depth. Disable on slower GPUs."
                                   tooltipPosition="top"></i>
                            </label>
                            <p-selectButton [options]="toggleOptions"
                                            [(ngModel)]="contactShadingEnabledSetting"
                                            optionLabel="label"
                                            optionValue="value"
                                            (ngModelChange)="setContactShadingEnabled($event)"></p-selectButton>
                        </div>
                        <div class="slider-container">
                            <label for="lod3-tile-threshold-input">LOD 3 Tile Threshold
                                <i class="pi pi-info-circle"
                                   pTooltip="Visible-tile boundary between style LOD 2 and LOD 3. Higher values preserve more detailed LODs over larger viewports but can cost more."
                                   tooltipPosition="top"></i>
                            </label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input id="lod3-tile-threshold-input"
                                           class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="lod3TileThresholdInput"
                                           (ngModelChange)="onLod3TileThresholdInputChange($event)"
                                           (keydown.enter)="applyLod3TileThreshold()"/>
                                    <p-slider [(ngModel)]="lod3TileThresholdInput"
                                              (ngModelChange)="onLod3TileThresholdSliderChange($event)"
                                              class="w-full"
                                              [min]="MIN_LOD3_TILE_THRESHOLD"
                                              [max]="MAX_LOD3_TILE_THRESHOLD"></p-slider>
                                </div>
                                <p-button (click)="applyLod3TileThreshold()"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!lod3TileThresholdChanged"></p-button>
                            </div>
                        </div>
                        <p-divider></p-divider>
                        <div class="slider-container">
                            <label for="render-worker-count-input">Render Workers
                                <i class="pi pi-info-circle"
                                   pTooltip="Number of parallel TileSubsetLayer WASM workers. Zero selects half of the available logical CPUs automatically."
                                   tooltipPosition="top"></i>
                            </label>
                            <div class="slider-controls">
                                <div style="display: inline-block">
                                    <input id="render-worker-count-input"
                                           class="tiles-input w-full"
                                           type="text"
                                           pInputText
                                           [(ngModel)]="renderWorkerCountInput"
                                           (ngModelChange)="onRenderWorkerCountInputChange($event)"
                                           (keydown.enter)="applyRenderWorkerCount()"/>
                                    <p-slider [(ngModel)]="renderWorkerCountInput"
                                              (ngModelChange)="onRenderWorkerCountSliderChange($event)"
                                              class="w-full"
                                              [min]="AUTO_TILE_SUBSET_RENDER_WORKER_COUNT"
                                              [max]="MAX_TILE_SUBSET_RENDER_WORKER_COUNT"></p-slider>
                                    <small>{{ renderWorkerCountDescription }}</small>
                                </div>
                                <p-button (click)="applyRenderWorkerCount()"
                                          label=""
                                          icon="pi pi-check"
                                          [disabled]="!renderWorkerCountChanged"></p-button>
                            </div>
                        </div>
                    </p-tabpanel>

                    <p-tabpanel value="connection">
                        <p>Configure this browser's reconnection to mapget. Datasource startup retries are configured on the server; tile freshness uses tile TTLs.</p>
                        <div class="button-container">
                            <label for="connection-retry-enabled">Automatic retry</label>
                            <p-toggleswitch inputId="connection-retry-enabled" [(ngModel)]="connectionRetryEnabled" />
                        </div>
                        <div class="button-container">
                            <label for="connection-retry-initial">Initial delay (seconds)</label>
                            <input id="connection-retry-initial" pInputText type="number" min="0.001" step="0.1"
                                   [(ngModel)]="connectionInitialSeconds" />
                        </div>
                        <div class="button-container">
                            <label for="connection-retry-multiplier">Backoff multiplier</label>
                            <input id="connection-retry-multiplier" pInputText type="number" min="1" step="0.1"
                                   [(ngModel)]="connectionBackoffMultiplier" />
                        </div>
                        <div class="button-container">
                            <label for="connection-retry-maximum">Maximum delay / cooldown (seconds)</label>
                            <input id="connection-retry-maximum" pInputText type="number" min="0.001" step="0.1"
                                   [(ngModel)]="connectionMaximumSeconds" />
                        </div>
                        <p>Reconnection continues at the maximum delay during a prolonged outage.</p>
                        @if (connectionValidationMessage) {
                            <p role="alert">{{ connectionValidationMessage }}</p>
                        }
                        <p-button label="Apply" icon="pi pi-check" (click)="applyConnectionPreferences()"
                                  data-testid="connection-preferences-apply" />
                    </p-tabpanel>

                    <p-tabpanel value="storage">
                        <div class="button-container">
                            <label>Storage for Viewer properties and search history</label>
                            <p-button (click)="clearURLProperties()" label="Clear" icon="pi pi-trash"></p-button>
                        </div>
                        <div class="button-container">
                            <label>Storage for imported styles</label>
                            <p-button (click)="clearImportedStyles()" label="Clear" icon="pi pi-trash"></p-button>
                        </div>
                        <div class="button-container">
                            <label>Storage for modified built-in styles</label>
                            <p-button (click)="clearModifiedStyles()" label="Clear" icon="pi pi-trash"></p-button>
                        </div>
                        <p-divider></p-divider>
                        <div class="button-container">
                            <label>Advanced Preferences</label>
                            <p-button (click)="openAdvancedPreferences()"
                                      label="Advanced"
                                      icon="pi pi-sliders-h"></p-button>
                        </div>
                    </p-tabpanel>
                </p-tabpanels>
            </p-tabs>
            <div class="preferences-actions">
                <p-button (click)="pref.close($event)" label="Close" icon="pi pi-times"></p-button>
            </div>
        </app-dialog>
    `,
    standalone: false
})
/**
 * Hosts persisted viewer preferences and maps dialog controls to runtime state transitions.
 */
export class PreferencesComponent implements OnInit, OnDestroy {
    readonly dialogLayoutId = PREFERENCES_DIALOG_LAYOUT_ID;

    @ViewChild('pref') preferencesDialog?: AppDialogComponent;

    activeTab: string | number = "general";
    tilesToLoadInput: number | string = 0;
    limitSimultaneousInspectionsInput: number | string = 0;
    drillPickRadiusInput: number | string = DEFAULT_DRILL_PICK_RADIUS;
    locationSearchResultLimitInput: number | string = DEFAULT_LOCATION_SEARCH_RESULT_LIMIT;
    tilePullCompressionEnabledSetting: boolean = false;
    connectionRetryEnabled = true;
    pointCloudMaxPointsInput: number | null = DEFAULT_POINT_CLOUD_MAX_POINTS;
    readonly MIN_POINT_CLOUD_MAX_POINTS = MIN_POINT_CLOUD_MAX_POINTS;
    readonly MAX_POINT_CLOUD_MAX_POINTS = MAX_POINT_CLOUD_MAX_POINTS;
    connectionInitialSeconds = 5;
    connectionBackoffMultiplier = 2;
    connectionMaximumSeconds = 60;
    connectionValidationMessage = "";
    deckAntialiasingEnabledSetting: boolean = true;
    semanticCompositingEnabledSetting: boolean = true;
    contactShadingEnabledSetting: boolean = true;
    lod3TileThresholdInput: number | string = DEFAULT_LOD3_TILE_THRESHOLD;
    renderWorkerCountInput: number | string =
        AUTO_TILE_SUBSET_RENDER_WORKER_COUNT;
    mapZoomStepInput: number | string = DEFAULT_MAP_ZOOM_STEP;
    featureZoomClearanceMetersInput: number | string =
        DEFAULT_FEATURE_ZOOM_CLEARANCE_METERS;
    tilesToLoadChanged: boolean = false;
    inspectionsLimitChanged: boolean = false;
    drillPickRadiusChanged: boolean = false;
    locationSearchResultLimitChanged: boolean = false;
    lod3TileThresholdChanged: boolean = false;
    renderWorkerCountChanged: boolean = false;
    mapZoomStepChanged: boolean = false;
    featureZoomClearanceMetersChanged: boolean = false;
    toggleOptions = [
        { label: 'Off', value: false },
        { label: 'On', value: true }
    ];
    darkModeSetting: 'off' | 'on' | 'auto' = 'auto';
    darkModeOptions = [
        { label: 'Off', value: 'off' },
        { label: 'On', value: 'on' },
        { label: 'Auto', value: 'auto' }
    ];
    readonly inspectionValuePresentationOptions = [
        { label: "Vary Value Colors", value: "colors" },
        { label: "Vary Value Outlines", value: "outlines" },
        { label: "Vary Background Striping", value: "striping" }
    ];
    readonly sourceDataColumnOptions = [
        { label: "Address", value: "displayAddress" },
        { label: "Type", value: "schemaType" }
    ];
    inspectionValuePresentationSelection: string[] = [];
    sourceDataColumnSelection: string[] = [];
    hoverLabelFields: HoverLabelFieldConfig[] = [];
    private hoverFieldRequestSerial = 0;
    private hoverFieldScopeSignature = "";
    hoverLabelFieldOptions: Array<{ label: string; value: string }> = [{
        label: "Feature ID",
        value: "id"
    }];
    private mediaQueryList?: MediaQueryList;
    private readonly DARK_MODE_CLASS = 'erdblick-dark';
    private readonly DARK_MODE_KEY = 'ui.darkMode';
    private readonly PREFERS_DARK_QUERY = '(prefers-color-scheme: dark)';
    private handleSystemSchemeChange = (e: MediaQueryListEvent) => {
        if (this.darkModeSetting === 'auto') {
            this.updateDarkClass(e.matches);
        }
    };
    private subscriptions: Subscription[] = [];

    /** Subscribes dialog fields to persisted preference state and runtime services. */
    constructor(private readonly editorWorkspace: EditorWorkspaceService, private messageService: InfoMessageService,
        public mapService: MapViewService,
        public styleService: MapStyleService,
        public stateService: AppStateService,
        public coordinatesPolicy: CoordinatesPolicyService,
        public locationPolicy: LocationPolicyService,
        private searchSchema: FeatureSearchSchemaService,
        private dialogStack: DialogStackService,
        public readonly layout: LayoutService,
        public readonly drawing: DrawingState,
        public readonly inspectionState: InspectionState,
        public readonly mapData: MapDataService,
        public readonly locationSearch: GeolocationState,
        public readonly viewSettings: MapViewState,
        private readonly cdr: ChangeDetectorRef) {
        this.subscriptions.push(this.mapData.maps$.subscribe(() => {
            if (this.dialogVisible) this.refreshHoverLabelFieldOptions();
        }));
        this.subscriptions.push(this.mapData.state.connectionRetryEnabledState.subscribe(value => this.connectionRetryEnabled = value));
        this.subscriptions.push(this.viewSettings.pointCloudMaxPointsState.subscribe(maxPoints => {
            this.pointCloudMaxPointsInput = maxPoints;
        }));
        this.subscriptions.push(this.mapData.state.connectionRetryInitialDelayMsState.subscribe(value => this.connectionInitialSeconds = value / 1000));
        this.subscriptions.push(this.mapData.state.connectionRetryBackoffMultiplierState.subscribe(value => this.connectionBackoffMultiplier = value));
        this.subscriptions.push(this.mapData.state.connectionRetryMaxDelayMsState.subscribe(value => this.connectionMaximumSeconds = value / 1000));
        this.subscriptions.push(this.mapService.state.tilesLoadLimitState.subscribe(limit => {
            this.tilesToLoadInput = limit;
        }));
        this.subscriptions.push(this.inspectionState.inspectionsLimitState.subscribe(limit => {
            this.limitSimultaneousInspectionsInput = limit;
        }));
        this.subscriptions.push(this.inspectionState.drillPickRadiusState.subscribe(radius => {
            this.drillPickRadiusInput = radius;
        }));
        this.subscriptions.push(this.locationSearch.locationSearchResultLimitState.subscribe(limit => {
            this.locationSearchResultLimitInput = limit;
        }));
        this.subscriptions.push(this.mapData.state.tilePullCompressionEnabledState.subscribe(enabled => {
            this.tilePullCompressionEnabledSetting = enabled;
        }));
        this.subscriptions.push(this.mapService.state.deckAntialiasingEnabledState.subscribe(enabled => {
            this.deckAntialiasingEnabledSetting = enabled;
        }));
        this.subscriptions.push(this.mapService.state.semanticCompositingEnabledState.subscribe(enabled => {
            this.semanticCompositingEnabledSetting = enabled;
        }));
        this.subscriptions.push(this.mapService.state.contactShadingEnabledState.subscribe(enabled => {
            this.contactShadingEnabledSetting = enabled;
        }));
        this.subscriptions.push(this.mapService.state.lod3TileThresholdState.subscribe(threshold => {
            this.lod3TileThresholdInput = threshold;
            this.updateLod3TileThresholdChangeState();
        }));
        this.subscriptions.push(
            this.mapService.state.tileSubsetRenderWorkerCountState.subscribe(
                workerCount => {
                    this.renderWorkerCountInput = workerCount;
                    this.updateRenderWorkerCountChangeState();
                }
            )
        );
        this.subscriptions.push(this.viewSettings.mapZoomStepState.subscribe(step => {
            this.mapZoomStepInput = step;
        }));
        this.subscriptions.push(
            this.viewSettings.featureZoomClearanceMetersState.subscribe(clearance => {
                this.featureZoomClearanceMetersInput = clearance;
            })
        );
        this.subscriptions.push(this.inspectionState.inspectionValueVaryColorsState.subscribe(() => {
            this.syncInspectionValuePresentationSelection();
        }));
        this.subscriptions.push(this.inspectionState.inspectionValueVaryOutlinesState.subscribe(() => {
            this.syncInspectionValuePresentationSelection();
        }));
        this.subscriptions.push(this.inspectionState.inspectionValueVaryStripingState.subscribe(() => {
            this.syncInspectionValuePresentationSelection();
        }));
        this.subscriptions.push(this.inspectionState.sourceDataInspectionDefaultColumnsState.subscribe(columns => {
            this.sourceDataColumnSelection = [...columns];
        }));
        this.subscriptions.push(this.inspectionState.hoverLabelFieldsState.subscribe(fields => {
            this.hoverLabelFields = fields.map(field => ({ ...field }));
        }));
        this.syncInspectionValuePresentationSelection();
    }

    get dialogVisible(): boolean {
        return this.layout.isDialogOpen(this.dialogLayoutId);
    }

    /** Applies one complete, validated connection policy without restarting healthy requests. */
    applyConnectionPreferences(): void {
        const result = connectionRetryPolicySchema.safeParse({
            enabled: this.connectionRetryEnabled,
            initialDelayMs: this.connectionInitialSeconds * 1000,
            backoffMultiplier: this.connectionBackoffMultiplier,
            maxDelayMs: this.connectionMaximumSeconds * 1000
        });
        this.connectionValidationMessage = result.success ? "" : result.error.issues.map(issue => issue.message).join(" ");
        if (result.success) this.mapData.setConnectionRetryPolicy(result.data);
    }

    set dialogVisible(visible: boolean) {
        this.layout.setDialogOpen(this.dialogLayoutId, visible);
    }

    /** Opens the requested preferences even when another tab was last used. */
    openTab(tab: "general" | "rendering"): void {
        this.activeTab = tab;
        this.dialogVisible = true;
        this.dialogStack.bringToFront(this.preferencesDialog);
    }

    get renderWorkerCountDescription(): string {
        const configured = clampTileSubsetRenderWorkerCount(
            this.renderWorkerCountInput
        );
        return configured === AUTO_TILE_SUBSET_RENDER_WORKER_COUNT
            ? `Auto (${getTileSubsetLayerRenderAutoWorkerCount()})`
            : `${configured} active worker${configured === 1 ? "" : "s"}`;
    }

    /** Keeps the multiselect value stable between change-detection passes. */
    private syncInspectionValuePresentationSelection(): void {
        const selection: string[] = [];
        if (this.inspectionState.inspectionValueVaryColors) {
            selection.push("colors");
        }
        if (this.inspectionState.inspectionValueVaryOutlines) {
            selection.push("outlines");
        }
        if (this.inspectionState.inspectionValueVaryStriping) {
            selection.push("striping");
        }
        if (selection.join("|") !== this.inspectionValuePresentationSelection.join("|")) {
            this.inspectionValuePresentationSelection = selection;
        }
    }

    /** Applies the compact inspection-value bubble presentation selection. */
    onInspectionValuePresentationChange(values: string[] | null | undefined): void {
        const nextValues = values ?? [];
        if (nextValues.join("|") === this.inspectionValuePresentationSelection.join("|")) {
            return;
        }
        this.inspectionValuePresentationSelection = [...nextValues];
        const selection = new Set(values ?? []);
        this.inspectionState.inspectionValueVaryColors = selection.has("colors");
        this.inspectionState.inspectionValueVaryOutlines = selection.has("outlines");
        this.inspectionState.inspectionValueVaryStriping = selection.has("striping");
    }

    /** Applies which optional SourceData columns new inspection panels show initially. */
    onSourceDataColumnSelectionChange(values: string[] | null | undefined): void {
        this.sourceDataColumnSelection = [...(values ?? [])];
        this.inspectionState.sourceDataInspectionDefaultColumns = this.sourceDataColumnSelection;
    }

    /** Restores the persisted dark-mode preference during component startup. */
    ngOnInit() {
        const saved = (localStorage.getItem(this.DARK_MODE_KEY) as 'off' | 'on' | 'auto' | null);
        this.darkModeSetting = saved ?? 'auto';
        this.applyDarkModeSetting(this.darkModeSetting);
    }

    /** Reverts the optimistic form and native checkbox values until consent is granted. */
    onLocationBoundariesChange(event: ToggleSwitchChangeEvent, model: NgModel): void {
        this.locationPolicy.requestBoundaries(event.checked);
        if (event.checked) event.originalEvent.preventDefault();
        model.reset(this.locationPolicy.boundariesAccepted);
    }

    /** Releases dialog-owned subscriptions and media-query listeners. */
    ngOnDestroy() {
        this.hoverFieldRequestSerial++;
        this.subscriptions.forEach(sub => sub.unsubscribe());
        this.cleanupMediaQueryListener();
    }

    /** Refreshes dialog fields from current state whenever the preferences dialog opens. */
    onDialogShow() {
        this.pointCloudMaxPointsInput = this.viewSettings.pointCloudMaxPointsState.getValue();
        this.tilesToLoadInput = this.mapService.state.tilesLoadLimit;
        this.limitSimultaneousInspectionsInput = this.inspectionState.inspectionsLimit;
        this.drillPickRadiusInput = this.inspectionState.drillPickRadius;
        this.locationSearchResultLimitInput = this.locationSearch.locationSearchResultLimit;
        this.mapZoomStepInput = this.viewSettings.mapZoomStep;
        this.featureZoomClearanceMetersInput =
            this.viewSettings.featureZoomClearanceMeters;
        this.lod3TileThresholdInput = this.mapService.state.lod3TileThreshold;
        this.renderWorkerCountInput =
            this.mapService.state.tileSubsetRenderWorkerCount;
        this.tilesToLoadChanged = false;
        this.inspectionsLimitChanged = false;
        this.drillPickRadiusChanged = false;
        this.locationSearchResultLimitChanged = false;
        this.lod3TileThresholdChanged = false;
        this.renderWorkerCountChanged = false;
        this.mapZoomStepChanged = false;
        this.featureZoomClearanceMetersChanged = false;
        // A reopened dialog may retry a transient worker failure in the same catalogue.
        this.hoverFieldScopeSignature = "";
        this.refreshHoverLabelFieldOptions();
        this.dialogStack.bringToFront(this.preferencesDialog);
    }

    /** Adds one schema-backed hover field without duplicating an existing picker value. */
    addHoverLabelField(): void {
        const selected = new Set(this.hoverLabelFields.map(field => field.expression));
        const expression = this.hoverLabelFieldOptions.find(option =>
            !selected.has(option.value))?.value ?? "";
        this.inspectionState.hoverLabelFields = [
            ...this.hoverLabelFields,
            { expression, customExpression: false }
        ];
    }

    /** Removes one ordered field from the map-hover overlay. */
    removeHoverLabelField(index: number): void {
        this.inspectionState.hoverLabelFields = this.hoverLabelFields.filter(
            (_field, fieldIndex) => fieldIndex !== index);
    }

    /** Switches one field between the schema picker and free-form SIMFIL editor. */
    toggleHoverLabelExpressionMode(index: number): void {
        this.inspectionState.hoverLabelFields = this.hoverLabelFields.map(
            (field, fieldIndex) => fieldIndex === index
                ? { ...field, customExpression: !field.customExpression }
                : field);
    }

    /** Updates one hover-field expression while preserving row order and editor mode. */
    setHoverLabelExpression(index: number, expression: string): void {
        this.inspectionState.hoverLabelFields = this.hoverLabelFields.map(
            (field, fieldIndex) => fieldIndex === index
                ? { ...field, expression: expression ?? "" }
                : field);
    }

    /** Updates or clears the optional short key displayed beside one hover value. */
    setHoverLabelDisplayKey(index: number, displayKey: string): void {
        this.inspectionState.hoverLabelFields = this.hoverLabelFields.map(
            (field, fieldIndex) => fieldIndex === index
                ? { ...field, displayKey: displayKey || undefined }
                : field);
    }

    protected readonly defaultHoverLabelFieldKey = defaultHoverLabelFieldKey;

    /** Loads unique scalar feature fields from the shared schema worker. */
    private refreshHoverLabelFieldOptions(): void {
        const scope = this.searchSchema.readyFeatureLayers();
        const signature = this.searchSchema.searchScopeAnalysisSignature("", "feature", scope);
        if (signature === this.hoverFieldScopeSignature) return;
        this.hoverFieldScopeSignature = signature;
        const serial = ++this.hoverFieldRequestSerial;
        this.applyHoverLabelFieldOptions([]);
        if (!scope.length) {
            this.cdr.markForCheck();
            return;
        }
        this.searchSchema.requestSearchStyleFields("true", "feature", scope)
            .then(options => {
                if (serial !== this.hoverFieldRequestSerial) return;
                this.applyHoverLabelFieldOptions(searchStyleFieldCandidates(options));
                this.cdr.markForCheck();
            }).catch(error => {
                if (serial !== this.hoverFieldRequestSerial) return;
                console.warn("Could not load hover label fields.", error);
                this.cdr.markForCheck();
            });
    }

    /** Merges per-layer schema candidates into the concise hover-field picker. */
    private applyHoverLabelFieldOptions(
        candidates: FeatureSearchStyleFieldCandidate[]
    ): void {
        const scalarKinds = new Set([
            "number",
            "integer",
            "string",
            "boolean",
            "enum"
        ]);
        const paths = new Set(candidates
            .filter(candidate => scalarKinds.has(candidate.valueKind))
            .map(candidate => candidate.path));
        this.hoverLabelFields.forEach(field => {
            if (!field.customExpression && field.expression) {
                paths.add(field.expression);
            }
        });
        paths.delete("id");
        this.hoverLabelFieldOptions = [
            { label: "Feature ID", value: "id" },
            ...[...paths].sort().map(path => ({ label: path, value: path }))
        ];
    }

    /** Commits the pending tile-load limit after validating the numeric input. */
    applyTileLimits() {
        if (!this.tilesToLoadChanged) {
            return;
        }
        const limit = Number(this.tilesToLoadInput);
        if (!Number.isFinite(limit) || limit < 0) {
            this.messageService.showError("Please enter valid tile limits!");
            return;
        }
        this.tilesToLoadInput = limit;
        this.mapService.state.tilesLoadLimit = limit;
        this.tilesToLoadChanged = false;
        this.mapService.requestViewRecalculation(ViewRecalculationReason.TileLimit);
        this.messageService.showSuccess("Successfully updated tile limits!");
    }

    /** Clears persisted viewer state such as URL-backed properties and search history. */
    clearURLProperties() {
        this.stateService.resetStorage();
    }

    /** Removes all imported custom styles from memory and local storage. */
    clearImportedStyles() {
        const importedStyleIds = [...this.styleService.styles.entries()]
            .filter(([_, style]) => style.imported)
            .map(([styleId]) => styleId);
        for (const styleId of importedStyleIds) {
            this.styleService.deleteStyle(styleId, true);
        }
        this.styleService.clearStorageForImportedStyles();
    }

    /**
     * Restore built-in styles by reloading modified entries and clearing their
     * stored overrides. Starts reloads without awaiting completion.
     */
    clearModifiedStyles() {
        for (let [styleId, style] of this.styleService.styles) {
            if (!style.imported && style.modified) {
                this.styleService.reloadStyle(styleId);
            }
        }
        this.styleService.clearStorageForBuiltinStyles();
    }

    /** Opens the separate advanced preferences dialog. */
    openAdvancedPreferences() {
        if (environment.visualizationOnly) {
            return;
        }
        this.editorWorkspace.open('preferences');
    }

    /** Toggles HTTP compression for `/interactive/payload` pull responses. */
    setTilePullCompressionEnabled(enabled: boolean) {
        this.tilePullCompressionEnabledSetting = enabled;
        this.mapData.state.tilePullCompressionEnabled = enabled;
    }

    /** Enables or disables WebGL antialiasing; map views recreate their renderer when this changes. */
    setDeckAntialiasingEnabled(enabled: boolean) {
        this.deckAntialiasingEnabledSetting = enabled;
        this.mapService.state.deckAntialiasingEnabled = enabled;
    }

    /** Recreates map renderers with or without the semantic compositor for diagnosis. */
    setSemanticCompositingEnabled(enabled: boolean) {
        this.semanticCompositingEnabledSetting = enabled;
        this.mapService.state.semanticCompositingEnabled = enabled;
    }

    /** Enables or disables the final-depth screen-space contact shading pass. */
    setContactShadingEnabled(enabled: boolean) {
        this.contactShadingEnabledSetting = enabled;
        this.mapService.state.contactShadingEnabled = enabled;
    }

    /** Applies the pending LOD 3 tile threshold after validating the input. */
    applyLod3TileThreshold() {
        if (!this.lod3TileThresholdChanged) {
            return;
        }
        const threshold = Number(this.lod3TileThresholdInput);
        if (!Number.isFinite(threshold)
            || threshold < MIN_LOD3_TILE_THRESHOLD || threshold > MAX_LOD3_TILE_THRESHOLD) {
            this.messageService.showError(
                `Please enter a tile threshold between ${MIN_LOD3_TILE_THRESHOLD} and ${MAX_LOD3_TILE_THRESHOLD}.`);
            return;
        }
        const normalized = clampLod3TileThreshold(threshold);
        this.lod3TileThresholdInput = normalized;
        this.mapService.state.lod3TileThreshold = normalized;
        this.lod3TileThresholdChanged = false;
    }

    setPointCloudDownsampling(enabled: boolean): void {
        this.mapService.setPointCloudPolicy({...this.viewSettings.pointCloudPolicy, enabled});
    }

    get canApplyPointCloudLimit(): boolean {
        return this.viewSettings.pointCloudDownsamplingEnabledState.getValue() &&
            this.pointCloudMaxPointsInput !== this.viewSettings.pointCloudMaxPointsState.getValue() &&
            pointCloudMaxPointsSchema.safeParse(this.pointCloudMaxPointsInput).success;
    }

    /** Commit the limit separately so typing digits does not repeatedly reload visible clouds. */
    applyPointCloudLimit(): void {
        const limit = pointCloudMaxPointsSchema.safeParse(this.pointCloudMaxPointsInput);
        if (!limit.success) {
            this.messageService.showError(`Please enter a whole number between ${MIN_POINT_CLOUD_MAX_POINTS} and ${MAX_POINT_CLOUD_MAX_POINTS}.`);
            return;
        }
        if (this.canApplyPointCloudLimit) {
            this.mapService.setPointCloudPolicy({...this.viewSettings.pointCloudPolicy, maxPoints: limit.data});
        }
    }

    /** Applies zero-for-auto or one explicit subset-render worker count. */
    applyRenderWorkerCount() {
        if (!this.renderWorkerCountChanged) {
            return;
        }
        const workerCount = Number(this.renderWorkerCountInput);
        if (!Number.isInteger(workerCount) ||
            workerCount < AUTO_TILE_SUBSET_RENDER_WORKER_COUNT ||
            workerCount > MAX_TILE_SUBSET_RENDER_WORKER_COUNT) {
            this.messageService.showError(
                `Please enter a render worker count between ` +
                `${AUTO_TILE_SUBSET_RENDER_WORKER_COUNT} (Auto) and ` +
                `${MAX_TILE_SUBSET_RENDER_WORKER_COUNT}.`
            );
            return;
        }
        const normalized = clampTileSubsetRenderWorkerCount(workerCount);
        this.renderWorkerCountInput = normalized;
        this.mapService.state.tileSubsetRenderWorkerCount = normalized;
        this.renderWorkerCountChanged = false;
    }

    /** Applies a manually chosen map zoom step for wheel and keyboard deck interactions. */
    applyMapZoomStep() {
        if (!this.mapZoomStepChanged) {
            return;
        }
        const step = Number(this.mapZoomStepInput);
        if (!Number.isFinite(step) || step < MIN_MAP_ZOOM_STEP || step > MAX_MAP_ZOOM_STEP) {
            this.messageService.showError(`Please enter a zoom speed between ${MIN_MAP_ZOOM_STEP} and ${MAX_MAP_ZOOM_STEP}.`);
            return;
        }
        const clampedStep = clampMapZoomStep(step);
        this.mapZoomStepInput = clampedStep;
        this.viewSettings.mapZoomStep = clampedStep;
        this.mapZoomStepChanged = false;
    }

    /** Applies the minimum metric camera distance used for picked 3D feature navigation. */
    applyFeatureZoomClearance() {
        if (!this.featureZoomClearanceMetersChanged) {
            return;
        }
        const clearance = Number(this.featureZoomClearanceMetersInput);
        if (!Number.isFinite(clearance)
            || clearance < MIN_FEATURE_ZOOM_CLEARANCE_METERS
            || clearance > MAX_FEATURE_ZOOM_CLEARANCE_METERS) {
            this.messageService.showError(
                `Please enter a 3D feature zoom clearance between ` +
                `${MIN_FEATURE_ZOOM_CLEARANCE_METERS} and ` +
                `${MAX_FEATURE_ZOOM_CLEARANCE_METERS} metres.`
            );
            return;
        }
        const clampedClearance = clampFeatureZoomClearanceMeters(clearance);
        this.featureZoomClearanceMetersInput = clampedClearance;
        this.viewSettings.featureZoomClearanceMeters = clampedClearance;
        this.featureZoomClearanceMetersChanged = false;
    }

    /** Persists the dark-mode preference and updates the root document class immediately. */
    setDarkMode(setting: 'off' | 'on' | 'auto') {
        this.darkModeSetting = setting;
        localStorage.setItem(this.DARK_MODE_KEY, setting);
        this.applyDarkModeSetting(setting);
    }

    /** Applies explicit dark/light mode or follows the system color scheme in auto mode. */
    private applyDarkModeSetting(setting: 'off' | 'on' | 'auto') {
        if (setting === 'on') {
            this.cleanupMediaQueryListener();
            this.updateDarkClass(true);
            return;
        }

        if (setting === 'off') {
            this.cleanupMediaQueryListener();
            this.updateDarkClass(false);
            return;
        }

        // AUTO: follow system preference
        this.cleanupMediaQueryListener();
        this.mediaQueryList = window.matchMedia(this.PREFERS_DARK_QUERY);
        this.mediaQueryList.addEventListener('change', this.handleSystemSchemeChange);
        this.updateDarkClass(this.mediaQueryList.matches);
    }

    /** Adds or removes the viewer-wide dark-mode CSS class. */
    private updateDarkClass(isDark: boolean) {
        const root = document.documentElement;
        if (isDark) {
            root.classList.add(this.DARK_MODE_CLASS);
        } else {
            root.classList.remove(this.DARK_MODE_CLASS);
        }
    }

    /** Removes the active system color-scheme listener before reconfiguring it. */
    private cleanupMediaQueryListener() {
        if (this.mediaQueryList) {
            this.mediaQueryList.removeEventListener('change', this.handleSystemSchemeChange);
            this.mediaQueryList = undefined;
        }
    }

    /** Commits the simultaneous inspection limit after validating the pending input. */
    protected applyInspectionsLimits() {
        if (!this.inspectionsLimitChanged) {
            return;
        }
        const limit = Number(this.limitSimultaneousInspectionsInput);
        if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > MAX_SIMULTANEOUS_INSPECTIONS) {
            this.messageService.showError(`Please enter a valid inspections limit (1-${MAX_SIMULTANEOUS_INSPECTIONS})!`);
            return;
        }
        this.inspectionState.inspectionsLimit = limit;
        this.inspectionsLimitChanged = false;
        this.messageService.showSuccess("Successfully updated inspections limit!");
    }

    /** Commits the pixel radius used by point drill-picking. */
    protected applyDrillPickRadius() {
        if (!this.drillPickRadiusChanged) {
            return;
        }
        const radius = Number(this.drillPickRadiusInput);
        if (!Number.isFinite(radius) || !Number.isInteger(radius)
            || radius < MIN_DRILL_PICK_RADIUS || radius > MAX_DRILL_PICK_RADIUS) {
            this.messageService.showError(
                `Please enter a valid drill pick radius (${MIN_DRILL_PICK_RADIUS}-${MAX_DRILL_PICK_RADIUS})!`
            );
            return;
        }
        this.inspectionState.drillPickRadius = radius;
        this.drillPickRadiusChanged = false;
    }

    /** Commits the location result limit after validating the pending input. */
    protected applyLocationSearchResultLimit() {
        if (!this.locationSearch.locationSearchEnabled || !this.locationSearchResultLimitChanged) {
            return;
        }
        const limit = Number(this.locationSearchResultLimitInput);
        if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > MAX_LOCATION_SEARCH_RESULT_LIMIT) {
            this.messageService.showError(`Please enter a valid location match limit (1-${MAX_LOCATION_SEARCH_RESULT_LIMIT})!`);
            return;
        }
        this.locationSearch.locationSearchResultLimit = limit;
        this.locationSearchResultLimitChanged = false;
    }

    /** Tracks slider edits for the tile-load limit without applying them immediately. */
    protected onTilesToLoadSliderChange(value: number) {
        this.tilesToLoadInput = value;
        this.tilesToLoadChanged = this.hasPendingNumericChange(value, this.mapService.state.tilesLoadLimit);
    }

    /** Tracks slider edits for the simultaneous inspection limit. */
    protected onInspectionsLimitSliderChange(value: number) {
        this.limitSimultaneousInspectionsInput = value;
        this.inspectionsLimitChanged = this.hasPendingNumericChange(value, this.inspectionState.inspectionsLimit);
    }

    /** Tracks slider edits for the point drill-pick radius. */
    protected onDrillPickRadiusSliderChange(value: number) {
        this.drillPickRadiusInput = value;
        this.drillPickRadiusChanged = this.hasPendingNumericChange(value, this.inspectionState.drillPickRadius);
    }

    /** Tracks slider edits for the location-search result limit. */
    protected onLocationSearchResultLimitSliderChange(value: number) {
        this.locationSearchResultLimitInput = value;
        this.locationSearchResultLimitChanged = this.hasPendingNumericChange(value, this.locationSearch.locationSearchResultLimit);
    }

    /** Tracks slider edits for the map zoom-step preference. */
    protected onMapZoomStepSliderChange(value: number) {
        this.mapZoomStepInput = value;
        this.mapZoomStepChanged = this.hasPendingNumericChange(value, this.viewSettings.mapZoomStep);
    }

    /** Tracks slider edits for the 3D feature zoom clearance. */
    protected onFeatureZoomClearanceSliderChange(value: number) {
        this.featureZoomClearanceMetersInput = value;
        this.featureZoomClearanceMetersChanged = this.hasPendingNumericChange(
            value,
            this.viewSettings.featureZoomClearanceMeters
        );
    }

    /** Tracks slider edits for the LOD 3 tile threshold. */
    protected onLod3TileThresholdSliderChange(value: number) {
        this.lod3TileThresholdInput = value;
        this.updateLod3TileThresholdChangeState();
    }

    /** Tracks slider edits for the active render-worker count. */
    protected onRenderWorkerCountSliderChange(value: number) {
        this.renderWorkerCountInput = value;
        this.updateRenderWorkerCountChangeState();
    }

    /** Tracks free-form edits for the tile-load input. */
    protected onTilesToLoadInputChange(value: number | string) {
        this.tilesToLoadInput = value;
        this.tilesToLoadChanged = this.hasPendingNumericChange(value, this.mapService.state.tilesLoadLimit);
    }

    /** Tracks free-form edits for the inspection-limit input. */
    protected onInspectionsLimitInputChange(value: number | string) {
        this.limitSimultaneousInspectionsInput = value;
        this.inspectionsLimitChanged = this.hasPendingNumericChange(value, this.inspectionState.inspectionsLimit);
    }

    /** Tracks free-form edits for the point drill-pick radius. */
    protected onDrillPickRadiusInputChange(value: number | string) {
        this.drillPickRadiusInput = value;
        this.drillPickRadiusChanged = this.hasPendingNumericChange(value, this.inspectionState.drillPickRadius);
    }

    /** Tracks free-form edits for the location-search result limit. */
    protected onLocationSearchResultLimitInputChange(value: number | string) {
        this.locationSearchResultLimitInput = value;
        this.locationSearchResultLimitChanged = this.hasPendingNumericChange(value, this.locationSearch.locationSearchResultLimit);
    }

    /** Tracks free-form edits for the map zoom-step input. */
    protected onMapZoomStepInputChange(value: number | string) {
        this.mapZoomStepInput = value;
        this.mapZoomStepChanged = this.hasPendingNumericChange(value, this.viewSettings.mapZoomStep);
    }

    /** Tracks free-form edits for the 3D feature zoom clearance. */
    protected onFeatureZoomClearanceInputChange(value: number | string) {
        this.featureZoomClearanceMetersInput = value;
        this.featureZoomClearanceMetersChanged = this.hasPendingNumericChange(
            value,
            this.viewSettings.featureZoomClearanceMeters
        );
    }

    /** Tracks free-form edits for the LOD 3 tile threshold. */
    protected onLod3TileThresholdInputChange(value: number | string) {
        this.lod3TileThresholdInput = value;
        this.updateLod3TileThresholdChangeState();
    }

    /** Tracks free-form edits for the active render-worker count. */
    protected onRenderWorkerCountInputChange(value: number | string) {
        this.renderWorkerCountInput = value;
        this.updateRenderWorkerCountChangeState();
    }

    /** Updates the dirty flag for the LOD 3 threshold control. */
    private updateLod3TileThresholdChangeState(): void {
        const threshold = Number(this.lod3TileThresholdInput);
        if (!Number.isFinite(threshold)
            || threshold < MIN_LOD3_TILE_THRESHOLD || threshold > MAX_LOD3_TILE_THRESHOLD) {
            this.lod3TileThresholdChanged = true;
            return;
        }
        this.lod3TileThresholdChanged =
            clampLod3TileThreshold(threshold) !== this.mapService.state.lod3TileThreshold;
    }

    /** Updates the dirty flag for the subset-render worker control. */
    private updateRenderWorkerCountChangeState(): void {
        const workerCount = Number(this.renderWorkerCountInput);
        if (!Number.isInteger(workerCount) ||
            workerCount < AUTO_TILE_SUBSET_RENDER_WORKER_COUNT ||
            workerCount > MAX_TILE_SUBSET_RENDER_WORKER_COUNT) {
            this.renderWorkerCountChanged = true;
            return;
        }
        this.renderWorkerCountChanged =
            clampTileSubsetRenderWorkerCount(workerCount) !==
            this.mapService.state.tileSubsetRenderWorkerCount;
    }

    /** Determines whether a numeric preference control still has an unapplied change. */
    private hasPendingNumericChange(value: number | string, currentValue: number): boolean {
        if (typeof value === "string" && value.trim().length === 0) {
            return true;
        }
        const parsedValue = Number(value);
        return !Number.isFinite(parsedValue) || parsedValue !== currentValue;
    }

    /** The slider covers the normal budget range; the numeric field accepts larger explicit limits. */
    protected readonly DEFAULT_VISIBLE_TILE_LIMIT = DEFAULT_VISIBLE_TILE_LIMIT;
    protected readonly MAX_SIMULTANEOUS_INSPECTIONS = MAX_SIMULTANEOUS_INSPECTIONS;
    protected readonly MIN_DRILL_PICK_RADIUS = MIN_DRILL_PICK_RADIUS;
    protected readonly MAX_DRILL_PICK_RADIUS = MAX_DRILL_PICK_RADIUS;
    protected readonly MAX_LOCATION_SEARCH_RESULT_LIMIT = MAX_LOCATION_SEARCH_RESULT_LIMIT;
    protected readonly MIN_MAP_ZOOM_STEP = MIN_MAP_ZOOM_STEP;
    protected readonly MAX_MAP_ZOOM_STEP = MAX_MAP_ZOOM_STEP;
    protected readonly MIN_FEATURE_ZOOM_CLEARANCE_METERS =
        MIN_FEATURE_ZOOM_CLEARANCE_METERS;
    protected readonly MAX_FEATURE_ZOOM_CLEARANCE_METERS =
        MAX_FEATURE_ZOOM_CLEARANCE_METERS;
    protected readonly MIN_LOD3_TILE_THRESHOLD = MIN_LOD3_TILE_THRESHOLD;
    protected readonly MAX_LOD3_TILE_THRESHOLD = MAX_LOD3_TILE_THRESHOLD;
    protected readonly AUTO_TILE_SUBSET_RENDER_WORKER_COUNT =
        AUTO_TILE_SUBSET_RENDER_WORKER_COUNT;
    protected readonly MAX_TILE_SUBSET_RENDER_WORKER_COUNT =
        MAX_TILE_SUBSET_RENDER_WORKER_COUNT;
}
