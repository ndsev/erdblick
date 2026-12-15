import {signal} from "@angular/core";
import {DeckGpuPresentation} from "./deck-gpu.presentation";
import {closestVisibleProjectedSegmentPoint, type GeometrySnapCandidate} from './deck-geometry.util';
import {DrawingPointerQueue} from './drawing-pointer.controller';
import {ScatterplotLayer, PathLayer, IconLayer} from '@deck.gl/layers';
import {ScreenSpaceSizeExtension} from './screen-space-size.extension';
import {drawingHeightHandle, drawingHeightPosition} from './deck-drawing.util';
import type {DrawingHandle, DrawingPosition} from '../../drawing/drawing.model';
import {coreLib} from "../../integrations/wasm.adapter";
import {DeckSpatialExtentOverlay, type SpatialExtentFrame} from "./deck-spatial-extent.presentation";
import type {SpatialExtentBounds} from "../../mapdata/spatial-extent.model";
/**
 * The current Deck implementation behind one map view component.
 * ViewComponent supplies this controller and switches its 2D/3D variant. The
 * controller coordinates camera behavior, overlays and renderer resource cleanup.
 */
import { GeolocationState } from "../../geolocation/geolocation.state";
import {MapSymbolProjection} from "./map-symbol-scale.visualization";
import { vertexHoverLayer, VERTEX_HOVER_LAYER_ID } from "./deck-vertex-hover.layer";
import { DeckBackground } from "./deck-background.presentation";
import { DeckLocationOverlay } from "./deck-location-overlay.presentation";
import { DeckCanvasLayout } from "./deck-canvas-layout.controller";
import { DeckPicking } from "./deck-picking.controller";
import { rectangleOverlayData, toDeckColor } from "./deck-rectangle-overlay.layer";
import { DeckSearchOverlay, type DeckSearchOverlayFrame } from "./deck-search-overlay.presentation";
import { DeckTileOverlay, type DeckTileOverlayFrame } from "./deck-tile-overlay.presentation";
import {
    FirstPersonView as DeckFirstPersonView,
    Deck as DeckGlDeck,
    MapView as DeckMercatorView,
    type DeckProps,
    type InteractionState,
    type InteractionTargetContext,
    MapController,
    type PickingInfo,
    type WebMercatorViewport
} from "@deck.gl/core";
import type { Device } from "@luma.gl/core";
import { BehaviorSubject, combineLatest, distinctUntilChanged, merge, Subject, Subscription } from "rxjs";
import { Viewport } from "../../../build/libs/core/erdblick-core";
import { deepEquals } from "../../appstate/appstate.model";
import { AppStateService } from "../../appstate/appstate.service";
import { AppConfigService } from "../../config/appconfig.service";
import { CoordinatesService } from "../../coordinates/coordinates.service";
import { environment } from "../../environments/environment";
import { InspectionPanelService } from "../../inspection/inspection-panel.service";
import { InspectionSelectionService } from "../../inspection/inspection-selection.service";
import { Cartographic, Color, GeoMath, SceneMode } from "../../integrations/geo.adapter";
import { MapTileStreamService } from "../../mapdata/map-tile-stream.service";
import { MapDataService } from "../../mapdata/mapdata.service";
import { MapDataState } from "../../mapdata/mapdata.state";
import { featureSearchVisibleInView } from "../../search/search-definition.model";
import { SearchService } from "../../search/search.service";
import {
    CameraViewState,
    DEFAULT_MAP_ZOOM_STEP,
    tileGridRgba,
    VIEW_SYNC_MOVEMENT,
    VIEW_SYNC_POSITION
} from "../mapview.model";
import { MapViewService } from "../mapview.service";
import { MapViewState } from "../mapview.state";
import {
    IRenderSceneHandle,
    IRenderView,
    LocationArea,
    RenderedFeaturePickResult,
    RenderNavigationTarget,
    RenderViewCameraState
} from "../render-view.model";
import { RightClickMenuService, TileOutlinePayload } from "../rightclickmenu.service";
import { ViewLayerController } from "../view-layer.controller";
import { DeckContactShading } from "./deck-contact-shading.visualization";
import {
    createFirstPersonCoverageViewport,
    createFixedFirstPersonCameraState,
    FIRST_PERSON_EYE_HEIGHT_METERS,
    FIRST_PERSON_FAR_METERS,
    FIRST_PERSON_FOCAL_DISTANCE,
    FIRST_PERSON_FOV_DEGREES,
    FIRST_PERSON_NEAR_METERS,
    type FixedFirstPersonCameraState,
    updateFixedFirstPersonLook
} from "./deck-first-person-navigation.util";
import { DeckInteractionOutline, isDeckInteractionMaskLayer } from "./deck-interaction-outline.visualization";
import { DeckLayerRegistry } from "./deck-layer-registry.util";
import { fitLocationArea } from "./deck-location-area-navigation.util";
import { NavigationTargetOverlay } from "./deck-navigation-target.presentation";
import { planarPanViewState } from "./deck-planar-pan.util";
import {
    DeckSemanticZIndex,
    isSemanticZIndexPassLayer,
    isSemanticZIndexPickingLayer
} from "./deck-semantic-z-index.visualization";
import { clippedGeographicBounds } from "./deck-viewport-coverage.util";
import { gpuIconAtlas } from "./gpu-icon-atlas.visualization";
import {
    DeckScreenOverlayService,
    isDeckScreenOverlayLayer
} from "./gpu-text-layer.host";
import { NAVIGATION_PICK_RADIUS_PIXELS } from "./navigation/erdblick-navigation-anchor.util";
import { ErdblickTargetNavigationAdapter } from "./navigation/erdblick-target-navigation.adapter";
import type {
    NavigationAnchor,
    NavigationTargetOrigin,
    NavigationVisualTarget
} from "./navigation/feature-navigation.model";
import {
    createDeckMapViewport,
    DECK_MIN_MAP_ZOOM,
    DECK_MAX_MAP_ZOOM,
    type DeckCameraState,
    altitudeToZoom,
    zoomToAltitude,
    metersPerPixelAtZoom,
    sanitizeViewState,
    normalizeLongitude,
    normalizeDegrees,
    ErdblickMapView,
    isNavigationAnchorUsable,
    longitudeInNearestWorld,
    viewStateKeepingAnchor,
    viewStateKeepingNavigationAnchor,
    viewStateWithGroundCenter
} from "./navigation/web-mercator-feature-navigation.adapter";

type DeckFirstPersonCameraState = FixedFirstPersonCameraState;

/** Non-persisted first-person state and its stable 360-degree tile coverage. */
interface FirstPersonSession {
    viewState: DeckFirstPersonCameraState;
    coverageViewport: Viewport;
}

type DeckView = DeckMercatorView | DeckFirstPersonView;

/** Minimal event shape used by deck click callbacks. */
interface DeckGestureEventLike {
    srcEvent?: {
        button?: number;
        ctrlKey?: boolean;
        shiftKey?: boolean;
        pointerType?: string;
    };
}

/**
 * Minimal deck.gl map view scaffold used to wire renderer switching and camera-state sync.
 * Besides vector and overlay rendering, it now also owns config-driven raster background
 * layers so per-view background state stays close to the actual deck layer lifecycle.
 */
export abstract class DeckMapView implements IRenderView {
    private static readonly FALLBACK_VIEWPORT_HEIGHT_PX = 1080;
    private static readonly NAVIGATION_COMMAND_STEP_PX = 64;

    /** Presentation indices are resolved from logical identity each time a renderer publishes. */
    protected get _viewIndex(): number { return this.viewSettings.viewIds.indexOf(this.viewId); }
    readonly viewId: string;
    readonly mapScale = signal<{width: number; meters: number} | undefined>(undefined);
    readonly canvasId: string;
    private readonly canvasLayout: DeckCanvasLayout;
    protected deck: DeckGlDeck<DeckView> | null = null;
    private deckContainer: HTMLDivElement | null = null;
    protected readonly layerRegistry = new DeckLayerRegistry();
    private readonly background = new DeckBackground(this.layerRegistry);
    private readonly searchOverlay = new DeckSearchOverlay(this.layerRegistry, () => this.searchOverlayFrame());
    private readonly extentOverlay = new DeckSpatialExtentOverlay(this.layerRegistry,
        () => this.spatialExtentFrame(),
        {
            rectangles: (layer, viewport) => this.mapInfo.tileLayerParser.coverageRectangles(layer.mapId, layer.layerId, viewport, layer.level) as SpatialExtentBounds[],
            tileAt: (longitude, latitude, level) => coreLib.getTileIdFromPosition(longitude, latitude, level),
            region: (layer, tile) => this.mapInfo.tileLayerParser.coverageRegion(layer.mapId, layer.layerId, tile),
            bounds: (layer, region) => this.mapInfo.tileLayerParser.coverageDisplayBounds(layer.mapId, layer.layerId, region, layer.level) as SpatialExtentBounds[]
        });
    private readonly tileOverlay = new DeckTileOverlay(this.layerRegistry,
        () => this.tileOverlayFrame(),
        (tileId, layers) => this.layerController.occupancyForTile(tileId, layers));
    private readonly locationOverlay = new DeckLocationOverlay(this.layerRegistry, {
        onTick: callback => this.onTick(callback),
        offTick: callback => this.offTick(callback),
        requestRender: () => this.requestRender()
    }, () => this.mapViewState.locationBoundaryUnavailableTopic.next());
    protected readonly interactionOutline =
        new DeckInteractionOutline(this.layerRegistry);
    protected readonly semanticZIndex =
        new DeckSemanticZIndex(this.layerRegistry);
    private readonly mapSymbolScale = new MapSymbolProjection();
    private readonly screenOverlayService = new DeckScreenOverlayService();
    protected readonly subscriptions: Subscription[] = [];
    protected viewState: DeckCameraState = {
        longitude: 0,
        latitude: 0,
        zoom: 2,
        minZoom: DECK_MIN_MAP_ZOOM,
        maxZoom: DECK_MAX_MAP_ZOOM,
        pitch: 0,
        bearing: 0,
        maxPitch: 85,
        position: [0, 0, 0]
    };

    private readonly gpu = new DeckGpuPresentation(
        this.layerRegistry, this.semanticZIndex, this.interactionOutline, reason => this.requestRender(reason),
        () => this.mapViewState.drawingInput?.labelReplacement?.(this.viewId),
        () => this.picking.sceneChanged()
    );

    private readonly picking = new DeckPicking(
        {
            deck: () => this.deck,
            scene: () => this.gpu.scene,
            viewport: () => this.createWebMercatorViewport() ?? null,
            cachedFeaturePicks: targets => this.tileStream.cachedFeaturePicks(targets, this.mapInfo.spatialRequestContext(this._viewIndex)),
            resolveFeaturePicks: targets => this.tileStream.resolveFeaturePicks(targets, undefined, this.mapInfo.spatialRequestContext(this._viewIndex))
        },
        () => ({
            radius: this.inspectionState.state.drillPickRadius,
            maxObjects: this.inspectionState.state.inspectionsLimit,
            navigationAnchors: this.allowPitchAndBearing
        }),
        result => {
            if (result.updateInspection) this.inspectionSelection.setHoveredFeatures(result.featureIds);
        },
        target => this.setHoverNavigationPivot(target)
    );
    readonly hoveredFeatureIds = this.picking.hoveredFeatureIds;
    readonly firstPersonViewActive = new BehaviorSubject(false);
    readonly rendererInvalidated = new Subject<void>();

