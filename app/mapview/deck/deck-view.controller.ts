import {ScatterplotLayer, PathLayer, IconLayer} from '@deck.gl/layers';
import {drawingSnapCandidate, drawingHeightHandle, drawingHeightPosition, drawingMeshPosition, type DrawingSnapCandidate, type DrawingSnapPart} from './deck-drawing.util';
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
import { DeckBackground } from "./deck-background.presentation";
import { DeckLocationOverlay } from "./deck-location-overlay.presentation";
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
import { BehaviorSubject, distinctUntilChanged, Subject, Subscription } from "rxjs";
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
import { fitLocationArea, LOCATION_MIN_MAP_ZOOM } from "./deck-location-area-navigation.util";
import { NavigationTargetOverlay } from "./deck-navigation-target.presentation";
import { planarPanViewState } from "./deck-planar-pan.util";
import {
    DeckSemanticZIndex,
    isSemanticZIndexPassLayer,
    isSemanticZIndexPickingLayer
} from "./deck-semantic-z-index.visualization";
import { clippedGeographicBounds } from "./deck-viewport-coverage.util";
import { createErdblickVectorLayers, ErdblickVectorLayer } from "./erdblick-vector.layer";
import {DrawingLayer} from "./drawing.layer";
import { gpuIconAtlas } from "./gpu-icon-atlas.visualization";
import { GpuSceneMaskController } from "./gpu-scene-mask.controller";
import { GpuScene } from "./gpu-scene.visualization";
import {
    createGpuTextLayerHost,
    DeckTextOverlayService,
    GpuTextLayerHost,
    isDeckTextOverlayLayer
} from "./gpu-text-layer.host";
import { NAVIGATION_PICK_RADIUS_PIXELS } from "./navigation/erdblick-navigation-anchor.util";
import { ErdblickTargetNavigationAdapter } from "./navigation/erdblick-target-navigation.adapter";
import type {
    NavigationAnchor,
    NavigationSurfaceNormal,
    NavigationTargetOrigin,
    NavigationVisualTarget
} from "./navigation/feature-navigation.model";
import {
    createDeckMapViewport,
    DECK_MAP_FOV_DEGREES,
    ErdblickMapView,
    isNavigationAnchorUsable,
    longitudeInNearestWorld,
    viewStateKeepingAnchor,
    viewStateKeepingNavigationAnchor,
    viewStateWithGroundCenter
} from "./navigation/web-mercator-feature-navigation.adapter";

