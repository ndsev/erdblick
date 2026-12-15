/**
 * Picking and hover state belong to the canvas that initiated each readback.
 * The renderer supplies live resources and handles application-level actions.
 */
import {
    CompositeLayer,
    FirstPersonView as DeckFirstPersonView,
    Deck as DeckGlDeck,
    MapView as DeckMercatorView,
    type InteractionTargetContext,
    type PickingInfo,
    type Viewport,
    type WebMercatorViewport
} from "@deck.gl/core";
import {pickedSurfacePosition, snapToSourceGeometry, type GeometryPosition, type GeometrySnapCandidate, type SourceGeometry} from "./deck-geometry.util";
import { BehaviorSubject } from "rxjs";
import type { HoveredFeature, TileFeatureId } from "../../inspection/inspection.model";
import type { FeaturePickTarget } from "../../inspection/feature-identity.model";
import { hoverTargetsEqual } from "../../mapdata/feature-inspection.adapter";
import { RenderedFeaturePickResult, RenderNavigationTarget } from "../render-view.model";
import { DeckGltfNodeLayer, DeckGltfPickProxyLayer } from "./deck-gltf-node.layer";
import { ErdblickVectorLayer } from "./erdblick-vector.layer";
import {VIEW_VERTEX_STYLE_ORDER} from "./tile-subset-interaction.model";
import {DrawingLayer} from "./drawing.layer";
import { GpuScene } from "./gpu-scene.visualization";
import { GpuTextLayerHost } from "./gpu-text-layer.host";
import {
    type DeckFeaturePickLayerProps,
    markerAnchorFromPickingInfo,
    navigationTargetFromPickingInfo
} from "./navigation/erdblick-navigation-anchor.util";
import type { NavigationAnchor, NavigationVisualTarget } from "./navigation/feature-navigation.model";
import { isNavigationAnchorUsable } from "./navigation/web-mercator-feature-navigation.adapter";

/** Only the Deck operations used for readbacks and cursor updates. */
export type DeckPickingSurface = Pick<DeckGlDeck<DeckMercatorView | DeckFirstPersonView>,
    "pickObject" | "pickObjectAsync" | "pickObjectsAsync" |
    "pickMultipleObjects" | "getCanvas" | "getViewports" | "isInitialized" | "setProps"> & {readonly props: {readonly layers?: unknown}};

type GeometryPickScene = Pick<GpuScene, "resolvePick" | "pickOrder" | "rememberLocatedPick" | "showOccludedVertices" |
    "snapGeometry" | "snapGeometryOwner" | "cloudSampleStores" | "cloudSample">;

/** Caller policy for source refinement; geometry ownership and GPU operations stay per-view. */
export interface GeometryPickOptions {
    radius: number;
    flattenZ: boolean;
    previousKey?: string;
    accept(targets: FeaturePickTarget[]): boolean;
    current(): boolean;
}

/** A bounded miss is distinct from truncated source refinement. */
export interface GeometryPickResult {candidate?: GeometrySnapCandidate; limited?: boolean; cancelled?: boolean;}

/** Live renderer resources are read lazily so replacement invalidates pending samples. */
export interface DeckPickingContext {
    deck(): DeckPickingSurface | null;
    scene(): GeometryPickScene | null;
    viewport(): WebMercatorViewport | null;
    cachedFeaturePicks(targets: FeaturePickTarget[]): TileFeatureId[];
    resolveFeaturePicks(targets: FeaturePickTarget[]): Promise<TileFeatureId[]>;
}

/** Application preferences projected onto picking, without an inspection controller dependency. */
export interface DeckPickingOptions {
    radius: number;
    maxObjects: number;
    navigationAnchors: boolean;
}

/** Leaving for an inspection panel must not clear the panel's own hover selection. */
export interface DeckHoverResult {
    featureIds: TileFeatureId[];
    updateInspection: boolean;
}

/** Primary-click identity and its physical marker anchor. */
export interface DeckClickResult {
    featureIds: TileFeatureId[];
    markerPosition: NavigationAnchor | null;
}

/** Hover and the drill menu identify models by their bounds. A primary click
 * inside overlapping model bounds must identify the visible mesh. */
interface DeckDrillPickResult extends RenderedFeaturePickResult {
    topIsGltfProxy?: boolean;
}

/** Owns one canvas's pick decoding, bounded hover queue, and stale-readback cancellation. */
export class DeckPicking {
    readonly hoveredFeatureIds = new BehaviorSubject<HoveredFeature[]>([]);
    private isCameraInteracting = false;
    private destroyed = false;
    private toolCursor?: string;
    // Deck releases the target between short wheel bursts. Hold the physical
    // hit at this cursor across those gaps, independently of hover identity.
    private wheelAnchor?: {x: number; y: number; target: NavigationVisualTarget};
    private sceneNeedsDepth = false;

    /** The renderer supplies only readback resources and receives typed interaction results. */
    constructor(
        private readonly surface: DeckPickingContext,
        private readonly options: () => DeckPickingOptions,
        private readonly onHover: (result: DeckHoverResult) => void,
        private readonly publishNavigationTarget: (target: NavigationVisualTarget | null) => void
    ) {}

    private get deck(): DeckPickingSurface | null {
        return this.destroyed ? null : this.surface.deck();
    }
    private get gpuScene() { return this.surface.scene(); }
    private get allowPitchAndBearing(): boolean { return this.options().navigationAnchors; }
    get cursor() { return this.deckCursor; }

    /** A tool owns hover and its cursor until paused; explicit clicks remain available for
     * selecting drawing objects or modifier-key inspection. Retire in-flight hover results. */
    setToolCursor(cursor?: string): void {
        if (cursor === this.toolCursor) return;
        this.toolCursor = cursor;
        const position = this.latestHoverPosition;
        this.clearHoverPickingState();
        this.latestHoverPosition = position;
        if (!cursor) this.cameraChanged();
        this.deck?.setProps({getCursor: this.deckCursor});
    }

    /** Cancels deferred work before the owning renderer finalizes its Deck instance. */
    destroy(): void {
        this.clearHoverPickingState(false);
        this.destroyed = true;
        this.geometryCache.clear();
        this.deckCanvasPointerInside = false;
        this.hoveredFeatureIds.complete();
    }