    private clickPickSerial = 0;
    private ignoreNextCamAppStateUpdate = false;
    private suppressDeckViewStateEvent = false;
    private readonly tickCallbacks = new Set<() => void>();
    private tickHandle: number | null = null;
    private deckDevice: Device | null = null;
    private contactShading: DeckContactShading | null = null;
    private contactShadingEnabled = true;
    private navigationTargetOverlay: NavigationTargetOverlay | null = null;
    private viewportUpdateRaf: number | null = null;
    private hoverTarget: NavigationVisualTarget | null = null;
    private activeTarget: NavigationVisualTarget | null = null;
    private retainedTarget: NavigationVisualTarget | null = null;
    private readonly targetNavigationAdapter: ErdblickTargetNavigationAdapter;
    private firstPersonSession: FirstPersonSession | null = null;
    private isCameraInteracting = false;
    private deckPreviousFrameCompletedAtMs = 0;
    private liveCameraSyncRaf: number | null = null;
    private cameraStatePushPending = false;
    private retiringForViewRemoval = false;
    private drawingPointer?: number;
    private readonly drawingAcquisition=new DrawingPointerQueue();
    private drawingAcquisitionEpoch=0;
    private drawingMoveSerial=0;
    private cancelDrawingAcquisition():void{++this.drawingAcquisitionEpoch;++this.drawingMoveSerial;this.drawingAcquisition.cancel();}
    private readonly deckCanvasPointerEnter = () => {
        this.picking.pointerEnter();
    };
    private readonly deckCanvasPointerMove = (event: PointerEvent) => {
        const start=this.drawingClickStart;
        if(this.drawingPointer===event.pointerId&&start){
            if(!start.moved&&Math.hypot(event.offsetX-start.x,event.offsetY-start.y)<4){event.preventDefault();event.stopImmediatePropagation();return;}
            start.moved=true;
        }
        this.onCanvasPointerMove(event);
        if (this.drawingPointer === event.pointerId) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    private drawingClickStart?: {id:number;x:number;y:number;moved?:boolean};
    private drawingClickConsumed = false;
    private drawingCursor?: string;
    private drawingHeightStart?:[number,number];
    private readonly deckCanvasPointerDown = (event: PointerEvent) => {
        // Drawing may consume this event before Deck's normal click handler runs.
        this.viewSettings.focusedViewIdState.next(this.viewId);
        this.drawingClickConsumed = false;
        this.drawingClickStart = event.button === 0 ? {id:event.pointerId,x:event.offsetX,y:event.offsetY} : undefined;
        const handle=environment.visualizationOnly?undefined:this.drawingHandle(event.offsetX,event.offsetY);
        const config=this.mapViewState.drawingInput?.configuration(this.viewId);
        const point = handle?.position;
        this.drawingHeightStart=handle?.kind==='height'?[event.offsetX,event.offsetY]:undefined;
        if(event.button===0&&!event.ctrlKey&&((point&&this.mapViewState.drawingInput?.down(this.viewId,point,event.shiftKey,handle))||config?.active&&config.freehand)){
            if(!point)void this.drawingPosition(event.offsetX,event.offsetY,true,handle,position=>{
                if(position)this.mapViewState.drawingInput?.down(this.viewId,position,event.shiftKey,handle);
            }).catch(error=>this.drawingAcquisitionError(error));
            this.drawingPointer=event.pointerId;
            (event.currentTarget as HTMLCanvasElement).focus({preventScroll:true});
            (event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId);
            event.preventDefault();event.stopImmediatePropagation();return;
        }
        // Drawing owns both ends of a click. Letting navigation see only pointerdown
        // leaves its pan gesture alive when drawing consumes pointerup.
        if (event.button === 0 && !event.ctrlKey && this.mapViewState.drawingInput?.configuration(this.viewId)?.placing) {
            (event.currentTarget as HTMLCanvasElement).focus({preventScroll: true});
            event.preventDefault(); event.stopImmediatePropagation(); return;
        }
        this.picking.pointerDown();
        if (!this.allowPitchAndBearing || this.firstPersonSession) {
            return;
        }
        if (event.button === 2) {
            event.preventDefault();
        }
    };
    private readonly deckCanvasPointerUp = (event: PointerEvent) => {
        if (event.pointerId !== this.drawingPointer) {
            const start=this.drawingClickStart; this.drawingClickStart=undefined;
            if(start?.id===event.pointerId && !event.ctrlKey && Math.hypot(event.offsetX-start.x,event.offsetY-start.y)<4) {
                if(this.mapViewState.drawingInput?.configuration(this.viewId)?.placing){
                    this.drawingClickConsumed=true;event.preventDefault();event.stopImmediatePropagation();
                    void this.drawingPosition(event.offsetX,event.offsetY,true,undefined,position=>{
                        if(position)this.mapViewState.drawingInput?.click(this.viewId,position,event.shiftKey);
                    }).catch(error=>this.drawingAcquisitionError(error));
                }
            }
            return;
        }
        const start=this.drawingClickStart;
        const moved=start?.moved||!!start&&Math.hypot(event.offsetX-start.x,event.offsetY-start.y)>=4;
        this.drawingClickConsumed = true; this.drawingClickStart = undefined;
        void this.drawingPosition(event.offsetX,event.offsetY,true,undefined,point=>{
            // Resolve stationary clicks while preserving handle and diamond selection.
            if(point&&moved)this.mapViewState.drawingInput?.move(this.viewId,point,event.shiftKey);
            this.mapViewState.drawingInput?.up(this.viewId,point);this.drawingHeightStart=undefined;
        }).catch(error=>{this.drawingAcquisitionError(error);this.mapViewState.drawingInput?.cancel(this.viewId);});
        this.drawingPointer = undefined;
        if((event.currentTarget as HTMLCanvasElement).hasPointerCapture(event.pointerId))(event.currentTarget as HTMLCanvasElement).releasePointerCapture(event.pointerId);
        event.preventDefault(); event.stopImmediatePropagation();
    };
    private readonly deckCanvasPointerCancel = () => {
        if(this.drawingPointer===undefined)return;
        this.cancelDrawingAcquisition();
        this.drawingHeightStart=undefined;
        this.drawingClickStart = undefined;
        if (this.drawingPointer !== undefined) this.mapViewState.drawingInput?.cancel(this.viewId);
        this.drawingPointer = undefined;
    };
    private readonly deckCanvasPointerLeave = (event: PointerEvent) => {
        if (event.currentTarget instanceof HTMLCanvasElement) event.currentTarget.title = "";
        if (this.drawingPointer !== undefined) return;
        ++this.drawingMoveSerial;
        const preserveInspectionHover = event.relatedTarget instanceof Element
            && event.relatedTarget.closest("inspection-container") !== null;
        this.picking.pointerLeave(preserveInspectionHover);
        this.mapViewState.drawingInput?.leave(this.viewId);
    };
    private readonly deckCanvasContextMenu = (event: MouseEvent) => {
        event.preventDefault();
    };
    /**
     * Routes deferred text and GLTF pick proxies to their dedicated passes.
     *
     * Text remains eligible for picking and collision layout but is presented by the final overlay.
     * Pointer hover uses GLTF bounds. Explicit depth queries select the base mesh by layer ID
     * so a camera gesture acquires the visible roof or façade.
     */
    private readonly deckLayerFilter: DeckProps<DeckView>["layerFilter"] = ({ layer, isPicking, renderPass }) => {
        const layerId = String(layer.id ?? "");
        if (!isPicking && isDeckScreenOverlayLayer(layer)) {
            return false;
        }
        if (isDeckInteractionMaskLayer(layerId)) {
            return false;
        }
        if (isSemanticZIndexPassLayer(layerId)) {
            return false;
        }
        if (isSemanticZIndexPickingLayer(layerId)) {
            return isPicking;
        }
        const layerPickable = Boolean((layer.props as { pickable?: boolean | "3d" } | undefined)?.pickable);
        const isGltfPickProxyLayer = layerId.includes("/gltf-pick-proxy");
        const isVisibleGltfLayer = layerId.includes("/gltf") && !isGltfPickProxyLayer;
        if (isPicking) {
            if (!layerPickable) {
                return false;
            }
            if (isGltfPickProxyLayer) {
                return true;
            }
            return !isVisibleGltfLayer || renderPass === "picking:query" || renderPass === "picking:query:z";
        }
        return !isGltfPickProxyLayer;
    };
    private static readonly DEFAULT_DECK_SCROLL_ZOOM_SPEED = 0.01;

    /** Enables desktop-only point drill-picking without broadening touch taps. */
    setDesktopDrillPickingEnabled(enabled: boolean): void {
        this.picking.setDesktopDrillPickingEnabled(enabled);
    }

    /** Resolves physical surfaces through this canvas's picking owner. */
    pickNavigationTarget(screenPos: {x: number; y: number}): RenderNavigationTarget | undefined {
        return this.picking.pickNavigationTarget(screenPos);
    }

    /** Exposes bounded feature picking through the renderer contract. */
    drillPickFeatures(screenPos: {x: number; y: number}, radius: number, maxObjects: number): Promise<RenderedFeaturePickResult> {
        return this.picking.drillPickFeatures(screenPos, radius, maxObjects);
    }

    get viewIndex() {
        return this._viewIndex;
    }

    protected abstract readonly sceneMode: SceneMode;
    protected abstract readonly allowPitchAndBearing: boolean;
    protected readonly useOrthographicProjection: boolean = false;

    /** Creates the deck-backed view wrapper for one canvas and app-state view index. */
    constructor(id: number,
        canvasId: string,
        protected mapInfo: MapDataService,
        protected mapViewState: MapViewService,
        protected tileStream: MapTileStreamService,
        protected inspectionSelection: InspectionSelectionService,
        protected featureSearchService: SearchService,
        protected menuService: RightClickMenuService,
        protected coordinatesService: CoordinatesService,
        protected stateService: AppStateService,
        protected configService: AppConfigService,
        protected layerController: ViewLayerController,
        public readonly viewSettings: MapViewState,
        public readonly inspectionState: InspectionPanelService,
        public readonly layerState: MapDataState,
        public readonly locationState: GeolocationState) {
        this.viewId = viewSettings.viewIdAt(id);
        this.canvasId = canvasId;
        this.canvasLayout = new DeckCanvasLayout(
            canvasId, () => this.deck, () => this.deckDevice, reason => this.requestRender(reason)
        );
        this.targetNavigationAdapter = new ErdblickTargetNavigationAdapter({
            viewId: this.viewId,
            resolveTarget: context =>
                this.resolveControllerNavigationTarget(context),
            getRetainedTarget: () => this.retainedTarget,
            getMinimumTargetDistance: target =>
                this.minimumTargetDistanceForOrigin(target.origin),
            onTargetChange: (target, active) =>
                this.onControllerNavigationTargetChange(target, active)
        });
    }

    /** Creates the normal geospatial map view using erdblick's shared projection contract. */
    private createMapDeckView(
        controller?: DeckProps<DeckView>["controller"],
        idSuffix = ""
    ): DeckMercatorView {
        return new ErdblickMapView({
            // The navigation adapter receives this same persistent identity.
            // Reordering application views must not change Deck's controller ID.
            id: `${this.viewId}${idSuffix}`,
            repeat: true,
            orthographic: this.useOrthographicProjection,
            controller
        });
    }

    /** Creates the fixed-location perspective view used by ephemeral first-person inspection. */
    private createFirstPersonDeckView(
        controller?: DeckProps<DeckView>["controller"],
        idSuffix = ""
    ): DeckFirstPersonView {
        return new DeckFirstPersonView({
            id: `${this.viewId}${idSuffix}`,
            fovy: FIRST_PERSON_FOV_DEGREES,
            near: FIRST_PERSON_NEAR_METERS,
            far: FIRST_PERSON_FAR_METERS,
            focalDistance: FIRST_PERSON_FOCAL_DISTANCE,
            controller
        });
    }

    /** Creates the canvas, bootstraps deck, and installs all renderer-to-app subscriptions. */
    async setup(): Promise<void> {
        const container = document.getElementById(this.canvasId) as HTMLDivElement | null;
        if (!container) {
            throw new Error(`Deck container #${this.canvasId} not found.`);
        }
        this.deckContainer = container;
        container.innerHTML = "";
        this.mapViewState.drawingViewBounds.set(this.viewId, () => container.getBoundingClientRect());
        const canvas = this.canvasLayout.createDeckCanvas(container);
        this.mapViewState.drawingViewGeometry.set(this.viewId, {
            resolve: async position => {
                const viewport=this.drawingViewport();if(!viewport)return undefined;
                const p=viewport.project(this.drawingDisplayPosition(position) as number[]);
                if(!p.every(Number.isFinite)||p[0]<0||p[0]>viewport.width||p[1]<0||p[1]>viewport.height)return undefined;
                return this.drawingPosition(p[0],p[1],true);
            },
            project: position => {
                const viewport = this.drawingViewport(), bounds = canvas.getBoundingClientRect();
                if (!viewport) return undefined;
                const p = viewport.project(this.drawingDisplayPosition(position) as number[]);
                return p.every(Number.isFinite) && p[0]>=0 && p[0]<=viewport.width && p[1]>=0 && p[1]<=viewport.height
                    ? [bounds.left+p[0],bounds.top+p[1]] : undefined;
            },
            metersPerPixel: position => {
                const viewport = this.drawingViewport(); if (!viewport) return undefined;
                const p = viewport.project(this.drawingDisplayPosition(position) as number[]);
                const q = viewport.unproject([p[0]+1,p[1]],{targetZ:position[2]??0});
                return q.every(Number.isFinite) ? coreLib.drawingPointDistance(position[0],position[1],position[2]??0,q[0],q[1],q[2]??0) : undefined;
            },
            focus: () => canvas.focus({preventScroll:true}),
            releaseInput: () => {
                this.cancelDrawingAcquisition();
                const pointer=this.drawingPointer;
                this.drawingPointer=undefined;this.drawingClickStart=undefined;this.drawingHeightStart=undefined;
                if(pointer!==undefined&&canvas.hasPointerCapture(pointer))canvas.releasePointerCapture(pointer);
            },

        });
        canvas.addEventListener("pointerenter", this.deckCanvasPointerEnter);
        canvas.addEventListener("pointermove", this.deckCanvasPointerMove, true);
        canvas.addEventListener("pointerup", this.deckCanvasPointerUp, true);
        canvas.addEventListener("pointercancel", this.deckCanvasPointerCancel);
        canvas.addEventListener("lostpointercapture", this.deckCanvasPointerCancel);
        // Cancel deferred hover work before Mjolnir begins classifying the gesture.
        // The controller's synchronous provider owns target acquisition.
        canvas.addEventListener("pointerdown", this.deckCanvasPointerDown, true);
        canvas.addEventListener("contextmenu", this.deckCanvasContextMenu);
        canvas.addEventListener("pointerleave", this.deckCanvasPointerLeave);
        this.navigationTargetOverlay = new NavigationTargetOverlay(container);
        canvas.addEventListener("webglcontextlost", this.deckContextLost);
        this.canvasLayout.setCanvasDrawingBufferSize(canvas, container.clientWidth, container.clientHeight);
        this.canvasLayout.rememberSize(container.clientWidth, container.clientHeight);
        const gl = this.canvasLayout.createWebGl2Context(canvas, container, this.viewSettings.deckAntialiasingEnabled);
        this.contactShadingEnabled = this.viewSettings.contactShadingEnabled;
        // Snapshot once: setup awaits the device, while preference changes may
        // already be starting the next renderer generation.
        const semanticCompositingEnabled = this.viewSettings.semanticCompositingEnabled;

        this.setViewFromState(this.viewSettings.cameraViewDataState.getValue(this._viewIndex));

        let resolveDeckDevice!: () => void;
        const deckDeviceReady = new Promise<void>(resolve => {
            resolveDeckDevice = resolve;
        });
        const deckProps: DeckProps<DeckView> = {
            id: `deck-${this.canvasId}`,
            gl,
            // Keep one CSS pixel per device pixel; this limits redraw pressure during live resizes.
            useDevicePixels: DeckCanvasLayout.devicePixels,
            // A synchronous pointer-down readback blocks the first pan frame on dense scenes.
            pickAsync: "async",
            views: this.createMapDeckView(this.createDeckControllerOptions()),
            viewState: this.viewState,
            layers: [],
            effects: [
                ...(semanticCompositingEnabled ? [this.semanticZIndex] : []),
                this.interactionOutline,
                this.screenOverlayService
            ],
            onBeforeRender: () => this.updateContactShadingTarget(),
            controller: false,
            pickingRadius: NAVIGATION_PICK_RADIUS_PIXELS,
            layerFilter: this.deckLayerFilter,
            onDeviceInitialized: (device) => {
                this.deckDevice = device;
                resolveDeckDevice();
            },
            onResize: ({ width, height }) => {
                this.canvasLayout.rememberSize(width, height);
                this.scheduleViewportUpdate();
                this.tileOverlay.scheduleUpdate();
                this.extentOverlay.scheduleUpdate();
                this.searchOverlay.scheduleUpdate();
                this.canvasLayout.scheduleCanvasResize(width, height);
            },
            getCursor: this.picking.cursor,
            onViewStateChange: ({ viewState, interactionState }) =>
                this.onDeckViewStateChange(
                    viewState as DeckCameraState | DeckFirstPersonCameraState,
                    interactionState
                ),
            onInteractionStateChange: (interactionState) => this.onInteractionStateChange(interactionState),
            onClick: (info, event) => {
                void this.onClick(info, event).catch(error => console.error("Feature picking failed.", error));
            },
            onAfterRender: () => {
                this.locationOverlay.onAfterRender();
                if (this.contactShadingEnabled && this.contactShading) {
                    const viewport = this.drawingViewport();
                    if (viewport) {
                        this.contactShading.render(viewport);
                    }
                }
                this.screenOverlayService.renderOverlay();
                const completedAtMs = performance.now();
                const frameIntervalMs = this.deckPreviousFrameCompletedAtMs > 0
                    ? completedAtMs - this.deckPreviousFrameCompletedAtMs
                    : 0;
                this.deckPreviousFrameCompletedAtMs = completedAtMs;
                // Ignore a redraw after a genuinely idle view. Intervals up to
                // two seconds deliberately remain visible so a one-FPS pan is
                // reported as one FPS instead of as a tiny callback duration.
                if (frameIntervalMs > 0 && frameIntervalMs <= 2000) {
                    this.layerController.recordDeckFrameTime(frameIntervalMs);
                }
                this.gpu.afterFrame();
            }
        };
        this.deck = new DeckGlDeck(deckProps);
        this.deck.userData["mapSymbolProjection"] = this.mapSymbolScale;
        this.layerRegistry.setDeck(this.deck);

        // Deck creates its luma device asynchronously even when an existing
        // WebGL context is supplied.  Do not publish a scene handle until the
        // device exists: attachment-backed GLTF presentation needs it to
        // parse/upload assets and an immutable handle containing `null` would
        // otherwise strand those tiles as pick proxies only.
        await deckDeviceReady;
        if (this.retiringForViewRemoval) {
            return;
        }
        if (this.sceneMode !== SceneMode.SCENE2D) {
            this.contactShading = new DeckContactShading(
                this.deckDevice!,
                gl
            );
            this.updateContactShadingTarget();
        }
        // This pinned Deck snapshot speculatively renders a full picking pass on every
        // pointer-down. Erdblick performs its explicit drill pick only after a click has won over
        // a drag, so keep that private bookkeeping handler off the latency-critical drag path.
        const eventManager = this.deck.getEventManager() as unknown as {
            off(eventName: string, handler: (...args: never[]) => void): void;
        } | null;
        const deckInternals = this.deck as unknown as {
            _onPointerDown: (...args: never[]) => void;
            _onPointerMove: (...args: never[]) => void;
        };
        eventManager?.off("pointerdown", deckInternals._onPointerDown);
        // Deck's native hover path starts a new asynchronous full-scene pick every frame while
        // the pointer moves. Stale results are ignored but their GPU passes and readbacks are not
        // cancelled. Erdblick owns a latest-only hover queue below, so remove Deck's duplicate path.
        eventManager?.off("pointermove", deckInternals._onPointerMove);
        eventManager?.off("pointerleave", deckInternals._onPointerMove);
        const scene = this.gpu.attach(
            this.deckDevice!, this._viewIndex, this.sceneMode === SceneMode.SCENE2D,
            semanticCompositingEnabled, this.viewSettings.showOccludedVerticesState.getValue(this._viewIndex),
            error => this.invalidateGpuScene(error)
        );
        this.layerController.setDeckPresentationDiagnosticsProvider(() => ({
            layers: this.layerRegistry.size,
            scene: scene.snapshot()
        }));

        this.setupSubscriptions();
        this.cancelViewportUpdateScheduling();
        this.updateViewport();
        this.requestRender();
    }

    /** Tears down deck, overlay state, and every subscription associated with this view. */
    async destroy(): Promise<void> {
        this.flushPendingViewStatePush();
        this.layerController.setCameraInteracting(false);
        this.cancelDrawingAcquisition();
        this.mapViewState.drawingViewBounds.delete(this.viewId);
        this.mapViewState.drawingViewGeometry.delete(this.viewId);
        this.subscriptions.forEach(sub => sub.unsubscribe());
        this.subscriptions.length = 0;
        this.stopTickLoop();
        this.cancelViewportUpdateScheduling();
        this.canvasLayout.dispose();
        this.picking.destroy();
        this.firstPersonSession = null;
        this.firstPersonViewActive.next(false);
        this.background.destroy();
        this.tileOverlay.destroy();
        this.extentOverlay.destroy();
        this.searchOverlay.destroy();
        this.locationOverlay.destroy();
        this.tickCallbacks.clear();
        this.gpu.detachLayers();
        this.layerRegistry.destroy();
        if (this.deck) {
            this.deck.props._framebuffer = null;
        }
        this.contactShading?.destroy();
        this.contactShading = null;
        // Persistent scene buffers and lookup textures belong to the same
        // device as Deck's models. Retire them before releasing that device.
        this.gpu.releaseBuffers();
        this.layerController.clearDeckPresentationDiagnostics();
        if (this.deckDevice) {
            // Atlas textures belong to the still-live luma device and must be
            // destroyed before releasing that device/context.
            gpuIconAtlas.releaseDevice(this.deckDevice);
        }
        if (this.deck) {
            this.deck.getCanvas()?.removeEventListener(
                "pointerenter",
                this.deckCanvasPointerEnter
            );
            this.deck.getCanvas()?.removeEventListener(
                "pointermove",
                this.deckCanvasPointerMove,
                true
            );
            this.deckCanvasPointerCancel();
            this.deck.getCanvas()?.removeEventListener("pointerup", this.deckCanvasPointerUp, true);
            this.deck.getCanvas()?.removeEventListener("pointercancel", this.deckCanvasPointerCancel);
            this.deck.getCanvas()?.removeEventListener("lostpointercapture", this.deckCanvasPointerCancel);
            this.deck.getCanvas()?.removeEventListener(
                "pointerdown",
                this.deckCanvasPointerDown,
                true
            );
            this.deck.getCanvas()?.removeEventListener(
                "contextmenu",
                this.deckCanvasContextMenu
            );
            this.deck.getCanvas()?.removeEventListener(
                "pointerleave",
                this.deckCanvasPointerLeave
            );
            this.deck.getCanvas()?.removeEventListener(
                "webglcontextlost",
                this.deckContextLost
            );
            this.deck.finalize();
            this.deck = null;
        }
        this.releaseDeckDevice();
        this.navigationTargetOverlay?.destroy();
        this.navigationTargetOverlay = null;
        this.rendererInvalidated.complete();
        // A splitter rebuild can already have mounted a replacement container with the same id.
        // Clear only the element captured by this renderer, never its successor found via document.
        const container = this.deckContainer;
        this.deckContainer = null;
        if (container) {
            container.innerHTML = "";
        }
    }

    /** Releases this view's context after Deck and the scene have disposed their resources. */
    private releaseDeckDevice(): void {
        const device = this.deckDevice;
        this.deckDevice = null;
        device?.destroy();
        // Deck.finalize() leaves the externally supplied context alive. Explicit
        // loss returns its browser context slot when views are removed/recreated.
        device?.loseDevice();
    }

    /** Returns whether the deck renderer is currently initialized. */
    isAvailable(): boolean {
        return this.deck !== null;
    }

    /** Marks a stable shell dirty so Deck coalesces scene changes into its next frame. */
    requestRender(reason?: string): void {
        if (!this.deck) {
            return;
        }
        const shell = this.gpu.vectors[0] ?? this.gpu.text;
        if (shell) {
            shell.setNeedsRedraw();
            return;
        }
        // Initialization can request a frame before persistent shells exist.
        this.deck.redraw(reason);
    }

    /** Copies one complete frame, including post-render overlays, without changing normal drawing-buffer policy. */
    captureCanvas(scale: number): { canvas: HTMLCanvasElement; dataUrl: string } {
        const deck = this.deck;
        const canvas = deck?.getCanvas();
        if (!deck?.isInitialized || !canvas || !canvas.width || !canvas.height
            || canvas.getContext('webgl2')?.isContextLost() || !(scale > 0 && scale <= 1)) {
            throw new Error("Map renderer is unavailable for capture");
        }
        const copy = document.createElement('canvas');
        copy.width = Math.max(1, Math.floor(canvas.width * scale));
        copy.height = Math.max(1, Math.floor(canvas.height * scale));
        const context = copy.getContext('2d');
        if (!context) throw new Error("Screenshot canvas is unavailable");
        // A reason forces Deck's synchronous draw; onAfterRender (contact shading/text) runs before it returns.
        deck.redraw('Application screenshot');
        context.drawImage(canvas, 0, 0, copy.width, copy.height);
        return { canvas, dataUrl: copy.toDataURL('image/png') };
    }

    /** Keep the existing projection still while a side panel changes width. */
    prepareForLayoutResize(size: {width: number; height: number}): void {
        this.canvasLayout.prepareForLayoutResize(size);
    }

    /** Returns the current canvas client rect, or an empty rect if the renderer is unavailable. */
    getCanvasClientRect(): DOMRect {
        const canvas = this.deck?.getCanvas();
        if (!canvas) {
            return new DOMRect();
        }
        return canvas.getBoundingClientRect();
    }

    /** Returns the current camera bearing in degrees for the compass widget. */
    getCameraHeadingDegrees(): number {
        return this.firstPersonSession?.viewState.bearing ?? this.viewState.bearing;
    }

    /** Registers a per-frame callback and starts the RAF loop on demand. */
    onTick(cb: () => void): void {
        this.tickCallbacks.add(cb);
        if (this.tickHandle === null) {
            this.tickHandle = requestAnimationFrame(this.tick);
        }
    }

    /** Unregisters a per-frame callback and stops the RAF loop when no callbacks remain. */
    offTick(cb: () => void): void {
        this.tickCallbacks.delete(cb);
        if (this.tickCallbacks.size === 0) {
            this.stopTickLoop();
        }
    }

    /** Returns the scene mode implemented by this concrete deck view. */
    getSceneMode(): SceneMode {
        return this.sceneMode;
    }

    /** Requests view recreation after an unsafe partial GPU scene publication. */
    private invalidateGpuScene(error: unknown): void {
        console.error("GPU scene publication failed; recreating the renderer.", error);
        this.rendererInvalidated.next();
    }

    /** Requests view recreation instead of attempting to replay invalid GPU resources. */
    private readonly deckContextLost = (event: Event): void => {
        event.preventDefault();
        this.rendererInvalidated.next();
    };

    /** Returns the renderer-agnostic scene handle passed to tile visualizations. */
    getSceneHandle(): IRenderSceneHandle {
        return {
            renderer: "deck",
            scene: {
                deck: this.deck,
                layerRegistry: this.layerRegistry,
                interactionOutline: this.interactionOutline,
                sceneMode: this.sceneMode,
                device: this.deckDevice,
                gpuScene: this.gpu.scene,
                gpuVectorLayers: this.gpu.vectors,
                gpuTextLayerHost: this.gpu.text,
                gpuMaskController: this.gpu.mask
            }
        };
    }

    /** Unprojects a map-view screen position onto the ground plane. */
    pickCartographic(screenPos: { x: number; y: number }): { lon: number; lat: number; alt: number } | undefined {
        if (this.firstPersonSession) {
            const target = this.pickNavigationTarget(screenPos);
            return target
                ? { lon: target.position[0], lat: target.position[1], alt: target.position[2] }
                : undefined;
        }
        const viewport = this.createWebMercatorViewport();
        if (!viewport) {
            return undefined;
        }
        const [lon, lat] = viewport.unproject([screenPos.x, screenPos.y]);
        return { lon, lat, alt: 0 };
    }

    /** Maps persisted app-state camera data into the controlled deck view state. */
    setViewFromState(cameraData: CameraViewState): void {
        this.applyCameraViewState(cameraData, true);
    }

    /** Applies persisted or renderer-local camera data with explicit coverage ownership. */
    private applyCameraViewState(cameraData: CameraViewState, updateViewport: boolean): void {
        if (this.firstPersonSession) {
            this.exitFirstPersonView();
        }
        const maxPitch = this.allowPitchAndBearing ? Math.max(0, this.viewState.maxPitch) : 0;
        const next: DeckCameraState = {
            longitude: cameraData.destination.lon,
            latitude: cameraData.destination.lat,
            zoom: altitudeToZoom(cameraData.destination.alt, cameraData.destination.lat, this.getViewportHeightPixels()),
            pitch: this.allowPitchAndBearing
                ? Math.max(0, Math.min(maxPitch, GeoMath.toDegrees(cameraData.orientation.pitch) + 90))
                : 0,
            bearing: this.allowPitchAndBearing
                ? normalizeDegrees(GeoMath.toDegrees(cameraData.orientation.heading))
                : 0,
            maxPitch,
            position: this.useOrthographicProjection
                ? [0, 0, 0]
                : [...(cameraData.position ?? [0, 0, 0])]
        };
        const groundCentered = this.groundCenteredViewState(next);
        this.updateViewState(groundCentered, true, updateViewport);
        if (!this.deck && groundCentered !== next) {
            this.pushViewStateToAppState();
        }
    }

    /** Returns the persisted camera state for this view. */
    getViewState(): CameraViewState {
        return this.viewSettings.cameraViewDataState.getValue(this._viewIndex);
    }

    /** Reads renderer-local motion without triggering persistence, tile loads or a redraw. */
    getLiveCameraState(): CameraViewState | undefined {
        return this.firstPersonSession ? undefined : this.cameraViewData(this.viewState);
    }

    /** Exposes gesture ownership without subscribing another consumer to every camera frame. */
    isCameraInteractionActive(): boolean {
        return this.isCameraInteracting;
    }

    /** Captures live camera motion and prevents a retired index from publishing late updates. */
    prepareForViewRemoval(): RenderViewCameraState {
        this.retiringForViewRemoval = true;
        this.cameraStatePushPending = false;
        this.cancelLiveCameraSyncScheduling();
        this.cancelViewportUpdateScheduling();
        const firstPerson = this.firstPersonSession?.viewState;
        const state: RenderViewCameraState = { camera: this.cameraViewData(this.viewState) };
        if (firstPerson) {
            state.firstPerson = {
                position: [firstPerson.longitude, firstPerson.latitude,
                firstPerson.position[2] - FIRST_PERSON_EYE_HEIGHT_METERS],
                bearing: firstPerson.bearing,
                pitch: firstPerson.pitch
            };
        }
        return state;
    }

    /** Restores the survivor's map pose and optional transient first-person inspection. */
    restoreCameraState(state: RenderViewCameraState): void {
        this.setViewFromState(state.camera);
        if (state.firstPerson) {
            this.enterFirstPersonView({ position: state.firstPerson.position, featureIds: [] });
            if (this.firstPersonSession) {
                this.updateFirstPersonViewState({
                    ...this.firstPersonSession.viewState,
                    bearing: state.firstPerson.bearing,
                    pitch: state.firstPerson.pitch
                });
            }
        }
    }

    /** Builds the native tile-selection rectangle from deck's horizon-clipped ground footprint. */
    computeViewport(): Viewport | undefined {
        if (this.firstPersonSession) {
            return this.firstPersonSession.coverageViewport;
        }
        const viewport = this.createWebMercatorViewport();
        if (!viewport) {
            return undefined;
        }
        const bounds = clippedGeographicBounds(viewport, this.viewState.longitude, 0.05);
        const nextViewport: Viewport = {
            ...bounds,
            camPosLon: this.viewState.longitude,
            camPosLat: this.viewState.latitude,
            // Keep tile-priority orientation consistent with the legacy viewport contract.
            orientation: -GeoMath.toRadians(this.viewState.bearing) + Math.PI * 0.5
        };
        const valid = Object.values(nextViewport).every(Number.isFinite);
        return valid ? nextViewport : undefined;
    }

    /** Starts a fixed-location, non-persisted first-person inspection at an exact feature point. */
    enterFirstPersonView(target: RenderNavigationTarget): void {
        if (!this.allowPitchAndBearing) {
            return;
        }
        const localTarget: NavigationAnchor = [
            normalizeLongitude(target.position[0]),
            target.position[1],
            target.position[2]
        ];
        const viewState = createFixedFirstPersonCameraState(localTarget, this.viewState.bearing);
        this.firstPersonSession = {
            viewState,
            coverageViewport: createFirstPersonCoverageViewport(localTarget, viewState.bearing)
        };
        this.firstPersonViewActive.next(true);
        this.picking.clearHoverPickingState();
        this.applyActiveDeckView();
        this.cancelViewportUpdateScheduling();
        this.updateViewport();
        this.tileOverlay.scheduleUpdate();
        this.extentOverlay.scheduleUpdate();
        this.searchOverlay.scheduleUpdate();
        this.requestRender("Enter first-person view");
    }

    /** Restores the unchanged persisted MapView camera after ephemeral first-person inspection. */
    exitFirstPersonView(): void {
        if (!this.firstPersonSession) {
            return;
        }
        this.firstPersonSession = null;
        this.firstPersonViewActive.next(false);
        this.picking.clearHoverPickingState();
        this.applyActiveDeckView();
        this.cancelViewportUpdateScheduling();
        this.updateViewport();
        this.updateBackgroundLayer();
        this.tileOverlay.scheduleUpdate();
        this.extentOverlay.scheduleUpdate();
        this.searchOverlay.scheduleUpdate();
        this.requestRender("Exit first-person view");
    }

    /** Returns whether this renderer is currently using its ephemeral first-person camera. */
    isFirstPersonViewActive(): boolean {
        return this.firstPersonViewActive.getValue();
    }

    /** Pans toward the top of the current view. */
    moveUp(): void {
        if (this.firstPersonSession) {
            return;
        }
        this.applyPan(0, 1);
    }

    /** Pans toward the bottom of the current view. */
    moveDown(): void {
        if (this.firstPersonSession) {
            return;
        }
        this.applyPan(0, -1);
    }

    /** Pans toward the left side of the current view. */
    moveLeft(): void {
        if (this.firstPersonSession) {
            return;
        }
        this.applyPan(-1, 0);
    }

    /** Pans toward the right side of the current view. */
    moveRight(): void {
        if (this.firstPersonSession) {
            return;
        }
        this.applyPan(1, 0);
    }

    /** Zooms in by the user-configured zoom step and persists the result to app state. */
    zoomIn(): void {
        if (this.firstPersonSession) {
            return;
        }
        this.viewSettings.focusedView = this._viewIndex;
        this.applyAnchoredMapViewState({
            ...this.viewState,
            zoom: this.viewState.zoom + this.viewSettings.mapZoomStep
        });
    }

    /** Zooms out by the user-configured zoom step and persists the result to app state. */
    zoomOut(): void {
        if (this.firstPersonSession) {
            return;
        }
        this.viewSettings.focusedView = this._viewIndex;
        this.applyAnchoredMapViewState({
            ...this.viewState,
            zoom: this.viewState.zoom - this.viewSettings.mapZoomStep
        });
    }

    /** Resets pitch and bearing while preserving the current center and zoom. */
    resetOrientation(): void {
        this.viewSettings.focusedView = this._viewIndex;
        if (this.firstPersonSession) {
            this.updateFirstPersonViewState({
                ...this.firstPersonSession.viewState,
                pitch: 0,
                bearing: 0
            });
            return;
        }
        this.applyAnchoredMapViewState({
            ...this.viewState,
            pitch: 0,
            bearing: 0
        });
    }

    /** Pushes the currently visible viewport rectangle back into `MapViewService`. */
    protected updateViewport(): void {
        if (this.retiringForViewRemoval) {
            return;
        }
        const viewport = this.computeViewport();
        if (!viewport) {
            return;
        }
        this.mapViewState.setViewport(
            this._viewIndex,
            viewport,
            zoomToAltitude(this.viewState.zoom, 0, this.getViewportHeightPixels()),
            metersPerPixelAtZoom(
                this.viewState.zoom,
                this.viewState.latitude
            )
        );
    }

    /** Coalesces camera-driven native tile-footprint updates to one operation per frame. */
    private scheduleViewportUpdate(): void {
        if (this.viewportUpdateRaf !== null) {
            return;
        }
        this.viewportUpdateRaf = window.requestAnimationFrame(() => {
            this.viewportUpdateRaf = null;
            this.updateMapScale();
            this.updateViewport();
        });
    }

    /** Cancels a pending camera-driven tile-footprint update. */
    private cancelViewportUpdateScheduling(): void {
        if (this.viewportUpdateRaf === null) {
            return;
        }
        window.cancelAnimationFrame(this.viewportUpdateRaf);
        this.viewportUpdateRaf = null;
    }

    /** Keeps Deck's screen target aligned without scheduling a nested redraw during rendering. */
    private updateContactShadingTarget(): void {
        if (!this.deck) {
            return;
        }
        const target = this.contactShadingEnabled
            ? this.contactShading?.prepare() ?? null
            : null;
        if (this.deck.props._framebuffer !== target) {
            this.deck.props._framebuffer = target;
        }
    }

    /**
     * Installs every subscription that keeps the renderer synchronized with app state, search, and tile data.
     * Most subscriptions only schedule overlay work so rapid bursts collapse into one frame.
     */
    private setupSubscriptions(): void {
        this.subscriptions.push(this.viewSettings.mapSymbolScaleState.pipe(distinctUntilChanged()).subscribe(factor => {
            this.mapSymbolScale.setScale(factor);
            this.interactionOutline.symbolScale = factor;
            this.tileOverlay.scheduleUpdate();
            this.updateNavigationPivotOverlay();
            this.requestRender("Map symbol scale changed");
        }));
        this.subscriptions.push(combineLatest([
            this.inspectionSelection.geometryPreview,
            this.inspectionSelection.hoverIdsTopic,
            this.stateService.observe(() => this.viewSettings.showOccludedVerticesState.getValue(this._viewIndex))
        ]).subscribe(([geometry, hovered, seeThrough]) => {
            if (this.gpu.scene && this.gpu.scene.showOccludedVertices !== seeThrough) {
                this.gpu.scene.showOccludedVertices = seeThrough;
                this.requestRender("Vertex occlusion changed");
            }
            const vertex = hovered[0]?.vertexPosition;
            const positions = geometry?.length ? geometry : vertex && new Float64Array(vertex);
            if (!positions) {
                this.layerRegistry.remove(VERTEX_HOVER_LAYER_ID);
                return;
            }
            const layer = vertexHoverLayer(positions, !geometry?.length, this.sceneMode === SceneMode.SCENE2D, seeThrough);
            this.layerRegistry.upsert(VERTEX_HOVER_LAYER_ID, layer, 10000);
        }));

        this.subscriptions.push(this.viewSettings.viewScaleState.subscribe(this.viewId, () => this.updateMapScale()));
        this.subscriptions.push(this.mapViewState.drawingChanged.subscribe(() => {
            this.updateDrawingInteraction(); this.updateDrawingHandles();
        }));
        this.updateDrawingInteraction();
        this.subscriptions.push(this.mapViewState.clearLocationHighlightTopic.subscribe(index => {
            if (index === this._viewIndex) {
                this.locationOverlay.stopLocationAreaHighlight();
                this.locationOverlay.stopLocationLabel();
            }
        }));
        this.subscriptions.push(this.stateService.stateApplied.subscribe(() => {
            this.locationOverlay.stopLocationAreaHighlight();
            this.locationOverlay.stopLocationLabel();
        }));
        this.subscriptions.push(this.mapViewState.moveToLocationAreaTopic.subscribe(({ targetView, area }) => {
            if (targetView === this._viewIndex) this.moveToLocationArea(area);
        }));
        this.subscriptions.push(this.locationState.locationPolicyChanges.subscribe(() => {
            this.locationOverlay.setBoundariesEnabled(this.locationState.locationBoundariesEnabled);
            if (!this.locationState.locationSearchEnabled) this.locationOverlay.stopLocationLabel();
        }));
        this.subscriptions.push(
            this.viewSettings.cameraViewDataState
                .pipe(this._viewIndex, distinctUntilChanged())
                .subscribe(cameraViewData => {
                    if (this.ignoreNextCamAppStateUpdate) {
                        this.ignoreNextCamAppStateUpdate = false;
                        return;
                    }
                    this.setViewFromState(cameraViewData);
                })
        );

        this.subscriptions.push(
            this.mapViewState.liveCameraViewStateTopic.subscribe(update => {
                if (update.targetView !== this._viewIndex) {
                    return;
                }
                // Live split-view motion stays in Deck. The settled AppState update
                // owns tile coverage, persistence, URL state, and Angular UI work.
                this.applyCameraViewState(update.cameraViewData, false);
            })
        );

        this.subscriptions.push(
            this.mapViewState.presentationCameraViewStateTopic.subscribe(update => {
                if (update.targetView !== this._viewIndex) {
                    return;
                }
                this.applyCameraViewState(update.cameraViewData, true);
            })
        );

        this.subscriptions.push(merge(
            this.viewSettings.backgroundState.pipe(this._viewIndex),
            this.viewSettings.mode2dState.pipe(this._viewIndex),
            this.configService.config$
        ).subscribe(() => this.updateBackgroundLayer()));

        this.subscriptions.push(
            this.viewSettings.mapZoomStepState.pipe(distinctUntilChanged()).subscribe(() => {
                if (!this.deck || this.firstPersonSession) {
                    return;
                }
                this.deck.setProps({
                    views: this.createMapDeckView(this.createDeckControllerOptions()),
                    controller: false
                });
            })
        );

        this.subscriptions.push(
            this.viewSettings.contactShadingEnabledState
                .pipe(distinctUntilChanged())
                .subscribe(enabled => {
                    this.contactShadingEnabled = enabled;
                    this.updateContactShadingTarget();
                    this.requestRender("Contact shading setting changed");
                })
        );

        this.subscriptions.push(
            this.stateService.observe(() => [this.coordinatesService.state.markerState.value, this.coordinatesService.state.markedPositionState.value], deepEquals).subscribe(() => {
                this.updateLocationMarkerOverlay();
            })
        );

        const gridPaint = this.stateService.observe(() => [
            this.viewSettings.viewTileGridColorState.getValue(this.viewId),
            this.viewSettings.viewTileGridOpacityState.getValue(this.viewId)
        ] as const, deepEquals);
        this.subscriptions.push(merge(
            this.viewSettings.viewTileBordersState.pipe(this._viewIndex, distinctUntilChanged()),
            this.viewSettings.viewTileGridModeState.pipe(this._viewIndex, distinctUntilChanged()),
            this.viewSettings.viewTileGridLevelState.pipe(this._viewIndex, distinctUntilChanged()),
            this.viewSettings.viewTileGridAutoLevelState.pipe(this._viewIndex, distinctUntilChanged()),
            gridPaint,
            this.layerState.layerVisibilityState.pipe(this._viewIndex),
            this.layerState.layerZoomLevelState.pipe(this._viewIndex),
            this.mapInfo.maps$
        ).subscribe(() => this.tileOverlay.scheduleUpdate()));
        this.subscriptions.push(
            this.mapInfo.dataSourceInfoChanged.subscribe(mapIds => this.extentOverlay.invalidateMaps(mapIds)),
            merge(this.mapInfo.layerStateChanged, this.mapViewState.viewStateChanged, this.mapInfo.maps$,
                gridPaint).subscribe(() => this.extentOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.layerController.occupancyChanged.subscribe(() =>
                this.tileOverlay.scheduleDataRefresh(this.viewSettings.viewTileBordersState.getValue(this._viewIndex))
            )
        );
        this.subscriptions.push(
            this.featureSearchService.progress.subscribe(() => this.searchOverlay.scheduleDataRefresh())
        );

        this.subscriptions.push(
            this.mapViewState.moveToWgs84PositionTopic.subscribe(value => {
                if (value.targetView !== this._viewIndex) {
                    return;
                }
                this.locationOverlay.stopLocationAreaHighlight();
                this.locationOverlay.stopLocationLabel();
                this.canvasLayout.prepareForNavigation();
                // Deck aims at a coordinate on the target plane. Elevating only the
                // camera leaves the ground under a tall landmark at screen centre.
                const feature = "viewingDistance" in value;
                const alt = feature ? value.viewingDistance : value.z ?? zoomToAltitude(this.viewState.zoom, value.y, this.getViewportHeightPixels());
                const elevation = feature && !this.useOrthographicProjection ? value.targetHeight : 0;
                this.viewSettings.setView(
                    this._viewIndex,
                    Cartographic.fromDegrees(value.x, value.y, alt),
                    this.viewSettings.getCameraOrientation(this._viewIndex),
                    [0, 0, elevation]
                );
            })
        );

        this.subscriptions.push(
            this.mapViewState.showLocationLabelTopic.subscribe(value => {
                if (value.targetView !== this._viewIndex) {
                    return;
                }
                this.startLocationLabel(value);
            })
        );

        this.subscriptions.push(
            this.mapViewState.moveToRectangleTopic.subscribe(value => {
                if (value.targetView !== this._viewIndex) {
                    return;
                }
                this.locationOverlay.stopLocationAreaHighlight();
                this.locationOverlay.stopLocationLabel();
                this.canvasLayout.prepareForNavigation();
                this.exitFirstPersonView();
                const rect = this.getCanvasClientRect();
                const fitted = fitLocationArea(value.rectangle, this.viewState, rect.width, rect.height, this.useOrthographicProjection, this.allowPitchAndBearing ? value.heightBounds : undefined);
                if (!fitted) return;
                this.clearNavigationPivots();
                this.updateViewState({...this.viewState, ...fitted}, true, true);
                this.pushViewStateToAppState();
                this.locationOverlay.startJumpAreaHighlight(value.rectangle);
            })
        );

        this.subscriptions.push(
            this.menuService.tileOutline.subscribe(payload => {
                this.updateTileOutlineLayer(payload);
            })
        );

        this.updateLocationMarkerOverlay();
        this.tileOverlay.scheduleUpdate();
        this.extentOverlay.scheduleUpdate();
        this.searchOverlay.scheduleUpdate();
    }

    /** Dispatches controlled camera updates to the active map or first-person state model. */
    private onDeckViewStateChange(
        rawViewState: DeckCameraState | DeckFirstPersonCameraState,
        interactionState?: InteractionState
    ): void {
        if (this.suppressDeckViewStateEvent) {
            return;
        }
        if (this.firstPersonSession) {
            this.noteCameraInteraction(interactionState);
            this.updateFirstPersonViewState(rawViewState as DeckFirstPersonCameraState);
            return;
        }
        if (this.viewSettings.focusedView !== this._viewIndex) {
            this.viewSettings.focusedView = this._viewIndex;
        }
        this.noteCameraInteraction(interactionState);
        // Deck is wired in controlled mode (`viewState` prop). User interactions only
        // take effect if we feed the updated camera state back via `setProps`.
        this.updateViewState(rawViewState as DeckCameraState, true, true);
        this.scheduleViewStatePush();
    }

    /** Tracks whether the camera is actively moving so hover picking can be suspended. */
    private onInteractionStateChange(interactionState: InteractionState): void {
        const wasCameraInteracting = this.isCameraInteracting;
        this.noteCameraInteraction(interactionState);
        this.targetNavigationAdapter.handleInteractionState(interactionState);
        if (wasCameraInteracting && !this.isCameraInteracting) {
            this.flushPendingViewStatePush();
            this.scheduleViewportUpdate();
            this.tileOverlay.scheduleUpdate();
            this.extentOverlay.scheduleUpdate();
            this.searchOverlay.scheduleUpdate();
        }
    }

    /** Displays only the live hover or actively locked feature pivot. */
    private updateNavigationPivotOverlay(): void {
        const target = this.activeTarget ?? this.hoverTarget;
        // An original vertex already marks its own position. Keep the physical pivot
        // for navigation and show the reticle again when the user starts an orbit.
        const vertexHover = !this.activeTarget && this.picking.hoveredFeatureIds.value[0]?.vertexPosition;
        if (this.drawingCursor || !this.allowPitchAndBearing || this.firstPersonSession || !target || vertexHover) {
            this.navigationTargetOverlay?.clear();
            return;
        }
        const viewport = this.createWebMercatorViewport();
        if (!viewport) {
            this.navigationTargetOverlay?.clear();
            return;
        }
        this.navigationTargetOverlay?.update(
            target,
            viewport,
            this.activeTarget ? "active" : "hover",
            this.viewSettings.mapSymbolScaleState.value
        );
    }

    /** Clears all transient navigation-pivot phases and removes their shared overlay. */
    private clearNavigationPivots(): void {
        this.picking.releaseWheelAnchor();
        this.targetNavigationAdapter.reset(false);
        this.hoverTarget = null;
        this.activeTarget = null;
        this.retainedTarget = null;
        this.updateNavigationPivotOverlay();
    }

    /** Replaces the current hover candidate and refreshes the shared pivot overlay. */
    private setHoverNavigationPivot(target: NavigationVisualTarget | null): void {
        this.hoverTarget = target;
        this.updateNavigationPivotOverlay();
    }

    /** Resolve at the pointer or the center for pointerless commands. */
    private resolveControllerNavigationTarget(
        context: Readonly<InteractionTargetContext<WebMercatorViewport>>
    ): NavigationVisualTarget | null {
        const screenPosition: [number, number] = context.screenPosition
            ? [...context.screenPosition]
            : [context.viewport.width / 2, context.viewport.height / 2];
        return this.picking.controllerTarget(context, screenPosition);
    }

    /** Tracks the frozen gesture pivot and retains successful targets for pointerless commands. */
    private onControllerNavigationTargetChange(
        target: NavigationVisualTarget,
        active: boolean
    ): void {
        const acquired: NavigationVisualTarget = {...target, position: [...target.position]};
        this.activeTarget = active ? acquired : null;
        this.retainedTarget = acquired;
        this.hoverTarget = !active && this.picking.pointerInside ? acquired : null;
        this.updateNavigationPivotOverlay();
    }

    /** Suspends hover readbacks during camera motion and resumes at the latest cursor position. */
    private noteCameraInteraction(interactionState: InteractionState | undefined): void {
        if (!interactionState) {
            return;
        }
        const cameraInteracting = Boolean(
            interactionState.isDragging
            || interactionState.isPanning
            || interactionState.isRotating
            || interactionState.isZooming
            || interactionState.inTransition
            || interactionState.interactionTargetPosition
        );
        if (cameraInteracting !== this.isCameraInteracting) {
            this.isCameraInteracting = cameraInteracting;
            this.layerController.setCameraInteracting(cameraInteracting);
            this.picking.setCameraInteracting(cameraInteracting);
        }
    }

    /** Records pointer coordinates immediately and queues only the newest hover sample. */
    private onCanvasPointerMove(event: PointerEvent): void {
        const position = { x: event.offsetX, y: event.offsetY };
        if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
            return;
        }
        if (!environment.visualizationOnly) {
            // First-person surface coordinates require a geometry pick. That navigation mode is
            // intentionally left to its controller instead of adding a second hover readback.
            const cartographic = this.firstPersonSession
                ? undefined
                : this.pickCartographic(position);
            const serial=++this.drawingMoveSerial;
            void this.drawingPosition(position.x,position.y,false,undefined,point=>{
                if(serial===this.drawingMoveSerial)this.mapViewState.drawingInput?.move(this.viewId,point,event.shiftKey);
            }).catch(error=>this.drawingAcquisitionError(error));
            // This viewer owns hover scheduling and disables Deck's built-in tooltip path.
            // A native canvas title identifies coverage without another GPU readback.
            if (event.currentTarget instanceof HTMLCanvasElement) {
                event.currentTarget.title = cartographic && !event.buttons && !this.hoveredFeatureIds.value.length
                    ? this.extentOverlay.label(cartographic.lon, cartographic.lat) ?? "" : "";
            }
            if (cartographic) {
                this.coordinatesService.mouseMoveCoordinates.next(
                    Cartographic.fromDegrees(cartographic.lon, cartographic.lat, cartographic.alt)
                );
            }
        }
        this.picking.pointerMove(position, event.buttons);
    }

    /** Handles primary-click drill inspection, marker placement, and background deselection. */
    private async onClick(info: PickingInfo, event: DeckGestureEventLike): Promise<void> {
        if (this.drawingClickConsumed) return;
        if (environment.visualizationOnly) {
            return;
        }
        const srcEvent = event?.srcEvent;
        if (srcEvent && Number.isInteger(srcEvent.button) && srcEvent.button !== 0) {
            return;
        }
        // Pointerdown owns focus. A delayed Deck click must not reclaim a former view.
        if(this.viewSettings.focusedView!==this._viewIndex)return;
        // A background click also supersedes a foreign locate still in flight.
        const pickSerial = ++this.clickPickSerial;
        if (!info || !Number.isFinite(info.x) || !Number.isFinite(info.y)) {
            this.inspectionState.unsetUnlockedSelections();
            this.menuService.tileOutline.next(null);
            return;
        }

        const screenPosition={x:info.x,y:info.y};
        const drawing=this.mapViewState.drawingInput?.configuration(this.viewId);
        // Placement belongs to native pointerup. Deck may deliver a deferred click
        // after Pause/Resume; replaying it here would add an extra position.
        if(!srcEvent?.ctrlKey&&drawing?.placing)return;
        const deck = this.deck;
        // Selection arrays can change in place while foreign identity is being
        // resolved. Observe publication rather than comparing array identities.
        let selectionChanged: boolean;
        const guard = this.inspectionState.state.selectionState.subscribe(() => {
            selectionChanged = true;
        });
        selectionChanged = false;
        let picked: Awaited<ReturnType<DeckPicking["click"]>>;
        try {
            picked = await this.picking.click(info, srcEvent?.pointerType);
        } finally {
            guard.unsubscribe();
        }
        const currentDrawing=this.mapViewState.drawingInput?.configuration(this.viewId);
        if (deck !== this.deck || pickSerial !== this.clickPickSerial || selectionChanged ||
            drawing?.epoch!==currentDrawing?.epoch || drawing?.active!==currentDrawing?.active || drawing?.placing!==currentDrawing?.placing) return;
        const {featureIds, markerPosition: featurePosition} = picked;
        // Segment editing uses the actual drawing-surface hit. Vector picks can
        // identify a feature without providing a navigation-marker anchor.
        const drawingPickPosition=featurePosition?featurePosition as DrawingPosition:undefined;
        if(await this.mapViewState.drawingInput?.select?.(this.viewId,featureIds,drawingPickPosition)) return;
        const markerPosition = this.coordinatesService.state.marker ? featurePosition : null;
        const cartographic = markerPosition
            ? { lon: markerPosition[0], lat: markerPosition[1], alt: markerPosition[2] }
            : this.pickCartographic(screenPosition);
        if (cartographic) {
            this.coordinatesService.mouseClickCoordinates.next(
                Cartographic.fromDegrees(cartographic.lon, cartographic.lat, cartographic.alt)
            );
        }

        if (!featureIds.length) {
            const extent = cartographic ? this.extentOverlay.hit(cartographic.lon, cartographic.lat) : null;
            if (extent) {
                this.mapViewState.moveToRectangleTopic.next({targetView: this._viewIndex, rectangle: extent});
                return;
            }
            this.inspectionState.unsetUnlockedSelections();
            this.menuService.tileOutline.next(null);
            return;
        }

        this.inspectionSelection.inspectFeatureIds(featureIds, !!srcEvent?.ctrlKey, this.viewId);
    }

    /** Applies a sanitized camera state to deck and optionally refreshes viewport-dependent overlays. */
    private updateViewState(nextState: DeckCameraState, setDeckProps: boolean, updateViewport: boolean): void {
        const sanitized = sanitizeViewState(nextState, this.viewState, this.allowPitchAndBearing);
        const cameraChanged =
            sanitized.longitude !== this.viewState.longitude
            || sanitized.latitude !== this.viewState.latitude
            || sanitized.zoom !== this.viewState.zoom
            || sanitized.pitch !== this.viewState.pitch
            || sanitized.bearing !== this.viewState.bearing
            || sanitized.position.some((value, index) =>
                value !== this.viewState.position[index]);
        this.viewState = sanitized;
        if (cameraChanged) {
            this.picking.cameraChanged();
        }
        if (cameraChanged && this.activeTarget) {
            this.updateNavigationPivotOverlay();
        }
        if (this.deck && setDeckProps) {
            const wasSuppressingViewStateEvents = this.suppressDeckViewStateEvent;
            this.suppressDeckViewStateEvent = true;
            this.deck.setProps({ viewState: sanitized });
            this.suppressDeckViewStateEvent = wasSuppressingViewStateEvents;
        }
        if (updateViewport) {
            this.updateBackgroundLayer();
            this.scheduleViewportUpdate();
            this.tileOverlay.scheduleUpdate();
            this.extentOverlay.scheduleUpdate();
            this.searchOverlay.scheduleUpdate();
        }
    }

    /** Swaps the view/controller pair on the existing Deck instance without rebuilding scene layers. */
    private applyActiveDeckView(): void {
        if (!this.deck) {
            return;
        }
        const wasSuppressingViewStateEvents = this.suppressDeckViewStateEvent;
        this.suppressDeckViewStateEvent = true;
        // deck.gl does not finalize an existing controller when the view keeps the
        // same id but changes controller class. Install the target view once without
        // a controller and under a transient id so ViewManager removes the old event
        // handlers before attaching the new controller in a second update.
        if (this.firstPersonSession) {
            this.deck.setProps({
                views: this.createFirstPersonDeckView(undefined, "-controller-detach"),
                viewState: this.firstPersonSession.viewState,
                controller: false
            });
            this.deck.setProps({
                views: this.createFirstPersonDeckView(this.createFirstPersonControllerOptions()),
                controller: false
            });
        } else {
            this.deck.setProps({
                views: this.createMapDeckView(undefined, "-controller-detach"),
                viewState: this.viewState,
                controller: false
            });
            this.deck.setProps({
                views: this.createMapDeckView(this.createDeckControllerOptions()),
                controller: false
            });
        }
        this.suppressDeckViewStateEvent = wasSuppressingViewStateEvents;
    }

    /** Accepts only look direction changes from the fixed-location first-person controller. */
    private updateFirstPersonViewState(rawViewState: DeckFirstPersonCameraState): void {
        const session = this.firstPersonSession;
        if (!session) {
            return;
        }
        session.viewState = updateFixedFirstPersonLook(session.viewState, rawViewState);
        if (this.deck) {
            const wasSuppressingViewStateEvents = this.suppressDeckViewStateEvent;
            this.suppressDeckViewStateEvent = true;
            this.deck.setProps({ viewState: session.viewState });
            this.suppressDeckViewStateEvent = wasSuppressingViewStateEvents;
        }
        this.requestRender("First-person look");
    }

    /** Persists the current controlled deck view state back into `AppStateService`. */
    private pushViewStateToAppState(): void {
        if (this.retiringForViewRemoval) {
            return;
        }
        const groundCentered = this.groundCenteredViewState(this.viewState);
        if (!this.isCameraInteracting && groundCentered !== this.viewState) {
            this.updateViewState(groundCentered, true, true);
        }
        const cameraViewData = this.cameraViewData(groundCentered);
        this.ignoreNextCamAppStateUpdate = true;
        this.viewSettings.setView(
            this._viewIndex,
            Cartographic.fromDegrees(
                cameraViewData.destination.lon,
                cameraViewData.destination.lat,
                cameraViewData.destination.alt
            ),
            cameraViewData.orientation,
            cameraViewData.position
        );
    }

    /** Keeps renderer-local camera motion hot and persists only settled state. */
    private scheduleViewStatePush(): void {
        if (this.retiringForViewRemoval) {
            return;
        }
        if (!this.isCameraInteracting) {
            this.flushPendingViewStatePush(true);
            return;
        }
        this.cameraStatePushPending = true;
        if (!this.liveCameraSyncEnabled() || this.liveCameraSyncRaf !== null) {
            return;
        }
        this.liveCameraSyncRaf = window.requestAnimationFrame(() => {
            this.liveCameraSyncRaf = null;
            if (!this.isCameraInteracting || !this.liveCameraSyncEnabled()) {
                return;
            }
            const groundCentered = this.groundCenteredViewState(this.viewState);
            this.mapViewState.publishLiveCameraViewState(
                this._viewIndex,
                this.cameraViewData(groundCentered)
            );
        });
    }

    /** Publishes the newest local camera state after interaction settles. */
    private flushPendingViewStatePush(force = false): void {
        this.cancelLiveCameraSyncScheduling();
        if (!force && !this.cameraStatePushPending) {
            return;
        }
        this.cameraStatePushPending = false;
        this.pushViewStateToAppState();
    }

    /** Cancels a renderer-local camera preview that has not reached the next frame yet. */
    private cancelLiveCameraSyncScheduling(): void {
        if (this.liveCameraSyncRaf === null) {
            return;
        }
        window.cancelAnimationFrame(this.liveCameraSyncRaf);
        this.liveCameraSyncRaf = null;
    }

    /** Retains renderer-local live camera motion only when another view consumes it. */
    private liveCameraSyncEnabled(): boolean {
        return this.viewSettings.numViews > 1 &&
            (this.viewSettings.viewSync.includes(VIEW_SYNC_POSITION) ||
                this.viewSettings.viewSync.includes(VIEW_SYNC_MOVEMENT));
    }

    /** Converts one Deck camera pose into the renderer-neutral synchronization model. */
    private cameraViewData(state: DeckCameraState): CameraViewState {
        return {
            destination: {
                lon: state.longitude,
                lat: state.latitude,
                alt: zoomToAltitude(state.zoom, state.latitude, this.getViewportHeightPixels())
            },
            orientation: {
                heading: GeoMath.toRadians(state.bearing),
                pitch: GeoMath.toRadians(state.pitch - 90),
                roll: 0
            },
            position: [...state.position]
        };
    }

    /** Builds the deck controller options from the current view mode and persisted zoom-speed preference. */
    private createDeckControllerOptions(): DeckProps<DeckView>["controller"] {
        const zoomStep = this.viewSettings.mapZoomStep;
        const scrollZoomSpeed = DeckMapView.DEFAULT_DECK_SCROLL_ZOOM_SPEED * zoomStep / DEFAULT_MAP_ZOOM_STEP;
        const keyboardZoomSpeed = Math.pow(2, zoomStep);
        if (!this.allowPitchAndBearing) {
            return {
                dragRotate: false,
                touchRotate: false,
                keyboard: false,
                scrollZoom: { speed: scrollZoomSpeed }
            };
        }
        return {
            type: MapController,
            inertia: false,
            keyboard: { zoomSpeed: keyboardZoomSpeed },
            scrollZoom: { speed: scrollZoomSpeed },
            _targetNavigation: true,
            getInteractionTarget: (context: Readonly<InteractionTargetContext<WebMercatorViewport>>) =>
                this.targetNavigationAdapter.resolveInteractionTarget(context)
        };
    }

    /** Disables all position-changing input while retaining pointer/touch look rotation. */
    private createFirstPersonControllerOptions(): DeckProps<DeckView>["controller"] {
        return {
            dragMode: "rotate",
            dragRotate: true,
            dragPan: false,
            scrollZoom: false,
            doubleClickZoom: false,
            touchZoom: false,
            touchRotate: true,
            keyboard: false,
            inertia: false
        };
    }

    /** Converts a settled target-relative camera into its equivalent ground-centered state. */
    private groundCenteredViewState(state: DeckCameraState): DeckCameraState {
        const size = this.canvasLayout.cssSize;
        return size
            ? viewStateWithGroundCenter(
                state,
                size.width,
                size.height,
                this.useOrthographicProjection
            )
            : state;
    }

    /** Creates a `WebMercatorViewport` for the current canvas and controlled deck camera state. */
    private createWebMercatorViewport(): WebMercatorViewport | undefined {
        const rect = this.getCanvasClientRect();
        const width = Math.max(1, Math.floor(rect.width));
        const height = Math.max(1, Math.floor(rect.height));
        if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
            return undefined;
        }
        return this.createWebMercatorViewportForSize(width, height);
    }