/** Internal camera state deck uses while the rest of the app still speaks Cesium-like camera values. */
interface DeckCameraState {
    longitude: number;
    latitude: number;
    zoom: number;
    minZoom?: number;
    maxZoom?: number;
    pitch: number;
    bearing: number;
    maxPitch: number;
    position: [number, number, number];
}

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
    private static readonly EARTH_RADIUS_METERS = 6378137;
    private static readonly WEB_MERCATOR_TILE_SIZE = 512;
    private static readonly ASSUMED_VERTICAL_FOV_RADIANS = GeoMath.toRadians(DECK_MAP_FOV_DEGREES);
    private static readonly FALLBACK_VIEWPORT_HEIGHT_PX = 1080;
    private static readonly MIN_MAP_ZOOM = LOCATION_MIN_MAP_ZOOM;
    private static readonly MAX_MAP_ZOOM = 22;
    private static readonly CANVAS_RESIZE_DEBOUNCE_MS = 64;
    private static readonly CANVAS_USE_DEVICE_PIXELS = 1;
    private static readonly CANVAS_STYLE: Partial<CSSStyleDeclaration> = {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        display: "block"
    };
    private static readonly GPU_SCENE_REDRAW_QUIET_MS = 50;
    private static readonly GPU_SCENE_REDRAW_MAX_LATENCY_MS = 1_000;
    private static readonly NAVIGATION_COMMAND_STEP_PX = 64;

    /** Presentation indices are resolved from logical identity each time a renderer publishes. */
    protected get _viewIndex(): number { return this.viewSettings.viewIds.indexOf(this.viewId); }
    readonly viewId: string;
    readonly canvasId: string;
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
    private readonly textOverlayService = new DeckTextOverlayService();
    private gpuScene: GpuScene | null = null;
    private gpuVectorLayers: readonly ErdblickVectorLayer[] = [];
    private readonly gpuVectorDisabledPickIndices = new Set<number>();
    private gpuTextLayerHost: GpuTextLayerHost | null = null;
    private gpuDrawingLayers: DrawingLayer[] = [];
    private gpuMaskController: GpuSceneMaskController | null = null;
    protected readonly subscriptions: Subscription[] = [];
    protected viewState: DeckCameraState = {
        longitude: 0,
        latitude: 0,
        zoom: 2,
        minZoom: DeckMapView.MIN_MAP_ZOOM,
        maxZoom: DeckMapView.MAX_MAP_ZOOM,
        pitch: 0,
        bearing: 0,
        maxPitch: 85,
        position: [0, 0, 0]
    };

    private readonly picking = new DeckPicking(
        {
            deck: () => this.deck,
            scene: () => this.gpuScene,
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
    private canvasResizeTimer: ReturnType<typeof setTimeout> | null = null;
    private lastCanvasCssSize?: { width: number; height: number };
    private clippedLayoutCanvasCssSize?: { width: number; height: number };
    private layoutResizeRestoreRaf?: number;
    private viewportUpdateRaf: number | null = null;
    private hoverNavigationPivot: NavigationAnchor | null = null;
    private hoverNavigationSurfaceNormal: NavigationSurfaceNormal | null = null;
    private hoverNavigationOrigin: NavigationTargetOrigin | null = null;
    private activeNavigationPivot: NavigationAnchor | null = null;
    private activeNavigationSurfaceNormal: NavigationSurfaceNormal | null = null;
    private activeNavigationOrigin: NavigationTargetOrigin | null = null;
    private retainedNavigationPivot: NavigationAnchor | null = null;
    private retainedNavigationSurfaceNormal: NavigationSurfaceNormal | null = null;
    private retainedNavigationOrigin: NavigationTargetOrigin | null = null;
    private readonly targetNavigationAdapter: ErdblickTargetNavigationAdapter;
    private firstPersonSession: FirstPersonSession | null = null;
    private isCameraInteracting = false;
    private deckPreviousFrameCompletedAtMs = 0;
    private gpuSceneRedrawTimer: ReturnType<typeof setTimeout> | null = null;
    private gpuSceneRedrawBurstStartedAtMs = 0;
    private gpuSceneRedrawReason = "GPU scene changed";
    private gpuSceneRetirementFramesRemaining = 0;
    private liveCameraSyncRaf: number | null = null;
    private cameraStatePushPending = false;
    private retiringForViewRemoval = false;
    private drawingPointer?: number;
    private readonly deckCanvasPointerEnter = () => {
        this.picking.pointerEnter();
    };
    private readonly deckCanvasPointerMove = (event: PointerEvent) => {
        const start=this.drawingClickStart;
        if(this.drawingPointer===event.pointerId&&start&&Math.hypot(event.offsetX-start.x,event.offsetY-start.y)<4){event.preventDefault();event.stopImmediatePropagation();return;}
        this.onCanvasPointerMove(event);
        if (this.drawingPointer === event.pointerId) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    private drawingClickStart?: {id:number;x:number;y:number};
    private drawingClickConsumed = false;
    private drawingCursor?: string;
    private drawingHeightStart?:[number,number];
    private readonly deckCanvasPointerDown = (event: PointerEvent) => {
        this.drawingClickConsumed = false;
        this.drawingClickStart = event.button === 0 ? {id:event.pointerId,x:event.offsetX,y:event.offsetY} : undefined;
        const handle=environment.visualizationOnly?undefined:this.drawingHandle(event.offsetX,event.offsetY);
        const config=this.mapViewState.drawingInput?.configuration(this.viewId);
        const point = environment.visualizationOnly ? undefined : this.drawingPosition(event.offsetX, event.offsetY)??(handle?.kind==='height'?config?.heightHandle?.position:handle?.position);
        this.drawingHeightStart=handle?.kind==='height'?[event.offsetX,event.offsetY]:undefined;
        if (event.button === 0 && !event.ctrlKey && point &&
            this.mapViewState.drawingInput?.down(this.viewId, point, event.shiftKey, handle)) {
            this.drawingPointer = event.pointerId;
            (event.currentTarget as HTMLCanvasElement).focus({preventScroll: true});
            (event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId);
            event.preventDefault(); event.stopImmediatePropagation(); return;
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
                const position=this.drawingPosition(event.offsetX,event.offsetY);
                if(position && this.mapViewState.drawingInput?.click(this.viewId,position,event.shiftKey)) {
                    this.drawingClickConsumed=true;event.preventDefault();event.stopImmediatePropagation();
                }
            }
            return;
        }
        this.drawingClickConsumed = true; this.drawingClickStart = undefined;
        const point = this.drawingPosition(event.offsetX, event.offsetY);
        this.mapViewState.drawingInput?.up(this.viewId, point);
        this.drawingHeightStart=undefined;
        this.drawingPointer = undefined;
        if((event.currentTarget as HTMLCanvasElement).hasPointerCapture(event.pointerId))(event.currentTarget as HTMLCanvasElement).releasePointerCapture(event.pointerId);
        event.preventDefault(); event.stopImmediatePropagation();
    };
    private readonly deckCanvasPointerCancel = () => {
        this.drawingHeightStart=undefined;
        this.drawingClickStart = undefined;
        if (this.drawingPointer !== undefined) this.mapViewState.drawingInput?.cancel();
        this.drawingPointer = undefined;
    };
    private readonly deckCanvasPointerLeave = (event: PointerEvent) => {
        if (event.currentTarget instanceof HTMLCanvasElement) event.currentTarget.title = "";
        if (this.drawingPointer !== undefined) return;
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
     * Deck also draws non-pickable layers during picking unless filtered explicitly, so visible GLTF
     * content must be excluded there or it overwrites the cheap proxy ids.
     */
    private readonly deckLayerFilter: DeckProps<DeckView>["layerFilter"] = ({ layer, isPicking }) => {
        const layerId = String(layer.id ?? "");
        if (!isPicking && isDeckTextOverlayLayer(layer)) {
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
            return !isVisibleGltfLayer;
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
        this.targetNavigationAdapter = new ErdblickTargetNavigationAdapter({
            viewId: this.viewId,
            resolveTarget: context =>
                this.resolveControllerNavigationTarget(context),
            getRetainedTarget: () => this.retainedNavigationPivot
                ? {
                    position: this.retainedNavigationPivot,
                    ...(this.retainedNavigationSurfaceNormal
                        ? { surfaceNormal: this.retainedNavigationSurfaceNormal }
                        : {}),
                    origin: this.retainedNavigationOrigin ?? "unknown"
                }
                : null,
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
        const canvas = this.createDeckCanvas(container);
        this.mapViewState.drawingViewGeometry.set(this.viewId, {
            project: position => {
                const viewport = this.deck?.getViewports()[0], bounds = canvas.getBoundingClientRect();
                if (!viewport) return undefined;
                const p = viewport.project(this.drawingDisplayPosition(position) as number[]);
                return p.every(Number.isFinite) && p[0]>=0 && p[0]<=viewport.width && p[1]>=0 && p[1]<=viewport.height
                    ? [bounds.left+p[0],bounds.top+p[1]] : undefined;
            },
            metersPerPixel: position => {
                const viewport = this.deck?.getViewports()[0]; if (!viewport) return undefined;
                const p = viewport.project(this.drawingDisplayPosition(position) as number[]);
                const q = viewport.unproject([p[0]+1,p[1]],{targetZ:position[2]??0});
                return q.every(Number.isFinite) ? coreLib.drawingPointDistance(position[0],position[1],position[2]??0,q[0],q[1],q[2]??0) : undefined;
            },
            focus: () => canvas.focus({preventScroll:true}),
            improveView: ()=>{
                const previous={...this.viewState,position:[...this.viewState.position] as [number,number,number]};
                let bearing=this.viewState.bearing;
                this.updateViewState({...this.viewState,pitch:65,bearing},true,true);
                return ()=>{if(this.deck)this.updateViewState(previous,true,true);};
            }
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
        this.setCanvasDrawingBufferSize(canvas, container.clientWidth, container.clientHeight);
        this.lastCanvasCssSize = this.normalizedCanvasCssSize(container.clientWidth, container.clientHeight);
        const gl = this.createWebGl2Context(canvas, container);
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
            useDevicePixels: DeckMapView.CANVAS_USE_DEVICE_PIXELS,
            // A synchronous pointer-down readback blocks the first pan frame on dense scenes.
            pickAsync: "async",
            views: this.createMapDeckView(this.createDeckControllerOptions()),
            viewState: this.viewState,
            layers: [],
            effects: [
                ...(semanticCompositingEnabled ? [this.semanticZIndex] : []),
                this.interactionOutline,
                this.textOverlayService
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
                this.lastCanvasCssSize = this.normalizedCanvasCssSize(width, height);
                this.scheduleViewportUpdate();
                this.tileOverlay.scheduleUpdate();
                this.extentOverlay.scheduleUpdate();
                this.searchOverlay.scheduleUpdate();
                this.scheduleCanvasResize(width, height);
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
                    const viewport = this.deck?.getViewports()[0];
                    if (viewport) {
                        this.contactShading.render(viewport);
                    }
                }
                this.textOverlayService.renderOverlay();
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
                if (this.gpuSceneRetirementFramesRemaining > 0) {
                    if (--this.gpuSceneRetirementFramesRemaining === 0) {
                        this.gpuScene?.releaseRetiredPresentationResources();
                    } else {
                        this.requestRender("Rebind GPU scene before resource retirement");
                    }
                }
                this.gpuMaskController?.releaseRetiredResources();
            }
        };
        this.deck = new DeckGlDeck(deckProps);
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
        this.gpuScene = new GpuScene(
            this.deckDevice!,
            reason => this.requestGpuSceneRender(reason),
            error => this.invalidateGpuScene(error)
        );
        this.gpuVectorDisabledPickIndices.clear();
        if (semanticCompositingEnabled) {
            this.semanticZIndex.bindScene(
                this.gpuScene,
                this.sceneMode === SceneMode.SCENE2D,
                this.gpuVectorDisabledPickIndices
            );
        }
        this.layerController.setDeckPresentationDiagnosticsProvider(() => ({
            layers: this.layerRegistry.size,
            scene: this.gpuScene?.snapshot() ?? {
                generation: 0,
                revision: 0,
                materialCount: 0,
                activeContributionCount: 0,
                activeOriginCount: 0,
                pickingHighWater: 0,
                pickingFragmentation: 0,
                zIndexHighWater: 0,
                zIndexUpdateMs: 0,
                lastContributionLookupRows: 0,
                lastZIndexLookupRows: 0,
                lookupUploadedBytes: 0,
                lookupUploadCount: 0,
                lookupGrowthCount: 0,
                fatalPresentationFailures: 0,
                labels: 0,
                stores: []
            }
        }));
        this.gpuVectorLayers = createErdblickVectorLayers(
            `builtin/gpu-vector-${this._viewIndex}`,
            this.gpuScene,
            this.sceneMode === SceneMode.SCENE2D,
            this.gpuVectorDisabledPickIndices
        );
        this.gpuTextLayerHost = createGpuTextLayerHost(
            `builtin/gpu-text-${this._viewIndex}`,
            this.gpuScene,
            this.sceneMode === SceneMode.SCENE2D
        );
        this.gpuDrawingLayers = (["geometry", "interaction", "labels"] as const).map(drawingPass =>
            new DrawingLayer({
                id: `builtin/drawing-${this._viewIndex}-${drawingPass}`,
                data: [],
                scene: this.gpuScene!,
                flattenZ: this.sceneMode === SceneMode.SCENE2D,
                drawingPass,
                labelReplacement: () => this.mapViewState.drawingInput?.labelReplacement?.(this.viewId),
                disabledPickIndices: this.gpuVectorDisabledPickIndices,
                pickable: true,
                drillPickEligible: true,
                navigationAnchorEligible: false
            })
        );
        this.gpuDrawingLayers.forEach((layer, index) =>
            this.layerRegistry.upsert(layer.id, layer, [450, 4_002, 476][index])
        );
        this.gpuMaskController = new GpuSceneMaskController(
            this.deckDevice!,
            this.gpuScene,
            this.interactionOutline,
            this.sceneMode === SceneMode.SCENE2D
        );
        this.layerRegistry.upsert(
            this.gpuVectorLayers[0].id,
            this.gpuVectorLayers[0],
            350
        );
        this.layerRegistry.upsert(
            this.gpuVectorLayers[1].id,
            this.gpuVectorLayers[1],
            400
        );
        this.layerRegistry.upsert(
            this.gpuVectorLayers[2].id,
            this.gpuVectorLayers[2],
            4_000
        );
        this.layerRegistry.upsert(
            this.gpuVectorLayers[3].id,
            this.gpuVectorLayers[3],
            4_001
        );
        this.layerRegistry.upsert(
            this.gpuTextLayerHost.id,
            this.gpuTextLayerHost,
            475
        );

        this.setupSubscriptions();
        this.cancelViewportUpdateScheduling();
        this.updateViewport();
        this.requestRender();
    }

    /** Tears down deck, overlay state, and every subscription associated with this view. */
    async destroy(): Promise<void> {
        this.flushPendingViewStatePush();
        this.layerController.setCameraInteracting(false);
        this.mapViewState.drawingViewBounds.delete(this.viewId);
        this.mapViewState.drawingViewGeometry.delete(this.viewId);
        this.subscriptions.forEach(sub => sub.unsubscribe());
        this.subscriptions.length = 0;
        this.stopTickLoop();
        this.cancelViewportUpdateScheduling();
        this.cancelCanvasResizeScheduling();
        this.cancelLayoutResizeRestore();
        this.cancelGpuSceneRedraw();
        this.picking.destroy();
        this.firstPersonSession = null;
        this.firstPersonViewActive.next(false);
        this.background.destroy();
        this.tileOverlay.destroy();
        this.extentOverlay.destroy();
        this.searchOverlay.destroy();
        this.locationOverlay.destroy();
        this.tickCallbacks.clear();
        this.gpuMaskController?.destroy();
        this.gpuMaskController = null;
        this.semanticZIndex.unbindScene();
        this.gpuVectorDisabledPickIndices.clear();
        for (const layer of this.gpuVectorLayers) {
            this.layerRegistry.remove(layer.id);
        }
        if (this.gpuTextLayerHost) {
            this.layerRegistry.remove(this.gpuTextLayerHost.id);
        }
        for (const layer of this.gpuDrawingLayers) this.layerRegistry.remove(layer.id);
        this.gpuDrawingLayers = [];
        this.layerRegistry.destroy();
        if (this.deck) {
            this.deck.props._framebuffer = null;
        }
        this.contactShading?.destroy();
        this.contactShading = null;
        // Persistent scene buffers and lookup textures belong to the same
        // device as Deck's models. Retire them before releasing that device.
        this.gpuScene?.destroy();
        this.gpuScene = null;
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
        this.gpuVectorLayers = [];
        this.gpuTextLayerHost = null;
        this.releaseDeckDevice();
        this.navigationTargetOverlay?.destroy();
        this.navigationTargetOverlay = null;
        this.lastCanvasCssSize = undefined;
        this.clippedLayoutCanvasCssSize = undefined;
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
        const shell = this.gpuVectorLayers[0] ?? this.gpuTextLayerHost;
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

    /**
     * Present streamed scene mutations after a short quiet period with a hard latency bound.
     *
     * Packet admission runs independently of rendering. Waiting briefly lets many
     * uploads land before Chrome draws from the shared buffers, while the deadline
     * keeps large or continuous loads visibly progressive.
     */
    private requestGpuSceneRender(reason: string): void {
        const now = performance.now();
        if (this.gpuSceneRedrawBurstStartedAtMs === 0) {
            this.gpuSceneRedrawBurstStartedAtMs = now;
        }
        this.gpuSceneRedrawReason = reason;
        const dueAt = Math.min(
            now + DeckMapView.GPU_SCENE_REDRAW_QUIET_MS,
            this.gpuSceneRedrawBurstStartedAtMs + DeckMapView.GPU_SCENE_REDRAW_MAX_LATENCY_MS
        );
        if (this.gpuSceneRedrawTimer) {
            clearTimeout(this.gpuSceneRedrawTimer);
        }
        this.gpuSceneRedrawTimer = setTimeout(
            () => this.flushGpuSceneRender(),
            Math.max(0, dueAt - now)
        );
    }

    /** Publish one coherent scene generation after pending admissions or their latency deadline. */
    private flushGpuSceneRender(): void {
        this.gpuSceneRedrawTimer = null;
        this.gpuSceneRedrawBurstStartedAtMs = 0;
        const published = this.gpuScene?.publishPresentation() ?? false;
        if (!published) {
            return;
        }
        for (const layer of this.gpuVectorLayers) {
            layer.sceneChanged();
        }
        this.gpuTextLayerHost?.sceneChanged();
        for (const layer of this.gpuDrawingLayers) layer.sceneChanged();
        this.gpuMaskController?.sceneChanged();
        this.semanticZIndex.sceneChanged();
        this.picking.sceneChanged();
        // Keep the previous lookup generation alive through one complete
        // follow-up frame. Optional post-processing can make Deck draw again
        // before every retained model has observed the new presentation.
        this.gpuSceneRetirementFramesRemaining = 2;
        this.requestRender(this.gpuSceneRedrawReason);
    }

    /** Cancels a delayed scene redraw when the view and its GPU resources are retired. */
    private cancelGpuSceneRedraw(): void {
        if (this.gpuSceneRedrawTimer) {
            clearTimeout(this.gpuSceneRedrawTimer);
            this.gpuSceneRedrawTimer = null;
        }
        this.gpuSceneRedrawBurstStartedAtMs = 0;
    }

    /**
     * Keeps the rendered map stationary while the right dock changes the available layout width.
     *
     * A camera correction cannot preserve a pitched scene because different elevations project at
     * different depths. Instead, a shrinking dock clips the existing viewport at the right edge.
     * Closing the dock restores percentage sizing once the original viewport fits again.
     */
    prepareForLayoutResize(targetCssSize: { width: number; height: number }): void {
        if (!this.deck) {
            return;
        }
        const nextSize = this.normalizedCanvasCssSize(targetCssSize.width, targetCssSize.height);
        if (!Number.isFinite(nextSize.width) || !Number.isFinite(nextSize.height)
            || nextSize.width <= 0 || nextSize.height <= 0) {
            return;
        }

        const previousSize = this.clippedLayoutCanvasCssSize ?? this.lastCanvasCssSize;
        const startsRightEdgeClip = !this.clippedLayoutCanvasCssSize
            && previousSize
            && nextSize.width < previousSize.width
            && nextSize.height === previousSize.height;
        const keepsRightEdgeClip = this.clippedLayoutCanvasCssSize
            && nextSize.width < this.clippedLayoutCanvasCssSize.width
            && nextSize.height === this.clippedLayoutCanvasCssSize.height;
        if (startsRightEdgeClip || keepsRightEdgeClip) {
            const clippedSize = this.clippedLayoutCanvasCssSize ?? previousSize!;
            this.clippedLayoutCanvasCssSize = clippedSize;
            this.cancelLayoutResizeRestore();
            this.cancelCanvasResizeScheduling();
            const clippedStyle = this.canvasStyleAtFixedSize(clippedSize);
            this.deck.setProps({
                width: clippedSize.width,
                height: clippedSize.height,
                style: clippedStyle
            });
            Object.assign(this.deck.getCanvas()?.style ?? {}, clippedStyle);
            this.deckDevice?.getDefaultCanvasContext().setDrawingBufferSize(
                clippedSize.width,
                clippedSize.height
            );
            this.requestRender("Clip map for layout resize");
            return;
        }

        this.clippedLayoutCanvasCssSize = undefined;
        this.lastCanvasCssSize = nextSize;
        this.cancelCanvasResizeScheduling();
        const fixedStyle = this.canvasStyleAtFixedSize(nextSize);
        this.deck.setProps({
            width: nextSize.width,
            height: nextSize.height,
            style: fixedStyle
        });
        Object.assign(this.deck.getCanvas()?.style ?? {}, fixedStyle);
        this.deckDevice?.getDefaultCanvasContext().setDrawingBufferSize(
            nextSize.width,
            nextSize.height
        );
        this.cancelLayoutResizeRestore();
        this.layoutResizeRestoreRaf = window.requestAnimationFrame(() => {
            this.layoutResizeRestoreRaf = undefined;
            this.deck?.setProps({
                width: "100%",
                height: "100%",
                style: DeckMapView.CANVAS_STYLE
            });
            this.requestRender("Layout resized");
        });
        this.requestRender("Prepare layout resize");
    }

    /** Uses the visible map area for an explicit jump after a dock clipped the old projection. */
    private prepareForNavigation(): void {
        if (!this.clippedLayoutCanvasCssSize) {
            return;
        }
        const container = document.getElementById(this.canvasId);
        if (!container || container.clientWidth <= 0 || container.clientHeight <= 0) {
            return;
        }
        // Resizing alone preserves the old scene. A requested jump instead centers its target
        // inside the available area, rather than under the dock in the old, wider canvas.
        this.clippedLayoutCanvasCssSize = undefined;
        this.lastCanvasCssSize = this.normalizedCanvasCssSize(container.clientWidth, container.clientHeight);
        this.prepareForLayoutResize(this.lastCanvasCssSize);
    }

    /** Returns the absolute canvas style used while a side-dock resize clips the old projection. */
    private canvasStyleAtFixedSize(size: { width: number; height: number }): Partial<CSSStyleDeclaration> {
        return {
            ...DeckMapView.CANVAS_STYLE,
            width: `${size.width}px`,
            height: `${size.height}px`
        };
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

    /** Normalizes browser-reported CSS canvas dimensions to the pixel grid deck viewports use. */
    private normalizedCanvasCssSize(cssWidth: number, cssHeight: number): { width: number; height: number } {
        return {
            width: Math.max(1, Math.floor(cssWidth)),
            height: Math.max(1, Math.floor(cssHeight))
        };
    }

    /** Creates the absolute-positioned canvas deck will render into. */
    private createDeckCanvas(container: HTMLDivElement): HTMLCanvasElement {
        const canvas = document.createElement("canvas");
        Object.assign(canvas.style, DeckMapView.CANVAS_STYLE);
        container.appendChild(canvas);
        return canvas;
    }

    /** Requests view recreation after an unsafe partial GPU scene publication. */
    private invalidateGpuScene(error: unknown): void {
        console.error("GPU scene publication failed; recreating the renderer.", error);
        this.cancelGpuSceneRedraw();
        this.rendererInvalidated.next();
    }

    /** Requests view recreation instead of attempting to replay invalid GPU resources. */
    private readonly deckContextLost = (event: Event): void => {
        event.preventDefault();
        this.rendererInvalidated.next();
    };

    /** Creates the WebGL2 context and reports useful diagnostics when Chromium rejects it. */
    private createWebGl2Context(canvas: HTMLCanvasElement, container: HTMLDivElement): WebGL2RenderingContext {
        let contextCreationStatus = "";
        const onContextCreationError: EventListener = (event) => {
            const statusMessage = "statusMessage" in event ? event.statusMessage : "";
            contextCreationStatus = typeof statusMessage === "string" && statusMessage
                ? statusMessage
                : "Browser did not provide a WebGL creation status.";
        };
        const attributes: WebGLContextAttributes = {
            alpha: true,
            antialias: this.viewSettings.deckAntialiasingEnabled,
            depth: true,
            stencil: false,
            preserveDrawingBuffer: false,
            powerPreference: "high-performance",
            failIfMajorPerformanceCaveat: false
        };

        canvas.addEventListener("webglcontextcreationerror", onContextCreationError);
        const gl = canvas.getContext("webgl2", attributes);
        canvas.removeEventListener("webglcontextcreationerror", onContextCreationError);
        if (gl) {
            return gl;
        }

        const diagnostics = [
            `WebGL2 context for #${this.canvasId} could not be created.`,
            `container=${container.clientWidth}x${container.clientHeight}`,
            `drawingBuffer=${canvas.width}x${canvas.height}`,
            `webgl2Global=${typeof window !== "undefined" && "WebGL2RenderingContext" in window}`,
            `status=${contextCreationStatus || "none"}`,
            `userAgent=${typeof navigator !== "undefined" ? navigator.userAgent : "unknown"}`
        ];
        canvas.remove();
        throw new Error(diagnostics.join(" "));
    }

    /** Keeps the WebGL drawing buffer in sync with the CSS size and configured device-pixel policy. */
    private setCanvasDrawingBufferSize(canvas: HTMLCanvasElement, cssWidth: number, cssHeight: number): void {
        const width = Math.max(1, Math.round(cssWidth * DeckMapView.CANVAS_USE_DEVICE_PIXELS));
        const height = Math.max(1, Math.round(cssHeight * DeckMapView.CANVAS_USE_DEVICE_PIXELS));
        if (canvas.width === width && canvas.height === height) {
            return;
        }
        canvas.width = width;
        canvas.height = height;
    }

    /** Debounces drawing-buffer resizes so live DOM layout changes do not thrash WebGL state. */
    private scheduleCanvasResize(cssWidth: number, cssHeight: number): void {
        this.cancelCanvasResizeScheduling();
        this.canvasResizeTimer = setTimeout(() => {
            this.canvasResizeTimer = null;
            this.applyCanvasResize(cssWidth, cssHeight);
        }, DeckMapView.CANVAS_RESIZE_DEBOUNCE_MS);
    }

    /** Applies the pending drawing-buffer resize using the deck device when available. */
    private applyCanvasResize(cssWidth: number, cssHeight: number): void {
        const width = Math.max(1, Math.round(cssWidth * DeckMapView.CANVAS_USE_DEVICE_PIXELS));
        const height = Math.max(1, Math.round(cssHeight * DeckMapView.CANVAS_USE_DEVICE_PIXELS));
        const canvasContext = this.deckDevice?.getDefaultCanvasContext();
        if (canvasContext) {
            const [currentWidth, currentHeight] = canvasContext.getDrawingBufferSize();
            if (currentWidth === width && currentHeight === height) {
                return;
            }
            canvasContext.setDrawingBufferSize(width, height);
            this.requestRender("Canvas resized");
            return;
        }
        const canvas = this.deck?.getCanvas();
        if (!canvas) {
            return;
        }
        this.setCanvasDrawingBufferSize(canvas, cssWidth, cssHeight);
        this.requestRender("Canvas resized");
    }

    /** Cancels any pending debounced canvas resize. */
    private cancelCanvasResizeScheduling(): void {
        if (this.canvasResizeTimer !== null) {
            clearTimeout(this.canvasResizeTimer);
            this.canvasResizeTimer = null;
        }
    }

    /** Cancels any queued restoration of deck's percentage-sized canvas. */
    private cancelLayoutResizeRestore(): void {
        if (this.layoutResizeRestoreRaf !== undefined) {
            window.cancelAnimationFrame(this.layoutResizeRestoreRaf);
            this.layoutResizeRestoreRaf = undefined;
        }
    }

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
                gpuScene: this.gpuScene,
                gpuVectorLayers: this.gpuVectorLayers,
                gpuTextLayerHost: this.gpuTextLayerHost,
                gpuMaskController: this.gpuMaskController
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
            zoom: this.altitudeToZoom(cameraData.destination.alt, cameraData.destination.lat),
            pitch: this.allowPitchAndBearing
                ? Math.max(0, Math.min(maxPitch, GeoMath.toDegrees(cameraData.orientation.pitch) + 90))
                : 0,
            bearing: this.allowPitchAndBearing
                ? this.normalizeDegrees(GeoMath.toDegrees(cameraData.orientation.heading))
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
            this.normalizeLongitude(target.position[0]),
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
            this.zoomToAltitude(this.viewState.zoom, 0),
            this.metersPerPixelAtZoom(
                this.viewState.zoom,
                this.viewState.latitude
            )
        );
    }

    /** Coalesces camera-driven native tile-footprint updates to one operation per frame. */
    private scheduleViewportUpdate(): void {
        this.updateMapScale();
        if (this.viewportUpdateRaf !== null) {
            return;
        }
        this.viewportUpdateRaf = window.requestAnimationFrame(() => {
            this.viewportUpdateRaf = null;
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

        this.subscriptions.push(
            this.viewSettings.backgroundState.pipe(this._viewIndex).subscribe(() => {
                this.updateBackgroundLayer();
            })
        );

        this.subscriptions.push(
            this.viewSettings.mode2dState.pipe(this._viewIndex).subscribe(() => {
                this.updateBackgroundLayer();
            })
        );

        this.subscriptions.push(
            this.configService.config$.subscribe(() => {
                this.updateBackgroundLayer();
            })
        );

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

        this.subscriptions.push(
            this.viewSettings.viewTileBordersState
                .pipe(this._viewIndex, distinctUntilChanged())
                .subscribe(() => this.tileOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.viewSettings.viewTileGridModeState
                .pipe(this._viewIndex, distinctUntilChanged())
                .subscribe(() => this.tileOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.viewSettings.viewTileGridLevelState
                .pipe(this._viewIndex, distinctUntilChanged())
                .subscribe(() => this.tileOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.viewSettings.viewTileGridAutoLevelState
                .pipe(this._viewIndex, distinctUntilChanged())
                .subscribe(() => this.tileOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.stateService.observe(() => [
                this.viewSettings.viewTileGridColorState.getValue(this.viewId),
                this.viewSettings.viewTileGridOpacityState.getValue(this.viewId)
            ] as const, deepEquals).subscribe(([color, opacity]) => {
                this.tileOverlay.scheduleUpdate();
                this.extentOverlay.scheduleUpdate();
            })
        );
        this.subscriptions.push(
            this.layerState.layerVisibilityState
                .pipe(this._viewIndex)
                .subscribe(() => this.tileOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.layerState.layerZoomLevelState
                .pipe(this._viewIndex)
                .subscribe(() => this.tileOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.mapInfo.dataSourceInfoChanged.subscribe(mapIds => this.extentOverlay.invalidateMaps(mapIds)),
            this.mapInfo.layerStateChanged.subscribe(() => this.extentOverlay.scheduleUpdate()),
            this.mapViewState.viewStateChanged.subscribe(() => this.extentOverlay.scheduleUpdate()),
            this.mapInfo.maps$.subscribe(() => this.extentOverlay.scheduleUpdate())
        );
        this.subscriptions.push(
            this.mapInfo.maps$.subscribe(() => this.tileOverlay.scheduleUpdate())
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
                this.prepareForNavigation();
                const alt = value.z ?? this.zoomToAltitude(this.viewState.zoom, value.y);
                this.viewSettings.setView(
                    this._viewIndex,
                    Cartographic.fromDegrees(value.x, value.y, alt),
                    this.viewSettings.getCameraOrientation(this._viewIndex)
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
                this.prepareForNavigation();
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
        const position = this.activeNavigationPivot
            ?? this.hoverNavigationPivot;
        const surfaceNormal = this.activeNavigationPivot
            ? this.activeNavigationSurfaceNormal
            : this.hoverNavigationSurfaceNormal;
        const origin = this.activeNavigationPivot
            ? this.activeNavigationOrigin
            : this.hoverNavigationOrigin;
        if (this.drawingCursor || !this.allowPitchAndBearing || this.firstPersonSession || !position) {
            this.navigationTargetOverlay?.clear();
            return;
        }
        const viewport = this.createWebMercatorViewport();
        if (!viewport) {
            this.navigationTargetOverlay?.clear();
            return;
        }
        this.navigationTargetOverlay?.update(
            {
                position,
                ...(surfaceNormal ? { surfaceNormal } : {}),
                origin: origin ?? "unknown"
            },
            viewport,
            this.activeNavigationPivot ? "active" : "hover"
        );
    }

    /** Clears all transient navigation-pivot phases and removes their shared overlay. */
    private clearNavigationPivots(): void {
        this.targetNavigationAdapter.reset(false);
        this.hoverNavigationPivot = null;
        this.hoverNavigationSurfaceNormal = null;
        this.hoverNavigationOrigin = null;
        this.activeNavigationPivot = null;
        this.activeNavigationSurfaceNormal = null;
        this.activeNavigationOrigin = null;
        this.retainedNavigationPivot = null;
        this.retainedNavigationSurfaceNormal = null;
        this.retainedNavigationOrigin = null;
        this.updateNavigationPivotOverlay();
    }

    /** Replaces the current hover candidate and refreshes the shared pivot overlay. */
    private setHoverNavigationPivot(target: NavigationVisualTarget | null): void {
        this.hoverNavigationPivot = target?.position ?? null;
        this.hoverNavigationSurfaceNormal = target?.surfaceNormal ?? null;
        this.hoverNavigationOrigin = target?.origin ?? null;
        this.updateNavigationPivotOverlay();
    }

    /** Resolves one fresh physical or forward-ground target at controller acquisition time. */
    private resolveControllerNavigationTarget(
        context: Readonly<InteractionTargetContext<WebMercatorViewport>>
    ): NavigationVisualTarget | null {
        const screenPosition: [number, number] = context.screenPosition
            ? [...context.screenPosition]
            : [context.viewport.width / 2, context.viewport.height / 2];
        return this.picking.pickControllerNavigationTarget(context, screenPosition)
            ?? this.picking.groundNavigationTarget(
                { x: screenPosition[0], y: screenPosition[1] },
                context.viewport
            );
    }

    /** Tracks the frozen gesture pivot and retains successful targets for pointerless commands. */
    private onControllerNavigationTargetChange(
        target: NavigationVisualTarget,
        active: boolean
    ): void {
        const pivot = target.position;
        const surfaceNormal = target.surfaceNormal ?? null;
        const origin = target.origin ?? "unknown";
        this.activeNavigationPivot = active ? [...pivot] : null;
        this.activeNavigationSurfaceNormal = active ? surfaceNormal : null;
        this.activeNavigationOrigin = active ? origin : null;
        this.retainedNavigationPivot = [...pivot];
        this.retainedNavigationSurfaceNormal = surfaceNormal;
        this.retainedNavigationOrigin = origin;
        this.hoverNavigationPivot = active ? null : [...pivot];
        this.hoverNavigationSurfaceNormal = active ? null : surfaceNormal;
        this.hoverNavigationOrigin = active ? null : origin;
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
            // This viewer owns hover scheduling and disables Deck's built-in tooltip path.
            // A native canvas title identifies coverage without another GPU readback.
            if (event.currentTarget instanceof HTMLCanvasElement) {
                event.currentTarget.title = cartographic && !event.buttons && !this.hoveredFeatureIds.value.length
                    ? this.extentOverlay.label(cartographic.lon, cartographic.lat) ?? "" : "";
            }
            this.mapViewState.drawingInput?.move(this.viewId, this.drawingPosition(position.x, position.y), event.shiftKey);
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
        // A background click also supersedes a foreign locate still in flight.
        const pickSerial = ++this.clickPickSerial;
        this.viewSettings.focusedView = this._viewIndex;
        if (!info || !Number.isFinite(info.x) || !Number.isFinite(info.y)) {
            this.inspectionState.unsetUnlockedSelections();
            this.menuService.tileOutline.next(null);
            return;
        }

        const screenPosition = { x: info.x, y: info.y };
        const toolPoint = this.drawingPosition(screenPosition.x, screenPosition.y);
        if (toolPoint && !srcEvent?.ctrlKey &&
            this.mapViewState.drawingInput?.click(this.viewId, toolPoint, srcEvent?.shiftKey)) return;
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
        if (deck !== this.deck || pickSerial !== this.clickPickSerial || selectionChanged) return;
        const {featureIds, markerPosition: featurePosition} = picked;
        // Segment editing uses the actual drawing-surface hit. Vector picks can
        // identify a feature without providing a navigation-marker anchor.
        const drawingPickPosition = toolPoint ?? (featurePosition ? featurePosition as DrawingPosition : undefined);
        if(await this.mapViewState.drawingInput?.select?.(this.viewId,featureIds,drawingPickPosition,!!srcEvent?.shiftKey)) return;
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
        const sanitized = this.sanitizeViewState(nextState);
        const cameraChanged =
            sanitized.longitude !== this.viewState.longitude
            || sanitized.latitude !== this.viewState.latitude
            || sanitized.zoom !== this.viewState.zoom
            || sanitized.pitch !== this.viewState.pitch
            || sanitized.bearing !== this.viewState.bearing
            || sanitized.position.some((value, index) =>
                value !== this.viewState.position[index]);
        if (cameraChanged) {
            this.picking.cameraChanged();
        }
        this.viewState = sanitized;
        if (cameraChanged && this.activeNavigationPivot) {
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

    /** Returns the controlled camera object that belongs to the currently installed deck view. */
    private activeDeckViewState(): DeckCameraState | DeckFirstPersonCameraState {
        return this.firstPersonSession?.viewState ?? this.viewState;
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
                alt: this.zoomToAltitude(state.zoom, state.latitude)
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
        const size = this.lastCanvasCssSize;
        return size
            ? viewStateWithGroundCenter(
                state,
                size.width,
                size.height,
                this.useOrthographicProjection
            )
            : state;
    }

    /** Clamps and normalizes the deck camera state before it becomes authoritative. */
    private sanitizeViewState(next: DeckCameraState): DeckCameraState {
        const longitude = Number.isFinite(next.longitude) ? next.longitude : this.viewState.longitude;
        const latitude = Number.isFinite(next.latitude) ? next.latitude : this.viewState.latitude;
        const zoom = Number.isFinite(next.zoom) ? next.zoom : this.viewState.zoom;
        const pitch = Number.isFinite(next.pitch) ? next.pitch : this.viewState.pitch;
        const bearing = Number.isFinite(next.bearing) ? next.bearing : this.viewState.bearing;
        const maxPitch = Number.isFinite(next.maxPitch) ? next.maxPitch : this.viewState.maxPitch;
        const position = next.position?.length === 3 && next.position.every(Number.isFinite)
            ? [...next.position] as [number, number, number]
            : [...this.viewState.position] as [number, number, number];
        return {
            longitude: this.normalizeLongitude(longitude),
            latitude: Math.max(-85.05113, Math.min(85.05113, latitude)),
            zoom: Math.max(DeckMapView.MIN_MAP_ZOOM, Math.min(DeckMapView.MAX_MAP_ZOOM, zoom)),
            minZoom: DeckMapView.MIN_MAP_ZOOM,
            maxZoom: DeckMapView.MAX_MAP_ZOOM,
            pitch: this.allowPitchAndBearing ? Math.max(0, Math.min(maxPitch, pitch)) : 0,
            bearing: this.allowPitchAndBearing ? this.normalizeDegrees(bearing) : 0,
            maxPitch: this.allowPitchAndBearing ? Math.max(0, maxPitch) : 0,
            position
        };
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

    /** Resolve enabled readable layers at their effective display/discovery levels. */
    private spatialExtentFrame(): SpatialExtentFrame | null {
        const viewport = this.deck ? this.computeViewport() : null;
        if (!viewport) return null;
        const layers: SpatialExtentFrame["layers"] = [];
        for (const layer of this.mapInfo.mapgetLayers()) {
            if (layer.origin === "virtual" || !layer.info.canRead || !this.mapInfo.spatialExtentSettings(this._viewIndex, layer.mapId).showSpatialExtent ||
                !this.mapInfo.maps.getMapLayerVisibility(this._viewIndex, layer.mapId, layer.layerId)) continue;
            const level = layer.partitionKind === "object" ? layer.tileAssociationLevel :
                this.mapViewState.getEffectiveMapLayerLevel(this._viewIndex, layer.mapId, layer.layerId);
            if (level !== null && Number.isFinite(level)) layers.push({mapId: layer.mapId, layerId: layer.layerId,
                level, revision: this.mapInfo.mapMetadataGeneration(layer.mapId)});
        }
        return {viewport, layers};
    }

    /** Sample ground distance at the scale bar, clear of the mirrored navigation column. */
    private updateMapScale(): void {
        const viewport = this.deck?.getViewports()[0];
        if (!viewport || !this.viewSettings.viewScaleState.getValue(this.viewId) || this.firstPersonSession) {
            this.mapViewState.mapScales.delete(this.viewId); this.mapViewState.scaleChanged.next(); return;
        }
        const mirrored = this.viewSettings.viewIds.length > 1 && this.viewSettings.viewIds[0] === this.viewId;
        const bounds=this.deckContainer?.getBoundingClientRect();
        const control=document.querySelector(`.view-ui-container[data-view-index="${this._viewIndex}"] .scene-mode-toggle`)?.getBoundingClientRect();
        const edge=bounds&&control?(mirrored?control.right-bounds.left:control.left-bounds.left):(mirrored?80:viewport.width-80);
        const x=Math.max(0,Math.min(viewport.width-100,mirrored?edge+15:edge-115));
        const y=bounds&&control?Math.min(viewport.height-1,control.bottom-bounds.top-6):viewport.height-10;
        const start = viewport.unproject([x, y], {targetZ: 0}), end = viewport.unproject([x + 100, y], {targetZ: 0});
        if ([...start, ...end].some(value => !Number.isFinite(value)) || Math.abs(start[1]) > 85.05113 || Math.abs(end[1]) > 85.05113) { this.mapViewState.mapScales.delete(this.viewId); this.mapViewState.scaleChanged.next(); return; }
        const length = coreLib.drawingDistance(start[0], start[1], end[0], end[1]);
        if (!(length > 0)) return;
        const power = 10 ** Math.floor(Math.log10(length)), ratio = length / power;
        const meters = (ratio >= 5 ? 5 : ratio >= 2 ? 2 : 1) * power;
        this.mapViewState.mapScales.set(this.viewId, {width: 100 * meters / length, meters}); this.mapViewState.scaleChanged.next();
    }

    private drawingHandle(x: number, y: number): DrawingHandle | undefined {
        const viewport = this.deck?.getViewports()[0]; if (!viewport) return;
        const config=this.mapViewState.drawingInput?.configuration(this.viewId);
        const handles = [...config?.handles??[]];
        if(config?.heightHandle){const position=drawingHeightHandle(viewport,config.heightHandle.position);if(position)handles.unshift({...config.heightHandle,kind:'height',position});}
        let best: DrawingHandle | undefined, distance = 10;
        for (const handle of handles) {
            const pixel = viewport.project(this.drawingDisplayPosition(handle.position) as number[]), d = Math.hypot(pixel[0]-x, pixel[1]-y);
            if (d < distance) { best = handle; distance = d; }
        }
        return best;
    }
    private snappedDrawing?: DrawingSnapCandidate;
    private projectedSnapOrigin?: DrawingPosition;
    private snapCacheRevision = -1;
    private readonly snapGeometryCache = new Map<string, DrawingSnapPart[] | null>();
    private drawingPickParts(index:number):DrawingSnapPart[]|null{
        if(!this.gpuScene)return null;
        if(this.snapCacheRevision!==this.gpuScene.revision){this.snapGeometryCache.clear();this.snapCacheRevision=this.gpuScene.revision;}
        const key='geometry:'+index;
        if(!this.snapGeometryCache.has(key)){
            if(this.snapGeometryCache.size>=32)this.snapGeometryCache.delete(this.snapGeometryCache.keys().next().value!);
            this.snapGeometryCache.set(key,JSON.parse(this.gpuScene.snapGeometry(index)));
        }
        return this.snapGeometryCache.get(key)??null;
    }
    private drawingPosition(x: number, y: number): DrawingPosition | undefined {
        this.projectedSnapOrigin=undefined;
        const config = this.mapViewState.drawingInput?.configuration(this.viewId), deck = this.deck;
        if (!config?.active || !deck) return undefined;
        const viewport = deck.getViewports()[0]; if (!viewport) return undefined;
        const hint=(message:string)=>this.mapViewState.drawingInput?.placementHint?.(message);
        if(config.heightDrag&&this.drawingHeightStart){
            const result=drawingHeightPosition(viewport,[x,y],this.drawingHeightStart,config.heightDrag);
            hint(result?'Adjusting vertex height':'Height axis unavailable — use the numeric height editor');return result;
        }
        let point: DrawingPosition | undefined;
        if (config.snap && this.gpuScene) {
            let best: DrawingSnapCandidate | undefined, vertices = 0, limited = false;
            if (this.snapCacheRevision !== this.gpuScene.revision) { this.snapGeometryCache.clear(); this.snapCacheRevision = this.gpuScene.revision; }
            const seen = new Set<string>();
            const hits = deck.pickMultipleObjects({x,y,radius: Math.min(30,Math.max(2,config.tolerance)),depth:32,unproject3D:true});
            for (const hit of hits) {
                if (!(hit.layer instanceof DrawingLayer || hit.layer instanceof ErdblickVectorLayer || hit.sourceLayer instanceof ErdblickVectorLayer)) continue;
                const index = Number(hit.object?.globalPickIndex ?? hit.index);
                const identities = this.gpuScene.resolvePick(index);
                if (!identities.length || identities.some(target => {
                    const mapId = coreLib.parseMapPartitionKey(target.mapTileKey)[0];
                    return mapId === config.previewMapId;
                })) continue;
                const key = identities.map(target => target.mapTileKey+':'+target.featureId).join('|');
                if (seen.has(key)) continue; seen.add(key);
                if (!this.snapGeometryCache.has(key)) {
                    if (this.snapGeometryCache.size >= 32) this.snapGeometryCache.delete(this.snapGeometryCache.keys().next().value!);
                    this.snapGeometryCache.set(key, JSON.parse(this.gpuScene.snapGeometry(index)));
                }
                const parts = this.snapGeometryCache.get(key);
                if (!parts) { limited = true; continue; }
                vertices += parts.reduce((sum,part) => sum+part.points.length,0);
                if (vertices > 40000) { limited = true; break; }
                const editing=identities.some(target=>coreLib.parseMapPartitionKey(target.mapTileKey)[0]===config.excludeMapId && target.featureId===config.excludeFeatureId);
                if(editing&&config.excludeEditedObject)continue;
                const eligible=parts.map(part=>({...part,points:part.points.map(p=>this.allowPitchAndBearing?p:[p[0],p[1],0] as DrawingPosition)}));
                const candidate = drawingSnapCandidate(viewport,[x,y],eligible,key,{...config,requireHeight:this.allowPitchAndBearing&&config.placement==='map',excluded:editing&&config.editedPosition?this.drawingDisplayPosition(config.editedPosition):undefined},this.snappedDrawing?.key);
                if (candidate && (!best || candidate.score < best.score)) best = candidate;
            }
            this.mapViewState.drawingInput?.diagnostic?.(limited ? 'Geometry snapping reached its local candidate limit. Zoom closer or use Quick to edit a dense object.' : '');
            this.snappedDrawing = best; point = best?.position; this.updateDrawingHandles();
            this.mapViewState.drawingInput?.snapTarget?.(best ? best.key.match(/:v\d+$/) ? 'Point snap' : 'Segment snap' : '');
        } else {this.snappedDrawing = undefined;this.mapViewState.drawingInput?.snapTarget?.('');}
        // A geometry-snap miss must not turn a physical 3D surface pick into height zero.
        if (!point && this.allowPitchAndBearing && config.placement==='map') {
            // Navigation anchors may use a feature-average height, or reject a
            // composite drawing hit. Placement instead refines the picked native
            // primitive against its physical geometry, including surface interiors.
            const hits=deck.pickMultipleObjects({x,y,radius:4,depth:32,unproject3D:true});
            for(const info of hits){
                if (!(info.layer instanceof DrawingLayer || info.layer instanceof ErdblickVectorLayer || info.sourceLayer instanceof ErdblickVectorLayer)) continue;
                if(info.layer && isDeckTextOverlayLayer(info.layer))continue;
                const index=Number(info.object?.globalPickIndex??info.index);
                const targets=this.gpuScene?.resolvePick(index)??[];
                if(!targets.length || targets.some(target=>coreLib.parseMapPartitionKey(target.mapTileKey)[0]===config.previewMapId))continue;
                if(config.excludeEditedObject&&targets.some(target=>target.featureId===config.excludeFeatureId&&coreLib.parseMapPartitionKey(target.mapTileKey)[0]===config.excludeMapId))continue;
                const parts=this.drawingPickParts(index);
                if(parts?.some(part=>part.mesh))point=drawingMeshPosition(viewport,[x,y],parts);
                else if(parts?.length)point=drawingSnapCandidate(viewport,[x,y],parts,'map',{snapPoints:true,snapSegments:true,tolerance:4,requireHeight:true})?.position;
                if(point)break;
            }
        }
        if (point) {
            if(this.allowPitchAndBearing && config.placement==='height'){
                const projected:DrawingPosition=[point[0],point[1],config.elevation];
                if(point[2]===undefined){
                    if(this.snappedDrawing)this.snappedDrawing.position=projected;
                    this.updateDrawingHandles();hint('Height constrained · horizontal reference has unknown height');return projected;
                }
                const delta=config.elevation-point[2];
                if(Math.abs(delta)>.01){this.projectedSnapOrigin=point;if(this.snappedDrawing)this.snappedDrawing.position=projected;this.updateDrawingHandles();}
                hint(Math.abs(delta)>.01?'Height constrained · '+Math.abs(delta).toLocaleString(undefined,{maximumFractionDigits:2})+' m displacement':'');return projected;
            }
            if(this.allowPitchAndBearing && config.placement==='map' && config.constrain){
                const a=viewport.project(point as number[]),b=viewport.project(config.constrain(point) as number[]);
                if(Math.hypot(a[0]-b[0],a[1]-b[1])>.5){hint('Map target does not match the angle constraint');return undefined;}
            }
            hint(this.allowPitchAndBearing?'Map geometry':'');return this.allowPitchAndBearing ? point : [point[0], point[1]];
        }
        if(this.allowPitchAndBearing && config.placement==='map'){hint('No map target — choose Height');return undefined;}
        const unprojected = viewport.unproject([x, y], {targetZ: this.allowPitchAndBearing ? config.elevation : 0});
        if (unprojected.some(value => !Number.isFinite(value))||Math.abs(unprojected[1])>85.0511287798066){hint('Position is outside the visible map');return undefined;}
        hint('');
        return [unprojected[0], unprojected[1], this.allowPitchAndBearing ? config.elevation : 0];
    }
    private drawingDisplayPosition(position:DrawingPosition):DrawingPosition { return this.allowPitchAndBearing ? position : [position[0],position[1],0]; }
    private updateDrawingHandles(): void {
        const config = this.mapViewState.drawingInput?.configuration(this.viewId);
        const viewport = this.deck?.getViewports()[0];
        const data = (config?.handles ?? []).map(handle=>({...handle,position:this.drawingDisplayPosition(handle.position)})).filter(handle => { const p = viewport?.project(handle.position as number[]); return p && p[0]>=0 && p[0]<=viewport!.width && p[1]>=0 && p[1]<=viewport!.height; }).slice(0,10000);
        if (this.snappedDrawing) data.push({path:'snap',position:this.snappedDrawing.position});
        const guides: {path: DrawingPosition[]}[] = [];
        if(config?.heightHandle && viewport){
            const position=drawingHeightHandle(viewport,config.heightHandle.position);
            if(position){data.push({path:'height:'+config.heightHandle.path,position});guides.push({path:[config.heightHandle.position,position]});}
        }
        if(this.projectedSnapOrigin&&this.snappedDrawing){data.push({path:'snap-origin',position:this.projectedSnapOrigin});guides.push({path:[this.projectedSnapOrigin,this.snappedDrawing.position]});}
        for (const handle of config?.handles ?? []) {
            if(handle.kind!=='curve'||!handle.endpoints)continue;
            const endpoint=handle.endpoints[Number(handle.path.split('/').at(-1))===0?0:1];
            guides.push({path:[this.drawingDisplayPosition(endpoint),this.drawingDisplayPosition(handle.position)]});
        }
        this.layerRegistry.upsert('drawing-guides', new PathLayer({id:'drawing-guides',data:guides,getPath:item=>item.path,getColor:[100,150,230,140],getWidth:1,widthUnits:'pixels',pickable:false}),4499);
        // A nine-pixel diamond is three times the bundled drawing line width;
        // hit testing retains a larger ten-pixel radius for comfortable selection.
        this.layerRegistry.upsert('drawing-segment-handles', new IconLayer({id:'drawing-segment-handles',data:data.filter(item=>item.kind==='segment'),
            getPosition:item=>item.position, getIcon:()=>({url:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M12 1 23 12 12 23 1 12Z" fill="white" stroke="#1e64e6" stroke-width="3"/></svg>'),width:24,height:24}),
            getSize:item=>item.focused?14:item.selected?12:9,sizeUnits:'pixels',billboard:true,pickable:false,parameters:{depthWriteEnabled:false}}),4500);
        this.layerRegistry.upsert('drawing-handles', new ScatterplotLayer({id: 'drawing-handles', data:data.filter(item=>item.kind!=='segment'),
            getPosition: (item: {position: DrawingPosition}) => item.position as [number, number, number],
            getRadius:item=>item.focused?8:item.selected?6:5, radiusUnits: 'pixels', getFillColor: item=>item.focused?[255,185,40,255]:item.selected?[30,100,230,255]:item.path.startsWith('height:')?[40,160,210,255]:[255,255,255,255], getLineColor: [30,100,230,255],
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
        this.snappedDrawing = undefined; this.projectedSnapOrigin = undefined;
        this.picking.setToolCursor(cursor);
        this.updateNavigationPivotOverlay();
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
            altitude: this.zoomToAltitude(this.viewState.zoom, 0),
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
        this.prepareForNavigation();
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

    /** Normalizes longitude into the conventional [-180, 180] range. */
    private normalizeLongitude(lon: number): number {
        return ((lon + 180) % 360 + 360) % 360 - 180;
    }

    /** Normalizes an angle to [0, 360). */
    private normalizeDegrees(value: number): number {
        return (value % 360 + 360) % 360;
    }

    /** Estimates deck zoom from altitude using the current latitude and an assumed vertical FOV. */
    private altitudeToZoom(altitude: number, latitude: number): number {
        const safeAltitude = Math.max(1, altitude);
        const viewportHeight = this.getViewportHeightPixels();
        const latitudeCos = Math.max(0.01, Math.cos(GeoMath.toRadians(latitude)));
        const visibleHeightMeters = 2 * safeAltitude * Math.tan(DeckMapView.ASSUMED_VERTICAL_FOV_RADIANS / 2);
        const metersPerPixel = Math.max(1e-6, visibleHeightMeters / viewportHeight);
        const worldMetersAtLatitude = latitudeCos * 2 * Math.PI * DeckMapView.EARTH_RADIUS_METERS;
        return Math.max(
            DeckMapView.MIN_MAP_ZOOM,
            Math.min(
                DeckMapView.MAX_MAP_ZOOM,
                Math.log2(worldMetersAtLatitude / (DeckMapView.WEB_MERCATOR_TILE_SIZE * metersPerPixel))
            )
        );
    }

    /** Estimates altitude from zoom using the current latitude and an assumed vertical FOV. */
    private zoomToAltitude(zoom: number, latitude: number = this.viewState.latitude): number {
        const viewportHeight = this.getViewportHeightPixels();
        const metersPerPixel = this.metersPerPixelAtZoom(zoom, latitude);
        const visibleHeightMeters = metersPerPixel * viewportHeight;
        const altitude =
            visibleHeightMeters / (2 * Math.tan(DeckMapView.ASSUMED_VERTICAL_FOV_RADIANS / 2));
        return Math.max(1, altitude);
    }

    /** Estimate the horizontal world-space size represented by one screen pixel. */
    private metersPerPixelAtZoom(zoom: number, latitude: number): number {
        const latitudeCos = Math.max(
            0.01,
            Math.cos(GeoMath.toRadians(latitude))
        );
        const worldMetersAtLatitude = latitudeCos * 2 * Math.PI *
            DeckMapView.EARTH_RADIUS_METERS;
        return worldMetersAtLatitude /
            (DeckMapView.WEB_MERCATOR_TILE_SIZE * Math.pow(2, zoom));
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
        if (this.retainedNavigationPivot) {
            const localPivot: NavigationAnchor = [
                longitudeInNearestWorld(this.retainedNavigationPivot[0], viewport.longitude),
                this.retainedNavigationPivot[1],
                this.retainedNavigationPivot[2]
            ];
            const projected = viewport.project(localPivot);
            if (isNavigationAnchorUsable(viewport, localPivot, true)) {
                return {
                    pivot: localPivot,
                    pixel: [projected[0], projected[1]],
                    origin: this.retainedNavigationOrigin ?? "unknown"
                };
            }
            this.retainedNavigationPivot = null;
            this.retainedNavigationSurfaceNormal = null;
            this.retainedNavigationOrigin = null;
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
        const sanitizedNext = this.sanitizeViewState(nextState);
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
        return origin === "feature" || origin === "path" || origin === "gltf-proxy";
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