    /** Starts accepting samples only while the pointer belongs to this canvas. */
    get pointerInside(): boolean { return this.deckCanvasPointerInside; }

    pointerEnter(): void { this.deckCanvasPointerInside = true; }

    /** Invalidates samples before the gesture recognizer starts a camera interaction. */
    pointerDown(): void {
        this.releaseWheelAnchor();
        this.invalidateReadback();
    }

    private invalidateReadback(): void {
        this.hoverPickGeneration += 1;
        this.hoverNeedsSurfaceDepth = false;
        this.pendingHoverAnchorPosition = null;
        this.pendingHoverDetailPosition = null;
        this.cancelHoverPickScheduling();
    }

    /** Retires canvas hover without erasing a destination inspection panel's hover. */
    pointerLeave(preserveInspectionHover: boolean): void {
        this.deckCanvasPointerInside = false;
        this.latestHoverPosition = null;
        this.pointerDown();
        this.setFeatureHoverState(false);
        this.publishNavigationTarget(null);
        this.hoveredFeatureIds.next([]);
        this.onHover({featureIds: [], updateInspection: !preserveInspectionHover});
    }

    /** Keeps only the newest pointer position while suppressing picks during a drag. */
    pointerMove(position: {x: number; y: number}, buttons: number): void {
        if (this.destroyed || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return;
        if (!this.atWheelPosition(position.x, position.y)) this.releaseWheelAnchor();
        this.latestHoverPosition = position;
        if (buttons !== 0 || this.isCameraInteracting) {
            this.pendingHoverAnchorPosition = null;
            this.pendingHoverDetailPosition = null;
            this.cancelHoverPickScheduling();
            return;
        }
        this.queueHoverPicks(position);
    }

    /** A camera change invalidates readbacks and resamples the latest stationary pointer. */
    cameraChanged(): void {
        this.invalidateReadback();
        if (this.wheelAnchor && !this.isCameraInteracting && !this.wheelPositionVisible(this.surface.viewport())) {
            this.releaseWheelAnchor();
        }
        if (!this.wheelAnchor) this.publishNavigationTarget(null);
        if (this.deckCanvasPointerInside && !this.isCameraInteracting && this.latestHoverPosition) {
            this.queueHoverPicks(this.latestHoverPosition);
        }
    }

    /** Resample a stationary pointer when committed geometry replaces a tool preview. */
    sceneChanged(): void {
        if (this.destroyed || this.toolCursor || !this.deckCanvasPointerInside || !this.latestHoverPosition) return;
        this.sceneNeedsDepth = true;
        if (this.isCameraInteracting) return;
        this.invalidateReadback();
        this.queueHoverPicks(this.latestHoverPosition);
    }

    /** Suspends expensive readbacks until camera motion ends. */
    setCameraInteracting(active: boolean): void {
        if (this.isCameraInteracting === active) return;
        this.isCameraInteracting = active;
        this.cameraChanged();
    }

    /** Resolves the top rendered object; touch performs one bounded pick only after a tap. */
    async click(info: PickingInfo, pointerType?: string): Promise<DeckClickResult> {
        const screenPosition = {x: info.x, y: info.y};
        const options = this.options();
        const useDesktopDrillPick = this.desktopDrillPickingEnabled
            && (!pointerType || pointerType === "mouse");
        let picked = useDesktopDrillPick
            ? await this.drillPickFeatures(screenPosition, options.radius, options.maxObjects)
            : await this.featurePickResultFromPickingInfos([info]);
        if (!picked.topFeatureIds.length && !useDesktopDrillPick) {
            picked = await this.drillPickFeatures(screenPosition, options.radius, 1);
        }
        if (picked.topIsGltfProxy) {
            const mesh = await this.pickVisibleGltfMesh(screenPosition, options.radius);
            if (mesh) return mesh;
        }
        // Grouped points retain every semantic member; lower objects are context-menu results.
        const featureIds = picked.topFeatureIds;
        const markerPosition = featureIds.length
            ? this.markerPositionForFeature(info, screenPosition, featureIds[0], options.radius, options.maxObjects)
            : null;
        return {featureIds, markerPosition};
    }

    /**
     * A model can have a courtyard, or its box can rise above a neighbouring
     * roof. Read the front surface once and take both identity and elevation
     * from that fragment before opening the inspection panel.
     */
    private async pickVisibleGltfMesh(
        screenPosition: {x: number; y: number}, radius: number
    ): Promise<DeckClickResult | null> {
        const layerIds = this.eligiblePickLayerIds("markerAnchorEligible");
        if (!this.deck || !layerIds.length) return null;
        const hit = await this.deck.pickObjectAsync({...screenPosition, radius, layerIds, unproject3D: true});
        if (!(hit?.layer instanceof DeckGltfNodeLayer)) return null;
        const markerPosition = markerAnchorFromPickingInfo(hit);
        if (!markerPosition) return null;
        const featureIds = await this.resolvePickedFeatures(this.featureIdsFromPickingInfo(hit));
        return featureIds.length ? {featureIds, markerPosition} : null;
    }

    private static readonly UNSELECTABLE_FEATURE_INDEX = 0xffffffff;

    private static readonly HOVER_ANCHOR_PICK_THROTTLE_MS = 16;

    private static readonly HOVER_DETAIL_PICK_IDLE_MS = 80;

    private static readonly HOVER_PICK_MAX_OBJECTS = 10;

    private isHoveringFeature = false;

    private hoverAnchorPickTimer: ReturnType<typeof setTimeout> | null = null;

    private hoverDetailPickTimer: ReturnType<typeof setTimeout> | null = null;

    private pendingHoverAnchorPosition: { x: number; y: number } | null = null;

    private pendingHoverDetailPosition: { x: number; y: number } | null = null;

    private latestHoverPosition: { x: number; y: number } | null = null;

    private hoverDetailPickDueAtMs = 0;

    private hoverPickInFlight = false;

    private hoverPickGeneration = 0;

    /** A moving pointer identified a surface whose height requires a depth readback. */
    private hoverNeedsSurfaceDepth = false;

    private topHoverFeatureIds: TileFeatureId[] = [];

    private topHoverFeatureGeneration = -1;

    private deckCanvasPointerInside = false;

    private lastHoverAnchorPickAtMs = 0;

    private desktopDrillPickingEnabled = true;

    private readonly deckCursor = ({ isDragging }: { isDragging: boolean }) =>
        this.toolCursor ?? (this.isHoveringFeature ? "pointer" : (isDragging ? "grabbing" : "grab"));

    /** Enables desktop-only point drill-picking without broadening touch/narrow-view taps. */
    setDesktopDrillPickingEnabled(enabled: boolean): void {
        this.desktopDrillPickingEnabled = enabled;
    }

    /** Resolve the visible physical target with the shared single-depth query. */
    pickNavigationTarget(screenPos: { x: number; y: number }): RenderNavigationTarget | undefined {
        const deck = this.deck, layerIds = this.navigationPickLayerIds();
        if (!deck || !layerIds.length) return undefined;
        const picked = this.pickPhysicalSurface(deck, [screenPos.x, screenPos.y], this.options().radius, layerIds);
        const target = picked && navigationTargetFromPickingInfo(picked);
        return target ? {...target, featureIds: this.knownFeatureIdsFromPickingInfo(picked!)} : undefined;
    }

    /** Resolves a finite visible point on the zero-height ground plane as the universal fallback pivot. */
    groundNavigationTarget(
        screenPos: { x: number; y: number },
        viewport: WebMercatorViewport | null | undefined = this.surface.viewport()
    ): NavigationVisualTarget | null {
        if (!viewport) {
            return null;
        }
        const ground = viewport.unproject(
            [screenPos.x, screenPos.y],
            { targetZ: 0 }
        );
        if (ground.length < 3 || !ground.every(Number.isFinite)) {
            return null;
        }
        const position: NavigationAnchor = [ground[0], ground[1], ground[2]];
        return isNavigationAnchorUsable(viewport, position, true)
            ? { position, origin: "ground" }
            : null;
    }

    releaseWheelAnchor(): void {
        this.wheelAnchor = undefined;
    }

    private atWheelPosition(x: number, y: number): boolean {
        // Pointer offsets can be fractional where wheel positions are rounded.
        return !!this.wheelAnchor && Math.abs(x - this.wheelAnchor.x) < 1 && Math.abs(y - this.wheelAnchor.y) < 1;
    }

    private wheelPositionVisible(viewport: WebMercatorViewport | null): boolean {
        const anchor = this.wheelAnchor;
        if (!anchor || !viewport || !isNavigationAnchorUsable(viewport, anchor.target.position, true)) return false;
        const [x, y] = viewport.project(anchor.target.position);
        const tolerance = this.options().radius + 1;
        return Math.abs(x - anchor.x) <= tolerance && Math.abs(y - anchor.y) <= tolerance;
    }

    /** Do not drop a valid surface for an identity-only sample or a tile-loading gap. */
    private publishHoverSurface(target: NavigationVisualTarget | null): void {
        if (this.wheelAnchor) {
            if (!target || target.origin !== "feature") return;
            this.wheelAnchor.target = target;
        }
        this.publishNavigationTarget(target);
    }

    /** A wheel reversal at the same pixel must not pick through the previous surface. */
    controllerTarget(
        context: Readonly<InteractionTargetContext<WebMercatorViewport>>,
        screenPosition: [number, number]
    ): NavigationVisualTarget | null {
        const [x, y] = screenPosition;
        const wheel = context.source === "wheel" && context.operation === "zoom";
        if (wheel && this.wheelAnchor && this.atWheelPosition(x, y) && this.wheelPositionVisible(context.viewport)) {
            return this.wheelAnchor.target;
        }
        this.releaseWheelAnchor();
        const target = this.pickControllerNavigationTarget(context, screenPosition)
            ?? this.groundNavigationTarget({x, y}, context.viewport);
        if (wheel && target) {
            this.wheelAnchor = {x, y, target};
            this.sceneNeedsDepth = false;
        }
        return target;
    }

    /** Resolves one exact eligible physical surface for a controller acquisition. */
    pickControllerNavigationTarget(
        context: Readonly<InteractionTargetContext<WebMercatorViewport>>,
        screenPosition: [number, number]
    ): NavigationVisualTarget | null {
        const layerIds = this.navigationPickLayerIds();
        if (!this.deck || !layerIds.length) {
            return null;
        }
        const radius = Math.max(0, Math.trunc(this.options().radius));
        const canvasPosition: [number, number] = [
            context.viewport.x + screenPosition[0],
            context.viewport.y + screenPosition[1]
        ];
        try {
            const picked = this.pickPhysicalSurface(this.deck, canvasPosition, radius, layerIds);
            return picked ? navigationTargetFromPickingInfo(picked) : null;
        } catch (error) {
            console.error("Navigation controller picking failed.", error);
            return null;
        }
    }

    private readonly geometryCache = new Map<number, {owner: object; geometry: SourceGeometry}>();

    /** Read original points/lines once per immutable installed subset, never per preview revision. */
    private sourceGeometry(scene: GeometryPickScene, index: number, owner: object): SourceGeometry {
        if (this.geometryCache.get(index)?.owner !== owner) {
            if (this.geometryCache.size >= 32) this.geometryCache.delete(this.geometryCache.keys().next().value!);
            this.geometryCache.set(index, {owner, geometry: JSON.parse(scene.snapGeometry(index))});
        }
        return this.geometryCache.get(index)!.geometry;
    }

    /** A scene-global index is distinct from a GLTF local index or a cloud sample ordinal. */
    private scenePickIndex(hit: PickingInfo): number | undefined {
        const index = hit.object?.globalPickIndex ??
            (hit.layer instanceof DrawingLayer || hit.layer instanceof ErdblickVectorLayer ||
                hit.sourceLayer instanceof ErdblickVectorLayer ? hit.index : undefined);
        return Number.isInteger(index) && index >= 0 ? index : undefined;
    }

    /** Keep native identities shared across render passes and GLTF identities mesh-local. */
    private geometryPickKey(hit: PickingInfo): string {
        const index = this.scenePickIndex(hit);
        return index === undefined ? `${hit.layer?.id}:${hit.index}` : String(index);
    }

    /** One physical-depth query shared by gesture acquisition and optional geometry refinement. */
    private pickPhysicalSurface(deck: DeckPickingSurface, screen: [number, number],
                                radius: number, layerIds: string[]): PickingInfo | null {
        const picked = deck.pickObject({x: screen[0], y: screen[1], radius, layerIds, unproject3D: true});
        return picked ? {...picked, x: screen[0], y: screen[1]} : null;
    }

    /** Resolve a cloud sample without retaining sample-pick state while waiting for the worker. */
    private async pickCloudSample(deck: DeckPickingSurface, scene: GeometryPickScene, hit: PickingInfo,
                                  index: number, stores: ReturnType<GeometryPickScene["cloudSampleStores"]>,
                                  screen: [number, number], radius: number, current: () => boolean): Promise<GeometryPosition | undefined> {
        const layer = hit.sourceLayer instanceof ErdblickVectorLayer ? hit.sourceLayer : hit.layer;
        if (!(layer instanceof ErdblickVectorLayer)) return undefined;
        for (const store of stores) {
            for (let base = store.first; base < store.end; base += 16777214) {
                let picked: PickingInfo | null;
                try {
                    layer.setSamplePick({key: store.key, index, base});
                    picked = deck.pickObject({x: screen[0], y: screen[1], radius, layerIds: [layer.id], unproject3D: false});
                } finally { layer.setSamplePick(); }
                if (picked && picked.index >= 0) {
                    const sample = await scene.cloudSample(index, store.key, picked.index + base);
                    if (!current()) return undefined;
                    if (sample) return sample;
                }
            }
        }
        throw new Error('Point-cloud sample is no longer available. Try again after the map updates.');
    }

    /** Source point/line attraction, exact cloud samples, then one physical surface readback.
     * Caller policy decides which identities/controls qualify; no drawing or inspection state lives here. */
    async pickGeometry(screen: [number, number], options: GeometryPickOptions): Promise<GeometryPickResult> {
        const deck = this.deck, scene = this.gpuScene;
        if (!deck?.isInitialized) return {};
        const viewport = deck.getViewports()[0];
        // GLTF nodes expose only a physical surface. Drilling their local indices
        // can redraw the entire model at every depth without finding any vertices.
        const meshIds: string[] = [];
        const layerIds = this.eligiblePickLayerIds("geometryPickEligible", undefined, meshIds);
        if (!scene || !viewport || !(layerIds.length || meshIds.length)) return {};
        // Use the rendered camera; pixel projection and origin also detect resize and offset
        // changes during lookup.
        const viewportKey = (view?: Viewport) => view && `${view.x},${view.y}:${view.pixelProjectionMatrix.join(',')}`;
        const matrix = viewportKey(viewport);
        const candidates: {hit: PickingInfo; index: number; key: string; owner: object}[] = [];
        const current = () => deck === this.deck && deck.isInitialized && scene === this.gpuScene && options.current() &&
            matrix === viewportKey(deck.getViewports()[0]) &&
            candidates.every(({index, owner}) => scene.snapGeometryOwner(index) === owner);
        const display = (p: GeometryPosition): GeometryPosition => options.flattenZ ? [p[0], p[1], 0] : p;
        const local: [number, number] = [screen[0] - viewport.x, screen[1] - viewport.y];
        const radius = Math.max(2, Math.min(30, options.radius));
        const hits = layerIds.length ? deck.pickMultipleObjects({
            x: screen[0], y: screen[1], radius, depth: 32, layerIds, unproject3D: false
        }) : [];
        // Capture every admitted owner before the first cloud lookup can yield.
        // A scene update may recycle a later hit's index while the worker runs.
        const seen = new Set<string>();
        for (const hit of hits) {
            const index = this.scenePickIndex(hit), key = this.geometryPickKey(hit);
            if (index === undefined || seen.has(key)) continue;
            seen.add(key);
            const targets = this.featureIdsFromPickingInfo(hit);
            if (!targets.length || !options.accept(targets)) continue;
            const owner = scene.snapGeometryOwner(index);
            if (owner) candidates.push({hit, index, key, owner});
        }
        const surfaces = new Set<string>();
        let best: GeometrySnapCandidate | undefined, pointCount = 0, limited = false;
        for (const {hit, index, key, owner} of candidates) {
            const stores = scene.cloudSampleStores(index);
            if (stores.length) {
                const sample = await this.pickCloudSample(deck, scene, hit, index, stores, screen, radius, current);
                if (!current()) return {cancelled: true};
                if (sample) {
                    const position = display(sample), pixel = viewport.project(position as number[]);
                    const score = Math.hypot(pixel[0] - local[0], pixel[1] - local[1]);
                    if (score <= radius && (!best || score < best.score)) best = {position, key: key + ':cloud', score};
                }
                continue;
            }
            const geometry = this.sourceGeometry(scene, index, owner);
            if (geometry.surface && (options.flattenZ || geometry.surfaceHasHeight)) surfaces.add(key);
            if (!geometry.parts) { limited = true; continue; }
            pointCount += geometry.parts.reduce((sum, part) => sum + part.points.length, 0);
            if (pointCount > 40000) { limited = true; break; }
            const parts = options.flattenZ ? geometry.parts.map(part => ({...part, points: part.points.map(display)})) : geometry.parts;
            const candidate = snapToSourceGeometry(viewport, local, parts, key,
                {tolerance: radius, requireHeight: !options.flattenZ}, options.previousKey);
            if (candidate && (!best || candidate.score < best.score)) best = candidate;
        }
        if (!current()) return {cancelled: true};
        if (!best && (surfaces.size || meshIds.length)) {
            const surfaceLayerIds = surfaces.size
                ? this.eligiblePickLayerIds("geometryPickEligible", "surface") : meshIds;
            if (!surfaceLayerIds.length) return {limited};
            // A ribbon can mask a face with the same identity in the broad pick:
            // all vector passes share suppression. Query actual surface passes,
            // retaining every admitted identity and suppressing rejected ones.
            const suppressed = new Set<NonNullable<PickingInfo['layer']>>();
            try {
                for (const hit of hits) {
                    const layer = hit.sourceLayer ?? hit.layer;
                    if (layer && !surfaces.has(this.geometryPickKey(hit))) {
                        layer.disablePickingIndex(hit.index);
                        suppressed.add(layer);
                    }
                }
                const picked = this.pickPhysicalSurface(deck, screen, radius, surfaceLayerIds);
                if (picked) {
                    const key = this.geometryPickKey(picked);
                    // Resolve the mesh identity synchronously from the same depth
                    // read as navigation. Never carry a mesh across an async lookup.
                    const targets = picked.layer instanceof DeckGltfNodeLayer
                        ? this.featureIdsFromPickingInfo(picked) : [];
                    const admitted = targets.length ? options.accept(targets) : surfaces.has(key);
                    const position = admitted && pickedSurfacePosition(picked);
                    if (position) best = {position: display(position), key: `${key}:surface`, score: 0};
                }
            } finally { for (const layer of suppressed) layer.restorePickingColors(); }
        }
        return current() ? {candidate: best, limited} : {cancelled: true};
    }

    /**
     * Resolves every eligible rendered feature returned by one bounded point drill-pick.
     * Layer filtering happens before the pick so excluded representations cannot consume depth.
     */
    async drillPickFeatures(
        screenPos: { x: number; y: number },
        radius: number,
        maxObjects: number
    ): Promise<DeckDrillPickResult> {
        const deck = this.deck;
        if (!deck) {
            return { topFeatureIds: [], featureIds: [] };
        }
        const layerIds = this.drillPickLayerIds();
        const pickedObjects = deck.pickMultipleObjects({
            x: screenPos.x,
            y: screenPos.y,
            radius,
            depth: maxObjects,
            layerIds,
            unproject3D: false
        });
        const scene = this.gpuScene;
        if (scene?.showOccludedVertices === false) {
            // A later drill pass can reveal either a vertex under the bridge or
            // a second exposed handle beside the pointer. The original, unpeeled
            // pixels in the click radius distinguish them.
            const hidden = new Set(pickedObjects.slice(1).filter(pick =>
                this.renderedPickOrder(pick)?.styleOrder === VIEW_VERTEX_STYLE_ORDER));
            if (hidden.size) {
                if (radius > 0) {
                    const exposed = await this.visiblePicksNear(deck, screenPos, radius, layerIds);
                    if (deck !== this.deck || scene !== this.gpuScene) return {topFeatureIds: [], featureIds: []};
                    const exposedVertices = new Set(exposed.filter(pick =>
                        this.renderedPickOrder(pick)?.styleOrder === VIEW_VERTEX_STYLE_ORDER).map(pick => pick.index));
                    for (const pick of hidden) if (exposedVertices.has(pick.index)) hidden.delete(pick);
                }
                // Keep the actual front surface as the primary hit. The remaining
                // exposed handles are still available in the drill-pick menu.
                return this.featurePickResultFromPickingInfos(pickedObjects.filter(pick => !hidden.has(pick)), maxObjects, true);
            }
        }
        return this.featurePickResultFromPickingInfos(pickedObjects, maxObjects);
    }

    /** Read the visible objects in a canvas-clipped area without peeling away the front surface. */
    private visiblePicksNear(deck: DeckPickingSurface, position: {x: number; y: number}, radius: number,
                             layerIds: string[], maxObjects?: number): Promise<PickingInfo[]> {
        const canvas = deck.getCanvas();
        const x = Math.max(0, position.x - radius);
        const y = Math.max(0, position.y - radius);
        const right = Math.min(canvas?.clientWidth ?? Infinity, position.x + radius + 1);
        const bottom = Math.min(canvas?.clientHeight ?? Infinity, position.y + radius + 1);
        return layerIds.length && right > x && bottom > y
            ? deck.pickObjectsAsync({x, y, width: right - x, height: bottom - y, layerIds, maxObjects})
            : Promise.resolve([]);
    }

    /** Returns the current top-level layer ids explicitly marked as ordinary feature representations. */
    private drillPickLayerIds(): string[] {
        return this.eligiblePickLayerIds("drillPickEligible");
    }

    /** Returns physical feature-representation layers that can supply navigation anchors. */
    private navigationPickLayerIds(): string[] {
        return this.eligiblePickLayerIds("navigationAnchorEligible");
    }

    /** Collects capability-bearing layers, descending composites for a surface-only query. */
    private eligiblePickLayerIds(
        capability: "drillPickEligible" | "navigationAnchorEligible" | "markerAnchorEligible" | "hoverIdentityEligible" | "geometryPickEligible",
        requiredValue?: "surface",
        separateMeshes?: string[]
    ): string[] {
        if (!this.deck) {
            return [];
        }
        const result: string[] = [];
        const seen = new Set<string>();
        const visit = (entry: unknown): void => {
            if (Array.isArray(entry)) {
                entry.forEach(visit);
                return;
            }
            if (!entry || typeof entry !== "object") {
                return;
            }
            const layer = entry as { id?: unknown; props?: DeckFeaturePickLayerProps };
            const eligible = layer.props?.[capability] ??
                (capability === "hoverIdentityEligible" && layer.props?.navigationAnchorEligible);
            // Drawing's geometry composite contains source and surface passes.
            // A surface query must name only the actual surface sublayer.
            if (requiredValue && eligible !== requiredValue && entry instanceof CompositeLayer) {
                visit(entry.getSubLayers());
                return;
            }
            if (!eligible || requiredValue && eligible !== requiredValue || typeof layer.id !== "string" || seen.has(layer.id)) {
                return;
            }
            seen.add(layer.id);
            if (separateMeshes && entry instanceof DeckGltfNodeLayer) separateMeshes.push(layer.id);
            else result.push(layer.id);
        };
        visit(this.deck.props?.layers);
        return result;
    }

    /** Orders picks, preserving the first render object's atomic feature group while flattening all hits. */
    private async featurePickResultFromPickingInfos(
        pickedObjects: PickingInfo[],
        maxFeatures = Number.POSITIVE_INFINITY,
        keepFrontSurface = false
    ): Promise<DeckDrillPickResult> {
        const result: DeckDrillPickResult = {topFeatureIds: [], featureIds: []};
        const seen = new Set<string>();
        const candidates = pickedObjects.map((picked, index) => ({
            picked,
            index,
            order: keepFrontSurface && index === 0 ? undefined : this.renderedPickOrder(picked)
        }));
        const orderedVectorPicks = candidates
            .filter(candidate => candidate.order !== undefined)
            .sort((left, right) =>
                (right.order!.presentationOrder ?? 0) - (left.order!.presentationOrder ?? 0) ||
                right.order!.zIndex - left.order!.zIndex ||
                right.order!.primitiveOrder - left.order!.primitiveOrder ||
                left.index - right.index);
        let vectorPickIndex = 0;
        for (const candidate of candidates) {
            const picked = candidate.order === undefined
                ? candidate.picked
                : orderedVectorPicks[vectorPickIndex++].picked;
            const groupFeatureIds: TileFeatureId[] = [];
            const groupSeen = new Set<string>();
            for (const featureId of await this.resolvePickedFeatures(this.featureIdsFromPickingInfo(picked))) {
                const identity = `${featureId.mapTileKey}\u0000${featureId.featureId}`;
                if (!groupSeen.has(identity)) {
                    groupSeen.add(identity);
                    groupFeatureIds.push(featureId);
                }
            }
            if (!groupFeatureIds.length) {
                continue;
            }
            if (!result.topFeatureIds.length) {
                // One rendered point can represent several server-grouped
                // features. Preserve that atomic membership independently of
                // the flat, bounded context-menu result.
                result.topFeatureIds = groupFeatureIds;
                if (picked.layer instanceof DeckGltfPickProxyLayer) result.topIsGltfProxy = true;
            }
            for (const featureId of groupFeatureIds) {
                const identity = `${featureId.mapTileKey}\u0000${featureId.featureId}`;
                if (seen.has(identity)) {
                    continue;
                }
                seen.add(identity);
                result.featureIds.push(featureId);
                if (result.featureIds.length >= maxFeatures) {
                    return result;
                }
            }
        }
        return result;
    }

    /** Resolve ordering metadata for one GPU vector picking result. */
    private renderedPickOrder(
        picked: PickingInfo
    ): ReturnType<GpuScene["pickOrder"]> {
        const index = this.scenePickIndex(picked);
        return index === undefined ? undefined : this.gpuScene?.pickOrder(index);
    }

    /** Resolves feature ids from metadata already returned by a deck picking operation. */
    private featureIdsFromPickingInfo(picked: PickingInfo): FeaturePickTarget[] {
        if (picked.layer instanceof DeckGltfNodeLayer) {
            return picked.layer.resolveSurfaceFeatures(picked.index);
        }
        const sceneIndex = this.scenePickIndex(picked);
        if (sceneIndex !== undefined && this.gpuScene) return this.gpuScene.resolvePick(sceneIndex);
        // Text uses the same scene identity but is never admitted to physical geometry picking.
        if ((picked.layer instanceof GpuTextLayerHost || picked.sourceLayer instanceof GpuTextLayerHost) &&
            this.gpuScene && Number.isInteger(picked.index) && picked.index >= 0) {
            return this.gpuScene.resolvePick(picked.index);
        }
        const readFeatureAddress = (buffer: ArrayLike<number | null> | undefined, index: number): number | null => {
            if (!buffer || index < 0 || index >= buffer.length) {
                return null;
            }
            const value = buffer[index];
            if (!Number.isInteger(value) || value === DeckPicking.UNSELECTABLE_FEATURE_INDEX) {
                return null;
            }
            return value;
        };

        const layerProps = picked.layer?.props as DeckFeaturePickLayerProps | undefined;
        const pickedObject = picked.object;
        const objectFeatureAddresses = pickedObject?.featureAddresses ?? pickedObject?.featureAddress;
        const objectFeatureAddressesAreBinaryBuffer = typeof objectFeatureAddresses === "object"
            && objectFeatureAddresses !== null
            && ArrayBuffer.isView(objectFeatureAddresses as ArrayBufferView);
        if (objectFeatureAddresses !== undefined && objectFeatureAddresses !== null && !objectFeatureAddressesAreBinaryBuffer) {
            if (Array.isArray(objectFeatureAddresses)) {
                return objectFeatureAddresses
                    .map(value => Number.isInteger(value)
                        ? layerProps?.subsetPickResolver?.(Number(value)) ?? []
                        : [])
                    .flat();
            }
            if (Number.isInteger(objectFeatureAddresses)) {
                const subsetResult = layerProps?.subsetPickResolver?.(
                    objectFeatureAddresses as number
                );
                if (subsetResult?.length) {
                    return subsetResult;
                }
            }
            return [];
        }

        const pickedIndex = Number(picked.index);
        if (Number.isInteger(pickedIndex) && pickedIndex >= 0) {
            const featureAddress = readFeatureAddress(layerProps?.featureAddresses, pickedIndex);
            if (featureAddress !== null) {
                const subsetResult = layerProps?.subsetPickResolver?.(featureAddress);
                if (subsetResult?.length) {
                    return subsetResult;
                }
                return [];
            }
            const featureAddressByPath = readFeatureAddress(layerProps?.featureAddressesByPath, pickedIndex);
            if (featureAddressByPath !== null) {
                const subsetResult = layerProps?.subsetPickResolver?.(featureAddressByPath);
                if (subsetResult?.length) {
                    return subsetResult;
                }
                return [];
            }
        }
        return [];
    }

    /** Cancels any pending deferred hover-pick work. */
    private cancelHoverPickScheduling(): void {
        if (this.hoverAnchorPickTimer) {
            clearTimeout(this.hoverAnchorPickTimer);
            this.hoverAnchorPickTimer = null;
        }
        if (this.hoverDetailPickTimer) {
            clearTimeout(this.hoverDetailPickTimer);
            this.hoverDetailPickTimer = null;
        }
    }

    /** Clears hover work and highlights that belong to the previously installed deck view. */
    clearHoverPickingState(updateInspection = true): void {
        this.releaseWheelAnchor();
        this.hoverPickGeneration += 1;
        this.hoverNeedsSurfaceDepth = false;
        this.pendingHoverAnchorPosition = null;
        this.pendingHoverDetailPosition = null;
        this.latestHoverPosition = null;
        this.topHoverFeatureIds = [];
        this.topHoverFeatureGeneration = -1;
        this.cancelHoverPickScheduling();
        this.setFeatureHoverState(false);
        this.publishNavigationTarget(null);
        this.hoveredFeatureIds.next([]);
        this.onHover({featureIds: [], updateInspection});
    }

    /** Queues a quick anchor sample and resets the deep hover query's pointer-idle deadline. */
    private queueHoverPicks(position: { x: number; y: number }): void {
        if (this.toolCursor) return;
        this.pendingHoverAnchorPosition = position;
        this.pendingHoverDetailPosition = position;
        this.hoverDetailPickDueAtMs = performance.now()
            + DeckPicking.HOVER_DETAIL_PICK_IDLE_MS;
        if (this.hoverDetailPickTimer) {
            clearTimeout(this.hoverDetailPickTimer);
            this.hoverDetailPickTimer = null;
        }
        this.scheduleHoverAnchorPick();
        this.scheduleHoverDetailPick();
    }

    /** Schedules the latest top-object sample at a bounded interactive rate. */
    private scheduleHoverAnchorPick(): void {
        if (this.hoverPickInFlight || this.hoverAnchorPickTimer ||
            !this.pendingHoverAnchorPosition) {
            return;
        }
        const now = performance.now();
        const nextEligibleAt = this.lastHoverAnchorPickAtMs
            + DeckPicking.HOVER_ANCHOR_PICK_THROTTLE_MS;
        const delayMs = Math.max(0, nextEligibleAt - now);
        this.hoverAnchorPickTimer = setTimeout(() => {
            this.hoverAnchorPickTimer = null;
            if (!this.deckCanvasPointerInside) {
                this.pendingHoverAnchorPosition = null;
                return;
            }
            if (this.isCameraInteracting || this.hoverPickInFlight) {
                return;
            }
            const pendingPosition = this.pendingHoverAnchorPosition;
            this.pendingHoverAnchorPosition = null;
            if (!pendingPosition) {
                return;
            }
            this.lastHoverAnchorPickAtMs = performance.now();
            void this.processHoverAnchorPick(pendingPosition);
        }, delayMs);
    }

    /** Resolves one top object without paying for a depth readback on every pointer move. */
    private async processHoverAnchorPick(position: { x: number; y: number }): Promise<void> {
        const deck = this.deck;
        if (!deck || !this.deckCanvasPointerInside) {
            return;
        }
        if (this.hoverPickInFlight) {
            this.pendingHoverAnchorPosition = position;
            return;
        }
        const generation = this.hoverPickGeneration;
        const radius = Math.max(0, Math.trunc(this.options().radius));
        const navigationLayerIds = this.eligiblePickLayerIds("hoverIdentityEligible");
        this.hoverPickInFlight = true;
        try {
            const topPick = navigationLayerIds.length
                ? await deck.pickObjectAsync({
                    x: position.x,
                    y: position.y,
                    radius,
                    layerIds: navigationLayerIds,
                    unproject3D: false
                })
                : null;
            if (deck !== this.deck || generation !== this.hoverPickGeneration ||
                !this.deckCanvasPointerInside || this.isCameraInteracting ||
                !this.isHoverSampleLocal(position, radius)) {
                return;
            }
            const topFeatureIds = topPick
                ? await this.resolvePickedFeatures(this.featureIdsFromPickingInfo(topPick))
                : [];
            if (deck !== this.deck || generation !== this.hoverPickGeneration ||
                !this.deckCanvasPointerInside || this.isCameraInteracting ||
                !this.isHoverSampleLocal(position, radius)) return;
            this.topHoverFeatureIds = topFeatureIds;
            this.topHoverFeatureGeneration = generation;
            // Do not make the visible highlight wait for the more expensive drill pass.
            // A provisional top pick must not collapse an already settled
            // drill stack while the cursor still covers one of its objects.
            const settledFeatureIds = this.hoveredFeatureIds.getValue();
            const remainsInSettledStack = topFeatureIds.length > 0 &&
                topFeatureIds[0].featureId === settledFeatureIds[0]?.featureId &&
                topFeatureIds[0].mapTileKey === settledFeatureIds[0]?.mapTileKey &&
                topFeatureIds.every(topFeature =>
                    settledFeatureIds.some(settledFeature =>
                        settledFeature.mapTileKey === topFeature.mapTileKey &&
                        settledFeature.featureId === topFeature.featureId));
            this.publishHoveredFeatures(
                remainsInSettledStack ? settledFeatureIds : topFeatureIds
            );
            if (!this.allowPitchAndBearing || (this.wheelAnchor && !this.sceneNeedsDepth)) {
                return;
            }
            this.sceneNeedsDepth = false;
            const target = topPick
                ? navigationTargetFromPickingInfo(topPick)
                : this.groundNavigationTarget(position);
            // Identity-only picks usually lack physical height; defer their depth
            // sample until the pointer becomes idle.
            this.hoverNeedsSurfaceDepth = Boolean(topPick && !target);
            this.publishHoverSurface(target);
        } catch (error) {
            if (deck === this.deck && generation === this.hoverPickGeneration) {
                console.error("Hover anchor picking failed.", error);
            }
        } finally {
            this.hoverPickInFlight = false;
            this.continueHoverPickQueue();
        }
    }

    /** Schedules the deep feature stack only after the pointer has settled briefly. */
    private scheduleHoverDetailPick(): void {
        if (this.hoverPickInFlight || this.hoverDetailPickTimer ||
            !this.pendingHoverDetailPosition) {
            return;
        }
        this.hoverDetailPickTimer = setTimeout(() => {
            this.hoverDetailPickTimer = null;
            if (!this.deckCanvasPointerInside) {
                this.pendingHoverDetailPosition = null;
                return;
            }
            if (this.isCameraInteracting || this.hoverPickInFlight) {
                return;
            }
            const pendingPosition = this.pendingHoverDetailPosition;
            this.pendingHoverDetailPosition = null;
            if (pendingPosition) {
                void this.processHoverDetailPick(pendingPosition);
            }
        }, Math.max(0, this.hoverDetailPickDueAtMs - performance.now()));
    }

    /** Resolves the bounded feature stack that drives hover highlights and the HUD label. */
    private async processHoverDetailPick(position: { x: number; y: number }): Promise<void> {
        const deck = this.deck;
        if (!deck || !this.deckCanvasPointerInside) {
            return;
        }
        if (this.hoverPickInFlight) {
            this.pendingHoverDetailPosition = position;
            return;
        }
        const generation = this.hoverPickGeneration;
        const radius = Math.max(0, Math.trunc(this.options().radius));
        const drillLayerIds = this.drillPickLayerIds();
        this.hoverPickInFlight = true;
        try {
            const picked = await this.visiblePicksNear(deck, position, radius, drillLayerIds, DeckPicking.HOVER_PICK_MAX_OBJECTS);
            if (deck !== this.deck || generation !== this.hoverPickGeneration ||
                !this.deckCanvasPointerInside || this.isCameraInteracting ||
                !this.isHoverSampleLocal(position, radius)) {
                return;
            }
            const featureIds = (await this.featurePickResultFromPickingInfos(
                picked,
                DeckPicking.HOVER_PICK_MAX_OBJECTS
            )).featureIds;
            if (deck !== this.deck || generation !== this.hoverPickGeneration ||
                !this.deckCanvasPointerInside || this.isCameraInteracting ||
                !this.isHoverSampleLocal(position, radius)) return;
            const topFeatureIds = generation === this.topHoverFeatureGeneration
                ? this.topHoverFeatureIds
                : [];
            this.publishHoveredFeatures(featureIds.length ? featureIds : topFeatureIds);
            if (this.allowPitchAndBearing && this.hoverNeedsSurfaceDepth) {
                // A rectangular identity query has no per-pixel depth. Read the
                // same top surface a gesture would acquire, at the cursor.
                const surface = await deck.pickObjectAsync({
                    x: position.x,
                    y: position.y,
                    radius,
                    layerIds: this.navigationPickLayerIds(),
                    unproject3D: true
                });
                if (deck === this.deck && generation === this.hoverPickGeneration &&
                    this.deckCanvasPointerInside && !this.isCameraInteracting &&
                    this.isHoverSampleLocal(position, radius)) {
                    const target = surface && navigationTargetFromPickingInfo(surface);
                    this.publishHoverSurface(target ?? this.groundNavigationTarget(position));
                }
            }
        } catch (error) {
            if (deck === this.deck && generation === this.hoverPickGeneration) {
                console.error("Hover detail picking failed.", error);
            }
        } finally {
            this.hoverPickInFlight = false;
            this.continueHoverPickQueue();
        }
    }

    /** Gives a pending anchor sample priority before resuming a settled deep query. */
    private continueHoverPickQueue(): void {
        if (this.pendingHoverAnchorPosition) {
            this.scheduleHoverAnchorPick();
        } else if (this.pendingHoverDetailPosition) {
            this.scheduleHoverDetailPick();
        }
    }

    /** Accepts an asynchronous readback while the cursor remains inside its sampled radius. */
    private isHoverSampleLocal(
        position: { x: number; y: number },
        radius: number
    ): boolean {
        const latest = this.latestHoverPosition;
        return !!latest && Math.hypot(
            latest.x - position.x,
            latest.y - position.y
        ) <= Math.max(1, radius);
    }

    /** Updates hover consumers only when the logical feature stack actually changed. */
    private publishHoveredFeatures(featureIds: HoveredFeature[]): void {
        const current = this.hoveredFeatureIds.getValue();
        const unchanged = hoverTargetsEqual(current, featureIds);
        this.setFeatureHoverState(featureIds.length > 0);
        if (unchanged) {
            return;
        }
        this.onHover({featureIds, updateInspection: true});
        this.hoveredFeatureIds.next(featureIds);
    }

    /** Tracks whether the cursor should show as a pointer over selectable geometry. */
    private setFeatureHoverState(isHoveringFeature: boolean): void {
        if (this.isHoveringFeature === isHoveringFeature) {
            return;
        }
        this.isHoveringFeature = isHoveringFeature;
        if (this.deck) {
            this.deck.setProps({ getCursor: this.deckCursor });
        }
    }

    /** Resolves the first drill hit's physical feature anchor for marker placement. */
    private markerPositionForFeature(
        clickInfo: PickingInfo,
        screenPosition: { x: number; y: number },
        targetFeature: TileFeatureId,
        radius: number,
        maxObjects: number
    ): NavigationAnchor | null {
        if (this.pickingInfoContainsFeature(clickInfo, targetFeature)) {
            const clickPosition = markerAnchorFromPickingInfo(clickInfo);
            if (clickPosition) {
                return clickPosition;
            }
        }
        if (!this.deck) {
            return null;
        }
        const pickedObjects = this.deck.pickMultipleObjects({
            x: screenPosition.x,
            y: screenPosition.y,
            radius,
            depth: maxObjects,
            layerIds: this.eligiblePickLayerIds("markerAnchorEligible"),
            unproject3D: true
        });
        for (const picked of pickedObjects) {
            if (!this.pickingInfoContainsFeature(picked, targetFeature)) {
                continue;
            }
            const position = markerAnchorFromPickingInfo(picked);
            if (position) {
                return position;
            }
        }
        return null;
    }

    /** Returns whether one Deck pick resolves to the exact supplied tile-feature identity. */
    private pickingInfoContainsFeature(picked: PickingInfo, target: TileFeatureId): boolean {
        return this.knownFeatureIdsFromPickingInfo(picked).some(featureId =>
            featureId.mapTileKey === target.mapTileKey
            && featureId.featureId === target.featureId
        );
    }

    /** Keep navigation synchronous; foreign identity becomes available after an interacted locate. */
    private knownFeatureIdsFromPickingInfo(picked: PickingInfo): TileFeatureId[] {
        const targets = this.featureIdsFromPickingInfo(picked);
        if (targets.every(target => !target.featureReference)) return targets as TileFeatureId[];
        return this.surface.cachedFeaturePicks(targets);
    }

    /** Resolve interacted references and teach the sparse mask index their canonical aliases. */
    private async resolvePickedFeatures(targets: FeaturePickTarget[]): Promise<TileFeatureId[]> {
        if (targets.every(target => !target.featureReference)) return targets as TileFeatureId[];
        const resolved = await this.surface.resolveFeaturePicks(targets);
        for (const target of targets) {
            if (target.featureReference) {
                this.gpuScene?.rememberLocatedPick(target, this.surface.cachedFeaturePicks([target]));
            }
        }
        return resolved;
    }

}