    /** Creates a deck viewport for explicit CSS dimensions and the current controlled camera. */
    private createWebMercatorViewportForSize(width: number, height: number): WebMercatorViewport | undefined {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
            return undefined;
        }
        return createDeckMapViewport(
            this.viewState,
            width,
            height,
            this.useOrthographicProjection
        );
    }
    /** Resolve the application's background choice before handing it to this canvas's owner. */
    private updateBackgroundLayer(): void {
        if (!this.deck) {
            this.background.destroy();
            return;
        }
        const config = this.configService.snapshot;
        const state = this.viewSettings.resolveBackgroundState(
            this._viewIndex, config.backgroundLayers, config.defaultBackgroundLayerId);
        this.background.update(
            config.backgroundLayers.find(layer => layer.id === state.layerId),
            state.opacity,
            this.viewSettings.mode2dState.getValue(this._viewIndex));
    }

    /** Supply current search values and view-local visibility decisions to the overlay owner. */
    private searchOverlayFrame(): DeckSearchOverlayFrame | null {
        if (!this.deck) return null;
        const viewIndex = this._viewIndex;
        return {
            layers: this.featureSearchService.getSearchResultOverlayLayers(viewIndex)
                .filter(layer => featureSearchVisibleInView(layer, viewIndex)),
            markerAtlas: () => this.featureSearchService.markerGraphics(),
            showsTile: (mapId, layerId, tileId) =>
                this.mapViewState.showsFeatureSearchTileInView(viewIndex, mapId, layerId, tileId),
            prefersHighFidelity: (tileId, maxVisibleTiles) =>
                this.mapViewState.prefersHighFidelityForSearchResultTile(viewIndex, tileId, maxVisibleTiles),
            densityTargetLevel: (maxVisibleLevel, maxVisibleTiles) =>
                this.mapViewState.searchResultDensityTargetLevel(viewIndex, maxVisibleLevel, maxVisibleTiles)
        };
    }

    /** Sample ground distance at the scale bar, clear of the mirrored navigation column. */
    private updateMapScale(): void {
        // A resize frame can run before Deck creates its view manager. The
        // initial scale subscription samples again when the device is ready.
        if (!this.deck?.isInitialized) return;
        const viewport = this.deck.getViewports()[0];
        if (!viewport || !this.viewSettings.viewScaleState.getValue(this.viewId) || this.firstPersonSession) {
            this.mapScale.set(undefined);
            return;
        }
        const mirrored = this.viewSettings.viewIds.length > 1 && this.viewSettings.viewIds[0] === this.viewId;
        const bounds=this.deckContainer?.getBoundingClientRect();
        const control=document.querySelector(`.view-ui-container[data-view-index="${this._viewIndex}"] .scene-mode-toggle`)?.getBoundingClientRect();
        const edge=bounds&&control?(mirrored?control.right-bounds.left:control.left-bounds.left):(mirrored?80:viewport.width-80);
        const x=Math.max(0,Math.min(viewport.width-100,mirrored?edge+15:edge-115));
        const y=bounds&&control?Math.min(viewport.height-1,control.bottom-bounds.top-6):viewport.height-10;
        const start = viewport.unproject([x, y], {targetZ: 0}), end = viewport.unproject([x + 100, y], {targetZ: 0});
        if ([...start, ...end].some(value => !Number.isFinite(value)) || Math.abs(start[1]) > 85.05113 || Math.abs(end[1]) > 85.05113) {
            this.mapScale.set(undefined);
            return;
        }
        // Deck unprojects into the visible world copy, which can extend past ±180°.
        // Normalize only the distance samples so the camera stays on that copy.
        const length = coreLib.drawingDistance(
            normalizeLongitude(start[0]), start[1], normalizeLongitude(end[0]), end[1]);
        if (!(length > 0)) return;
        const power = 10 ** Math.floor(Math.log10(length)), ratio = length / power;
        const meters = (ratio >= 5 ? 5 : ratio >= 2 ? 2 : 1) * power;
        this.mapScale.set({width: 100 * meters / length, meters});
    }

    // Canvas listeners can outlive the view manager during startup or disposal.
    // Deck asserts on getViewports() in either state.
    private drawingViewport() {
        return this.deck?.isInitialized ? this.deck.getViewports()[0] : undefined;
    }

    /** Drawing and hit testing use the same visible controls and projected grip anchors. */
    private visibleDrawingHandles() {
        const viewport = this.drawingViewport();
        const config = this.mapViewState.drawingInput?.configuration(this.viewId);
        const data: DrawingHandle[] = [];
        const grips: {handle: DrawingHandle; position: DrawingPosition}[] = [];
        if (viewport && config) for (const handle of config.handles) {
            const position = this.drawingDisplayPosition(handle.position);
            const [x, y] = viewport.project(position as number[]);
            if (x < 0 || y < 0 || x > viewport.width || y > viewport.height) continue;
            data.push(handle);
            if (config.heightHandles && (!handle.kind || handle.kind === 'vertex' || handle.kind === 'annotation')) {
                const anchor = drawingHeightHandle(viewport, position);
                if (anchor) grips.push({handle, position: anchor});
            }
            if (data.length === 10000) break;
        }
        return {data, grips};
    }

    private drawingHandle(x: number, y: number): DrawingHandle | undefined {
        const viewport = this.drawingViewport();
        if (!viewport) return;
        const {data, grips} = this.visibleDrawingHandles();
        let best: DrawingHandle | undefined, distance = 10;
        const test = (handle: DrawingHandle, position: DrawingPosition, height = false) => {
            const pixel = viewport.project(position as number[]);
            const d = Math.hypot(pixel[0] - x, pixel[1] - y);
            if (d < distance) {
                best = height ? {...handle, kind: 'height'} : handle;
                distance = d;
            }
        };
        for (const handle of data) test(handle, this.drawingDisplayPosition(handle.position));
        for (const grip of grips) test(grip.handle, grip.position, true);
        return best;
    }
    private snappedDrawing?: GeometrySnapCandidate;
    /** One acquisition path governs eligible positions, line interiors and physical surfaces. */
    private drawingAcquisitionError(error:unknown):void{this.mapViewState.drawingInput?.diagnostic?.(String(error));}
    /** Hover coalesces; clicks and releases retain their own coordinates and source query. */
    private drawingPosition(x:number,y:number,accepted=false,handle?:DrawingHandle,apply?:(point:DrawingPosition|undefined)=>void):Promise<DrawingPosition|undefined>{
        const config = this.mapViewState.drawingInput?.configuration(this.viewId);
        // A visible handle can capture a click while the drawing tool is inactive.
        // Its release still needs to finish the selection, without a new snap query.
        if (!config || !(config.active || (accepted && config.capturing))) return Promise.resolve(undefined);
        const epoch = this.drawingAcquisitionEpoch, inputEpoch = config.epoch;
        const deck = this.deck;
        const camera = this.drawingViewport()?.viewProjectionMatrix.join(',');
        if (!camera) return Promise.resolve(undefined);
        const current=()=>epoch===this.drawingAcquisitionEpoch&&inputEpoch===this.mapViewState.drawingInput?.configuration(this.viewId)?.epoch&&
            deck === this.deck && camera === this.drawingViewport()?.viewProjectionMatrix.join(',');
        return this.drawingAcquisition.request(async()=>{
            if(!current())return undefined;
            const position=await this.acquireDrawingPosition(x,y,handle,current);
            if(!current())return undefined;
            apply?.(position);return position;
        },accepted);
    }
    private async acquireDrawingPosition(x:number,y:number,handle:DrawingHandle|undefined,current:()=>boolean):Promise<DrawingPosition|undefined>{
        const config=this.mapViewState.drawingInput?.configuration(this.viewId),deck=this.deck;
        if(!config?.active||!deck)return undefined;
        const viewport = this.drawingViewport();
        if (!viewport) return undefined;
        const hint=(message:string)=>this.mapViewState.drawingInput?.placementHint?.(message);
        if(config.heightDrag&&this.drawingHeightStart){
            const result=drawingHeightPosition(viewport,[x,y],this.drawingHeightStart,config.heightDrag);
            hint(result?'Adjusting vertex height':'Height axis unavailable — edit altitude in the vertex popover');return result;
        }
        const eligibleHandle=handle?!['curve','segment','height'].includes(handle.kind??'vertex'):config.snapEligible;
        let best:GeometrySnapCandidate|undefined;
        if(config.snap&&eligibleHandle&&this.gpu.scene){
            const result = await this.picking.pickGeometry([x,y], {
                radius: config.tolerance, flattenZ: !this.allowPitchAndBearing,
                previousKey: this.snappedDrawing?.key, current,
                accept: targets => !targets.some(target => {
                    const mapId = coreLib.parseMapPartitionKey(target.mapTileKey)[0];
                    return mapId === config.previewMapId || config.excludeEditedObject &&
                        mapId === config.excludeMapId && target.featureId?.split(':')[0] === config.excludeFeatureId;
                })
            });
            if (!current() || result.cancelled) return undefined;
            best = result.candidate;
            this.mapViewState.drawingInput?.diagnostic?.(result.limited ?
                'Snapping reached its geometry limit. Zoom closer or use the coordinate helper.' : '');
        }
        this.snappedDrawing=best;this.updateDrawingHandles();
        this.mapViewState.drawingInput?.snapTarget?.(best?best.key.endsWith(':cloud')?'Point cloud':best.key.endsWith(':surface')?'Surface':/:v\d+$/.test(best.key)?'Vertex':'Line':'');
        if(best){hint('Map geometry');return this.allowPitchAndBearing?best.position:[best.position[0],best.position[1]];}
        const height=this.allowPitchAndBearing?(handle?.position[2]??config.fallbackHeight):0;
        const point=viewport.unproject([x,y],{targetZ:height});
        const common=viewport.projectPosition(point);
        if(point.some(value=>!Number.isFinite(value))||Math.abs(point[1])>85.0511287798066||!closestVisibleProjectedSegmentPoint(viewport.pixelProjectionMatrix,common,common,[x,y])){hint('Position is outside the visible map');return undefined;}
        hint('');return[point[0],point[1],height];
    }
    private drawingDisplayPosition(position:DrawingPosition):DrawingPosition { return this.allowPitchAndBearing ? position : [position[0],position[1],0]; }
    private updateDrawingHandles(): void {
        const config = this.mapViewState.drawingInput?.configuration(this.viewId);
        const {data: handles, grips} = this.visibleDrawingHandles();
        const data = handles.map(handle => ({...handle, position: this.drawingDisplayPosition(handle.position)}));
        if (this.snappedDrawing) data.push({path:'snap',position:this.snappedDrawing.position});
        const guides: {path: DrawingPosition[]}[] = grips.map(({handle, position}) => ({path: [handle.position, position]}));
        // Preserve the same CSS-pixel size as the hit area at every pitch and elevation.
        const extensions = [new ScreenSpaceSizeExtension()];
        const arrow = {
            url: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M12 1 4 9H10V15H4L12 23 20 15H14V9H20Z" fill="#0877b8" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg>'),
            width: 24, height: 24
        };
        this.layerRegistry.upsert('drawing-height-handles', new IconLayer({
            id: 'drawing-height-handles', data: grips, getPosition: item => item.position,
            getIcon: () => arrow, getSize: 22, sizeUnits: 'pixels', billboard: true, extensions,
            pickable: false, parameters: {depthWriteEnabled: false}
        }), 4500);
        for (const handle of config?.handles ?? []) {
            if(handle.kind!=='curve'||!handle.endpoints)continue;
            const endpoint=handle.endpoints[Number(handle.path.split('/').at(-1))===0?0:1];
            guides.push({path:[this.drawingDisplayPosition(endpoint),this.drawingDisplayPosition(handle.position)]});
        }
        this.layerRegistry.upsert('drawing-guides', new PathLayer({id:'drawing-guides',data:guides,getPath:item=>item.path,getColor:[100,150,230,140],getWidth:1,widthUnits:'pixels',billboard:true,pickable:false}),4499);
        // A nine-pixel diamond is three times the bundled drawing line width;
        // hit testing retains a larger ten-pixel radius for comfortable selection.
        this.layerRegistry.upsert('drawing-segment-handles', new IconLayer({id:'drawing-segment-handles',data:data.filter(item=>item.kind==='segment'),
            getPosition:item=>item.position, getIcon:()=>({url:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M12 1 23 12 12 23 1 12Z" fill="white" stroke="#1e64e6" stroke-width="3"/></svg>'),width:24,height:24}),
            getSize:item=>item.focused?14:item.selected?12:9,sizeUnits:'pixels',billboard:true,extensions,pickable:false,parameters:{depthWriteEnabled:false}}),4500);
        this.layerRegistry.upsert('drawing-handles', new ScatterplotLayer({id: 'drawing-handles', data:data.filter(item=>item.kind!=='segment'), billboard:true, extensions,
            getPosition: (item: {position: DrawingPosition}) => item.position as [number, number, number],
            getRadius:item=>item.focused?8:item.selected?6:5, radiusUnits: 'pixels', getFillColor: item=>item.focused?[255,185,40,255]:item.selected?[30,100,230,255]:[255,255,255,255], getLineColor: [30,100,230,255],
            stroked: true, getLineWidth: 2, lineWidthUnits: 'pixels', pickable: false, parameters: {depthWriteEnabled: false}}), 4500);
    }

    /** Apply tool ownership immediately, including for a stationary pointer or late inspection pick. */
    private updateDrawingInteraction(): void {
        const config = this.mapViewState.drawingInput?.configuration(this.viewId);
        const cursor = config?.active ? config.cursor ?? 'crosshair' : undefined;
        if (!config?.capturing && this.drawingPointer !== undefined) {
            const id = this.drawingPointer, canvas = this.deck?.getCanvas();
            this.drawingPointer = undefined;
            this.drawingClickConsumed=true;this.drawingClickStart=undefined;this.drawingHeightStart=undefined;
            if (canvas?.hasPointerCapture(id)) canvas.releasePointerCapture(id);
        }
        if (cursor === this.drawingCursor) return;
        this.drawingCursor = cursor;
        ++this.clickPickSerial;
        if(!config?.capturing)this.drawingClickStart = undefined;
        this.snappedDrawing = undefined;
        this.picking.setToolCursor(cursor);
        this.updateNavigationPivotOverlay();
    }

    /** Resolve enabled readable layers at their effective display/discovery levels. */
    private spatialExtentFrame(): SpatialExtentFrame | null {
        const viewport = this.deck ? this.computeViewport() : null;
        if (!viewport) return null;
        const layers: SpatialExtentFrame["layers"] = [];
        for (const layer of this.mapInfo.mapgetLayers()) {
            if (!layer.info.canRead || !this.mapInfo.spatialExtentSettings(this._viewIndex, layer.mapId).showSpatialExtent ||
                !this.mapInfo.maps.getMapLayerVisibility(this._viewIndex, layer.mapId, layer.layerId)) continue;
            const level = layer.partitionKind === "object" ? layer.tileAssociationLevel :
                this.mapViewState.getEffectiveMapLayerLevel(this._viewIndex, layer.mapId, layer.layerId);
            if (level !== null && Number.isFinite(level)) layers.push({mapId: layer.mapId, layerId: layer.layerId,
                level, revision: this.mapInfo.mapMetadataGeneration(layer.mapId)});
        }
        return {viewport, layers};
    }

    /** Resolve visibility and configuration once at the renderer's application boundary. */
    private tileOverlayFrame(): DeckTileOverlayFrame | null {
        if (!this.deck || !this.viewSettings.viewTileBordersState.getValue(this._viewIndex)) return null;
        const viewport = this.computeViewport();
        if (!viewport) return null;
        const layers: Array<{mapId: string; layerId: string; level: number}> = [];
        for (const [mapId, map] of this.mapInfo.maps.maps) {
            for (const layer of map.allFeatureLayers()) {
                if (!this.mapInfo.maps.getMapLayerVisibility(this._viewIndex, mapId, layer.id)) continue;
                const level = this.mapViewState.getEffectiveMapLayerLevel(this._viewIndex, mapId, layer.id);
                if (Number.isFinite(level)) layers.push({mapId, layerId: layer.id, level: Math.max(0, Math.floor(level))});
            }
        }
        return {
            viewport, layers,
            mode: this.viewSettings.viewTileGridModeState.getValue(this._viewIndex),
            level: this.mapInfo.maps.getViewTileGridLevel(this._viewIndex),
            autoLevel: this.mapInfo.maps.getViewTileGridAutoLevel(this._viewIndex),
            lineColor: tileGridRgba(this.mapInfo.maps.getViewTileGridColor(this._viewIndex),
                this.mapInfo.maps.getViewTileGridOpacity(this._viewIndex)),
            symbolScale: this.viewSettings.mapSymbolScaleState.value,
            altitude: zoomToAltitude(this.viewState.zoom, 0, this.getViewportHeightPixels()),
            tileLimit: this.tileLimitPerView()
        };
    }

    /** Returns the per-view tile budget derived from the global load limit and split-view count. */
    private tileLimitPerView(): number {
        const viewCount = Math.max(1, this.viewSettings.numViews);
        return Math.max(1, Math.floor(this.viewSettings.tilesLoadLimit / viewCount));
    }

    /** Adds or removes the temporary tile-outline overlay created from context-menu interactions. */
    private updateTileOutlineLayer(payload: TileOutlinePayload | null): void {
        if (!payload) {
            this.tileOverlay.setOutline(null);
            return;
        }

        const coordinates = payload.rectangle?.coordinates;
        if (!coordinates) {
            this.tileOverlay.setOutline(null);
            return;
        }

        const data = rectangleOverlayData(
            GeoMath.toDegrees(coordinates.west),
            GeoMath.toDegrees(coordinates.south),
            GeoMath.toDegrees(coordinates.east),
            GeoMath.toDegrees(coordinates.north),
            toDeckColor(payload.rectangle["material"] as Color | undefined, [255, 105, 180, 51]),
            toDeckColor(payload.rectangle["outlineColor"] as Color | undefined, [255, 105, 180, 255]),
            Math.max(1, Number(payload.rectangle["outlineWidth"] ?? 3))
        );
        if (!data.length) {
            this.tileOverlay.setOutline(null);
            return;
        }

        this.tileOverlay.setOutline(data);
    }

    /** Project marker preferences into this canvas's location overlay. */
    private updateLocationMarkerOverlay(): void {
        const visible = !!this.deck && this.coordinatesService.state.markerState.getValue();
        this.locationOverlay.updateLocationMarkerOverlay(
            visible,
            this.coordinatesService.state.markedPositionState.getValue(),
            visible ? this.featureSearchService.markerGraphics() : "");
    }

    /** Labels can only be presented by a live canvas. */
    private startLocationLabel(value: {x: number; y: number; label: string}): void {
        if (this.deck) this.locationOverlay.startLocationLabel(value);
    }

    /** Fits a selected place independently of tile navigation, then publishes the settled camera. */
    private moveToLocationArea(area: LocationArea): void {
        if (!this.locationState.locationBoundariesEnabled) return;
        this.locationOverlay.stopLocationAreaHighlight();
        this.locationOverlay.stopLocationLabel();
        this.canvasLayout.prepareForNavigation();
        this.exitFirstPersonView();
        const rect = this.getCanvasClientRect();
        const fitted = fitLocationArea(area.rectangle, this.viewState, rect.width, rect.height, this.useOrthographicProjection);
        if (!fitted) return;
        this.clearNavigationPivots();
        this.updateViewState({ ...this.viewState, ...fitted, position: [0, 0, 0] }, true, true);
        this.pushViewStateToAppState();
        this.locationOverlay.startLocationAreaHighlight(area);
        const viewport = this.createWebMercatorViewport();
        const representative = area.representativePoint;
        const pixel = representative && viewport?.project([
            longitudeInNearestWorld(representative[0], this.viewState.longitude), representative[1], 0]);
        const anchor = representative && pixel && pixel.every(Number.isFinite)
            && pixel[0] >= 0 && pixel[0] <= rect.width && pixel[1] >= 0 && pixel[1] <= rect.height
            ? representative : [this.viewState.longitude, this.viewState.latitude];
        this.startLocationLabel({ x: anchor[0], y: anchor[1], label: area.label });
    }

    /** Returns the current viewport height in pixels, with DOM-based fallbacks during initialization. */
    private getViewportHeightPixels(): number {
        const canvasHeight = Number(this.deck?.getCanvas?.()?.clientHeight ?? 0);
        if (Number.isFinite(canvasHeight) && canvasHeight > 0) {
            return canvasHeight;
        }
        const containerHeight =
            Number((document.getElementById(this.canvasId) as HTMLDivElement | null)?.clientHeight ?? 0);
        if (Number.isFinite(containerHeight) && containerHeight > 0) {
            return containerHeight;
        }
        return DeckMapView.FALLBACK_VIEWPORT_HEIGHT_PX;
    }

    /** Resolves the center feature or center ground point for UI camera commands. */
    private commandNavigationAnchor(): {
        pivot: NavigationAnchor;
        pixel: [number, number];
        origin: NavigationTargetOrigin;
    } | null {
        const viewport = this.createWebMercatorViewport();
        if (!viewport) {
            return null;
        }
        if (this.retainedTarget) {
            const localPivot: NavigationAnchor = [
                longitudeInNearestWorld(this.retainedTarget.position[0], viewport.longitude),
                this.retainedTarget.position[1],
                this.retainedTarget.position[2]
            ];
            const projected = viewport.project(localPivot);
            if (isNavigationAnchorUsable(viewport, localPivot, true)) {
                return {
                    pivot: localPivot,
                    pixel: [projected[0], projected[1]],
                    origin: this.retainedTarget.origin ?? "unknown"
                };
            }
            this.retainedTarget = null;
        }
        const centerPixel: [number, number] = [viewport.width / 2, viewport.height / 2];
        const centerFeature = this.pickNavigationTarget({ x: centerPixel[0], y: centerPixel[1] });
        if (centerFeature) {
            this.onControllerNavigationTargetChange(centerFeature, false);
            return {
                pivot: centerFeature.position,
                pixel: centerPixel,
                origin: centerFeature.origin ?? "unknown"
            };
        }
        const groundPosition = viewport.unproject(centerPixel, { targetZ: 0 });
        if (groundPosition.length < 3 || !groundPosition.every(Number.isFinite)) {
            return null;
        }
        return {
            pivot: [groundPosition[0], groundPosition[1], groundPosition[2]],
            pixel: centerPixel,
            origin: "ground"
        };
    }

    /** Applies one map camera change while preserving the shared 3D anchor at a shifted pixel. */
    private applyAnchoredMapViewState(
        nextState: DeckCameraState,
        pixelOffset: [number, number] = [0, 0]
    ): void {
        const sanitizedNext = sanitizeViewState(nextState, this.viewState, this.allowPitchAndBearing);
        const anchor = this.commandNavigationAnchor();
        let anchoredState = sanitizedNext;
        if (anchor) {
            const viewport = this.createWebMercatorViewport();
            if (viewport) {
                const targetPixel: [number, number] = [
                    anchor.pixel[0] + pixelOffset[0],
                    anchor.pixel[1] + pixelOffset[1]
                ];
                anchoredState = this.isFeatureNavigationOrigin(anchor.origin)
                    ? viewStateKeepingNavigationAnchor(
                        this.viewState,
                        sanitizedNext,
                        anchor.pivot,
                        targetPixel,
                        viewport.width,
                        viewport.height,
                        this.useOrthographicProjection,
                        this.viewSettings.featureZoomClearanceMeters
                    )
                    : viewStateKeepingAnchor(
                        sanitizedNext,
                        anchor.pivot,
                        targetPixel,
                        viewport.width,
                        viewport.height,
                        this.useOrthographicProjection
                    );
            }
        }
        this.updateViewState(anchoredState, true, true);
        this.pushViewStateToAppState();
    }

    /** Returns whether a semantic target is an actual rendered feature rather than ground. */
    private isFeatureNavigationOrigin(origin: NavigationTargetOrigin | undefined): boolean {
        return origin === "feature";
    }

    /** Samples the current feature clearance once when deck.gl acquires a target session. */
    private minimumTargetDistanceForOrigin(
        origin: NavigationTargetOrigin | undefined
    ): number | undefined {
        if (!this.isFeatureNavigationOrigin(origin)) {
            return undefined;
        }
        const clearance = this.viewSettings.featureZoomClearanceMeters;
        return clearance > 0 ? clearance : undefined;
    }

    /** Moves the camera parallel to the map plane in view-local screen space. */
    private applyPan(xFactor: number, yFactor: number): void {
        this.viewSettings.focusedView = this._viewIndex;
        const pixelOffset: [number, number] = [
            -xFactor * DeckMapView.NAVIGATION_COMMAND_STEP_PX,
            yFactor * DeckMapView.NAVIGATION_COMMAND_STEP_PX
        ];
        if (this.useOrthographicProjection) {
            this.applyAnchoredMapViewState(this.viewState, pixelOffset);
            return;
        }

        const viewport = this.createWebMercatorViewport();
        if (!viewport) {
            return;
        }
        const next = planarPanViewState(viewport, pixelOffset);
        if (!next) {
            return;
        }
        this.updateViewState({
            ...this.viewState,
            ...next,
            position: [...next.position]
        }, true, true);
        this.pushViewStateToAppState();
    }

    /** RAF tick loop used by compass updates and temporary overlay animations. */
    private tick = () => {
        for (const cb of this.tickCallbacks) {
            cb();
        }
        if (this.tickCallbacks.size === 0) {
            this.tickHandle = null;
            return;
        }
        this.tickHandle = requestAnimationFrame(this.tick);
    };

    /** Stops the shared RAF tick loop if it is currently running. */
    private stopTickLoop(): void {
        if (this.tickHandle === null) {
            return;
        }
        cancelAnimationFrame(this.tickHandle);
        this.tickHandle = null;
    }
}
