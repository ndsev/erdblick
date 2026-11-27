import {geometryDisplayPlan, geometryPreviewPlan, type GeometryDisplaySelector} from "./geometry-display.model";
import {createGeometryDisplayStyle} from "./geometry-display.presentation";
import {GPU_BUFFER_EXHAUSTED_NOTICE} from "./gpu-buffer-notice.model";
import { NgZone } from "@angular/core";
import { Subject, Subscription } from "rxjs";
import type { InfoMessageService } from "../diagnostics/info.service";
import type {
    InspectionSelectionService
} from "../inspection/inspection-selection.service";
import type { InspectionPanelModel, TileFeatureId } from "../inspection/inspection.model";
import { coreLib } from "../integrations/wasm.adapter";
import type { FilterTileState } from "../mapdata/filter-tile-state.model";
import type { HoverDetailService } from "../mapdata/hover-detail.service";
import type { MapDataService } from "../mapdata/mapdata.service";
import type { MapTileStreamService } from "../mapdata/map-tile-stream.service";
import type { MapgetLayer } from "../mapdata/mapget-layer.model";
import {
    parseMapPartitionKey,
    partitionKey,
    tilePartition,
    type PartitionId
} from "../mapdata/partition.model";
import { StyledMapgetLayer } from "../mapdata/styled-mapget-layer.presentation";
import { type StyleFilterPlan, type StyledMapgetLayerEvent } from "../mapdata/styled-mapget-layer.model";
import type { SearchService } from "../search/search.service";
import { MAX_STYLE_LOD } from "../mapstyle/style-lod.model";
import { formatFeatureInspectionTarget, parseFeatureInspectionTarget, tileFeatureInteractionTargetsEqual } from "../inspection/feature-identity.model";
import { sipHash64Hex } from "../utils/hash.util";
import type {
    StyleValidationReportService
} from "../mapstyle/style-validation-report.service";
import type { MapStyleService } from "../mapstyle/mapstyle.service";
import type { ErdblickStyle } from "../mapstyle/mapstyle.model";
import {
    resolveDeckInteractionEffect,
    type DeckInteractionEffect
} from "./deck/deck-interaction-effect.util";
import type { GpuSceneSnapshot } from "./deck/gpu-scene.visualization";
import { GpuMaterialBufferExhaustedError } from "./deck/gpu-primitive-store.util";
import { tileCoordinateOrigin } from "./deck/tile-coordinate-origin.util";
import { INTERACTION_STYLE_ORDER_BASE } from "./deck/tile-subset-interaction.model";
import {
    TileSubsetLayerRenderService
} from "./deck/tile-subset-layer-render.service";
import {
    TileSubsetLayerVisualization,
    type TileSubsetInteractionOverlay
} from "./deck/tile-subset-layer.visualization";
import {
    hasAuthoredInteractionHighlight,
    interactionTargetKey,
    planRemoteInteractionHighlights
} from "./interaction-highlight-plan.util";
import {
    MapViewService,
    ViewRecalculationReason
} from "./mapview.service";
import type { IRenderSceneHandle } from "./render-view.model";
import type {
    ViewLayerDiagnosticsService
} from "./view-layer-diagnostics.service";

export type ViewTileOccupancy = "unknown" | "empty" | "non-empty" | "error";

interface OwnedStyledLayer {
    layer: StyledMapgetLayer;
    subscription: Subscription;
    visualizations: Map<string, TileSubsetLayerVisualization>;
    visualizationKeyByPartition: Map<string, string>;
    pendingPartitions: Map<string, {
        state: FilterTileState;
        lod: number;
        lineSimplificationToleranceMeters: number;
        preservedContributionIdentity: string | null;
    }>;
    disposeLayer: boolean;
    replacementSlot: string | null;
    replacementPartitionKeys: Set<string>;
}

interface ObjectLayerCoverageState {
    discoverySignature: string;
    requestVersion: number;
    partitions: readonly PartitionId[];
    timer: ReturnType<typeof setTimeout> | null;
}

interface RetiringRegularLayer {
    key: string;
    owned: OwnedStyledLayer;
}

/**
 * View-local owner which reconciles catalog, style, and viewport state.
 *
 * Renderer/device recreation only replaces `sceneHandle`; filter refs, subsets,
 * and logical visualizations remain alive for the logical view lifetime.
 */
export class ViewLayerController {
    readonly occupancyChanged = new Subject<void>();
    private readonly subscriptions: Subscription[] = [];
    private geometryDisplayStyle?: ErdblickStyle;
    private readonly geometrySelectors = new WeakMap<ErdblickStyle, WeakMap<MapgetLayer, {
        key: string; selectors: GeometryDisplaySelector[];
    }>>();
    private readonly geometryPlans = new WeakMap<MapgetLayer, {
        groups: GeometryDisplaySelector[][];
        plan: StyleFilterPlan;
        signature: string;
    }>();
    private readonly styledLayers = new Map<string, OwnedStyledLayer>();
    private readonly retiringRegularLayers =
        new Map<string, RetiringRegularLayer>();
    private sceneHandle: IRenderSceneHandle | null = null;
    private disposed = false;
    private reconcileQueued = false;
    private fullReconcileRequired = true;
    private interactionReconcileRequired = true;
    private lastViewportPresentationSignature = "";
    private lastInteractionViewportSignature = "";
    private localInteractionOverlaysByLayer =
        new Map<string, readonly TileSubsetInteractionOverlay[]>();
    private readonly localInteractionVisualizationsWithOverlays =
        new Set<TileSubsetLayerVisualization>();
    private readonly regularCoverageByLayer = new WeakMap<
        StyledMapgetLayer,
        {
            partitions: readonly PartitionId[];
            priorityPartitions: readonly PartitionId[];
        }
    >();
    private readonly tilePartitionsByCoverage = new WeakMap<
        readonly number[],
        readonly PartitionId[]
    >();
    private readonly objectCoverageByLayer =
        new Map<MapgetLayer, ObjectLayerCoverageState>();
    private interactionLayerAffinityCache =
        new WeakMap<ErdblickStyle, Map<string, boolean>>();
    private interactionFilterPlanCache =
        new WeakMap<ErdblickStyle, Map<string, StyleFilterPlan | null>>();
    private interactionEffectCache =
        new WeakMap<ErdblickStyle, Map<string, DeckInteractionEffect | null>>();
    private pendingDispatchQueued = false;
    private nextStyledLayerDispatchIndex = 0;
    private readonly pendingVisualizationRenders =
        new Set<TileSubsetLayerVisualization>();
    private readonly unregisterDiagnostics: () => void;

    /** Bind one logical view to catalog, style, search, inspection, and worker state. */
    constructor(
        readonly viewIndex: number,
        private readonly mapInfo: MapDataService,
        private readonly viewState: MapViewService,
        private readonly tileStream: MapTileStreamService,
        private readonly styleService: MapStyleService,
        private readonly renderService: TileSubsetLayerRenderService,
        private readonly featureSearch: SearchService,
        private readonly inspection: InspectionSelectionService,
        private readonly hoverDetails: HoverDetailService,
        private readonly diagnostics: ViewLayerDiagnosticsService,
        private readonly styleValidationReports: StyleValidationReportService,
        private readonly ngZone: NgZone,
        private readonly infoMessages: InfoMessageService
    ) {
        this.unregisterDiagnostics = diagnostics.register(
            viewIndex,
            () => this.diagnosticStyledLayers(),
            (layer, state) => this.presentationStillDemanded(layer, state)
        );
        this.subscriptions.push(
            this.mapInfo.maps$.subscribe(() => this.scheduleReconcile()),
            this.mapInfo.dataSourceInfoChanged.subscribe(mapIds =>
                this.retireDataSources(mapIds)),
            this.mapInfo.layerStateChanged.subscribe(() => this.scheduleReconcile()),
            this.mapInfo.styleOptionsChanged.subscribe(changes => {
                if (changes.some(change => change.viewIndex === this.viewIndex)) {
                    this.scheduleReconcile();
                }
            }),
            this.viewState.viewStateChanged.subscribe(reason =>
                this.scheduleReconcile(
                    reason !== ViewRecalculationReason.Viewport
                )
            ),
            this.styleService.styleAddedForId.subscribe(() => this.scheduleReconcile()),
            this.styleService.styleRemovedForId.subscribe(() => this.scheduleReconcile()),
            this.styleService.styleGroups.subscribe(() => this.scheduleReconcile()),
            this.featureSearch.searchPresentationsChanged.subscribe(() =>
                this.scheduleReconcile()
            ),
            this.inspection.selectionIdsTopic.subscribe(() =>
                this.scheduleInteractionReconcile()
            ),
            this.inspection.hoverIdsTopic.subscribe(() =>
                this.scheduleInteractionReconcile()
            ),
            this.viewState.state.verticesState.subscribe(viewIndex, () => this.scheduleReconcile()),
            this.viewState.state.digitizationDirectionState.subscribe(viewIndex, () => this.scheduleReconcile()),
            this.inspection.geometryPreview.subscribe(() => this.scheduleReconcile()),
            this.renderService.pointCloudPolicyChanged.subscribe(() => this.scheduleReconcile()),
            this.renderService.capacityChanged.subscribe(() =>
                this.schedulePendingTiles()
            )
        );
        this.scheduleReconcile();
    }

    /**
     * Rebind retained active and fallback visualizations to a new scene and queue
     * their replay under the shared worker budget; replay is not complete on return.
     */
    attachScene(sceneHandle: IRenderSceneHandle): void {
        this.ngZone.runOutsideAngular(() => {
            this.sceneHandle = sceneHandle;
            for (const owned of this.styledLayers.values()) {
                for (const visualization of owned.visualizations.values()) {
                    visualization.reattach(sceneHandle);
                    this.queueVisualizationRender(visualization);
                }
            }
            for (const { owned } of this.retiringRegularLayers.values()) {
                for (const visualization of owned.visualizations.values()) {
                    visualization.reattach(sceneHandle);
                    this.queueVisualizationRender(visualization);
                }
            }
            this.schedulePendingTiles();
        });
    }

    /**
     * Stop dispatching new work to this renderer. The caller still owns renderer
     * teardown; this does not cancel work already held by its visualizations.
     */
    detachScene(): void {
        this.sceneHandle = null;
    }

    /**
     * Refresh one map's regular/interaction presentations without changing
     * coverage, styles, visibility, or view state. Fresh transport generations
     * retain their existing demand. SearchService retains its search
     * presentations; this method skips them and removes regular fallbacks.
     */
    refreshMap(mapId: string): void {
        if (this.disposed || !mapId) {
            return;
        }

        for (const [slot, fallback] of
            [...this.retiringRegularLayers]) {
            if (fallback.owned.layer.identity.mapId !== mapId) {
                continue;
            }
            this.retiringRegularLayers.delete(slot);
            this.destroyOwnedLayer(fallback.owned);
        }

        let refreshed = false;
        for (const owned of this.styledLayers.values()) {
            if (owned.layer.identity.mapId !== mapId ||
                owned.layer.identity.presentationKind === "search") {
                continue;
            }
            this.clearOwnedVisualizations(owned);
            owned.layer.refresh();
            refreshed = true;
        }

        if (refreshed) {
            this.occupancyChanged.next();
            this.diagnostics.notifyChanged();
        }
    }

    /** Bridges view-local Deck screen-pass timing into global diagnostics. */
    recordDeckFrameTime(milliseconds: number): void {
        this.renderService.recordDeckFrameTime(
            this.viewIndex,
            milliseconds
        );
    }

    /** Let diagnostics defer Angular publications while this view's camera moves. */
    setCameraInteracting(active: boolean): void {
        this.diagnostics.setViewInteracting(this.viewIndex, active);
    }

    /** Exposes view-owned Deck counters to diagnostics without sampling every frame. */
    setDeckPresentationDiagnosticsProvider(
        provider: () => { layers: number; scene: GpuSceneSnapshot }
    ): void {
        this.renderService.setDeckPresentationDiagnosticsProvider(
            this.viewIndex,
            provider
        );
    }

    /** Removes a Deck diagnostics provider when its renderer generation ends. */
    clearDeckPresentationDiagnostics(): void {
        this.renderService.clearDeckPresentationDiagnostics(this.viewIndex);
    }

    /** Current regular-presentation styled layers, for diagnostics and grid aggregation. */
    regularStyledLayers(): Iterable<StyledMapgetLayer> {
        return [...this.styledLayers.values()]
            .map(owned => owned.layer)
            .filter(layer => layer.identity.presentationKind === "regular");
    }

    /**
     * Snapshot references to current styled layers, excluding retiring fallbacks.
     * Diagnostics must treat the borrowed layer objects as read-only.
     */
    diagnosticStyledLayers(): Iterable<StyledMapgetLayer> {
        return [...this.styledLayers.values()].map(owned => owned.layer);
    }

    /** Resolves source occupancy without interpreting filtered entry counts. */
    occupancyForTile(
        tileId: number,
        visibleLayers: ReadonlyArray<{ mapId: string; layerId: string }>
    ): ViewTileOccupancy {
        let sawPending = false;
        let sawObservation = false;
        let sawEmpty = false;
        let sawNonEmpty = false;
        for (const source of visibleLayers) {
            const observations: number[] = [];
            for (const owned of this.styledLayers.values()) {
                const styled = owned.layer;
                if (styled.identity.presentationKind !== "regular" ||
                    styled.mapgetLayer.mapId !== source.mapId ||
                    styled.mapgetLayer.layerId !== source.layerId) {
                    continue;
                }
                const state = styled.tileStates.get(
                    partitionKey(tilePartition(tileId))
                );
                if (!state) {
                    continue;
                }
                if (state.status === "error") {
                    return "error";
                }
                if (state.status !== "ready" || state.sourceFeatureCount === null) {
                    sawPending = true;
                    continue;
                }
                observations.push(state.sourceFeatureCount);
            }
            if (!observations.length) {
                continue;
            }
            sawObservation = true;
            const first = observations[0];
            if (observations.some(value => value !== first)) {
                return "unknown";
            }
            if (first > 0) {
                sawNonEmpty = true;
            } else {
                sawEmpty = true;
            }
        }
        if (sawNonEmpty) {
            return "non-empty";
        }
        if (sawObservation && sawEmpty && !sawPending) {
            return "empty";
        }
        return "unknown";
    }

    /**
     * Retire this view's visualizations, queued work and subscriptions once.
     * Controller-owned layers are disposed; search-layer transport ownership stays
     * with SearchService. In-flight object discovery is ignored when it settles.
     */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;

        this.subscriptions.splice(0).forEach(subscription => subscription.unsubscribe());
        for (const owned of this.styledLayers.values()) {
            this.destroyOwnedLayer(owned);
        }
        this.styledLayers.clear();
        for (const { owned } of this.retiringRegularLayers.values()) {
            this.destroyOwnedLayer(owned);
        }
        this.retiringRegularLayers.clear();
        this.geometryDisplayStyle?.featureLayerStyle.delete();
        this.pendingVisualizationRenders.clear();
        this.localInteractionOverlaysByLayer.clear();

        for (const state of this.objectCoverageByLayer.values()) {
            if (state.timer !== null) {
                clearTimeout(state.timer);
            }
        }
        this.objectCoverageByLayer.clear();

        this.hoverDetails.clearView(this.viewIndex);
        this.renderService.clearDeckFrameTime(this.viewIndex);
        this.renderService.clearDeckPresentationDiagnostics(this.viewIndex);
        this.unregisterDiagnostics();
        this.sceneHandle = null;
        this.occupancyChanged.complete();
    }

    /** Coalesce demand changes outside Angular into one microtask reconciliation. */
    private scheduleReconcile(fullReconcile = true): void {
        this.ngZone.runOutsideAngular(() => {
            if (this.disposed) {
                return;
            }
            this.fullReconcileRequired ||= fullReconcile;
            this.interactionReconcileRequired ||= fullReconcile;
            this.queueReconcile();
        });
    }

    /** Queue only exact hover/selection mask work, without revisiting regular coverage. */
    private scheduleInteractionReconcile(): void {
        this.ngZone.runOutsideAngular(() => {
            if (this.disposed) {
                return;
            }
            this.interactionReconcileRequired = true;
            this.queueReconcile();
        });
    }

    /** Coalesce full, viewport-only, and interaction-only work into one microtask. */
    private queueReconcile(): void {
        if (this.reconcileQueued) {
            return;
        }
        this.reconcileQueued = true;
        queueMicrotask(() => {
            this.reconcileQueued = false;
            if (this.disposed) {
                return;
            }
            const full = this.fullReconcileRequired;
            this.fullReconcileRequired = false;
            const viewportSignature = this.viewportPresentationSignature();
            const viewportChanged = viewportSignature !==
                this.lastViewportPresentationSignature;
            if (!full && !viewportChanged) {
                if (this.interactionReconcileRequired) {
                    this.reconcileInteractions();
                }
                return;
            }
            this.reconcile();
            this.lastViewportPresentationSignature =
                this.viewportPresentationSignature();
        });
    }

    /** Reconcile semantic masks and authored interaction styles against retained tiles. */
    private reconcileInteractions(): void {
        this.interactionReconcileRequired = false;
        const orderedStyles = [...this.styleService.styles.values()]
            .filter(style => style.visible);
        this.reconcileHighlightLayers(orderedStyles);
        this.lastInteractionViewportSignature =
            this.interactionViewportSignature();
    }

    /**
     * Signature of the viewport inputs used to decide whether demand needs another
     * reconciliation. Regular coverage is versioned by ViewVisualizationState, while
     * integer planning and quantized presentation LOD are explicit because
     * density may change without changing the exact visible tile set.
     * Search coverage is versioned by its StyledMapgetLayer and its density
     * decision is represented once per occupied source level.
     */
    private viewportPresentationSignature(): string {
        const viewState = this.viewState.viewStateFor(this.viewIndex);
        const parts = [String(viewState?.coverageVersion ?? -1)];
        const orderedStyles = [...this.styleService.styles.values()]
            .filter(style => style.visible);
        for (const mapgetLayer of this.mapInfo.mapgetLayers()) {
            if (!this.mapInfo.maps.getMapLayerVisibility(
                this.viewIndex,
                mapgetLayer.mapId,
                mapgetLayer.layerId
            )) {
                continue;
            }
            const level = this.viewState.getEffectiveMapLayerLevel(
                this.viewIndex,
                mapgetLayer.mapId,
                mapgetLayer.layerId
            );
            for (const style of orderedStyles) {
                if (style.featureLayerStyle.hasLayerAffinity(
                    mapgetLayer.layerId
                )) {
                    const plannedLod = this.viewState.styleLod(
                        this.viewIndex,
                        level,
                        style.featureLayerStyle
                    );
                    const presentationLod =
                        this.viewState.stylePresentationLod(
                            this.viewIndex,
                            level,
                            style.featureLayerStyle
                        );
                    parts.push(
                        mapgetLayer.key,
                        style.id,
                        String(plannedLod),
                        String(presentationLod)
                    );
                }
            }
        }
        for (const layer of this.featureSearch
            .searchStyledLayersForView(this.viewIndex)) {
            parts.push(layer.ownerId, String(layer.coverageVersion));
            const levelSamples = new Map<number, number>();
            for (const state of layer.tileStates.values()) {
                if (state.partition.kind !== "tile") {
                    continue;
                }
                const tileId = state.partition.id;
                const level = Number(coreLib.getTileLevel(tileId));
                if (!levelSamples.has(level)) {
                    levelSamples.set(level, tileId);
                }
            }
            for (const [level, tileId] of [...levelSamples]
                .sort(([left], [right]) => left - right)) {
                parts.push(
                    `${level}:` +
                    `${this.featureSearch.shouldRenderSearchStyledLayer(
                        this.viewIndex,
                        layer,
                        tileId
                    ) ? 1 : 0}`
                );
            }
        }
        return parts.join("|");
    }

    /** Reconcile desired regular/search/interaction owners without rebuilding the view. */
    private reconcile(): void {
        const desired = new Map<string, {
            mapgetLayer: MapgetLayer;
            style: ErdblickStyle;
            styleOrder: number;
            partitions: readonly PartitionId[];
            priorityPartitions: readonly PartitionId[];
            options: Record<string, boolean | number | string>;
            plannedLod: number;
            plan: StyleFilterPlan;
            planSignature: string;
            replacementSlot: string;
        }>();
        const hoverDetailCoverage: Array<{
            mapgetLayer: MapgetLayer;
            partitions: readonly PartitionId[];
            priorityPartitions: readonly PartitionId[];
        }> = [];
        const orderedStyles = [...this.styleService.styles.values()]
            .filter(style => style.visible);
        const vertices = this.viewState.state.verticesState.getValue(this.viewIndex);
        const preview = this.inspection.geometryPreview.value;
        const previewAddress = preview ? parseMapPartitionKey(coreLib, preview.mapTileKey) : null;
        const addDisplay = (mapgetLayer: MapgetLayer, plan: StyleFilterPlan, signature: string,
                            coverage: readonly PartitionId[], purpose: "/preview" | "/view") => {
            if (!plan.channels.length) return;
            const style = this.geometryDisplayStyle ??= createGeometryDisplayStyle();
            const key = this.regularKey(mapgetLayer, style, signature) + purpose;
            desired.set(key, {
                mapgetLayer, style, styleOrder: orderedStyles.length + 1, partitions: coverage, priorityPartitions: coverage,
                options: {}, plannedLod: MAX_STYLE_LOD, plan, planSignature: signature,
                replacementSlot: this.regularReplacementSlot(mapgetLayer, style) + purpose
            });
        };
        let previewCovered = false;
        for (const mapgetLayer of this.mapInfo.mapgetLayers()) {
            if (!this.mapInfo.maps.getMapLayerVisibility(
                this.viewIndex,
                mapgetLayer.mapId,
                mapgetLayer.layerId
            )) {
                continue;
            }
            const level = this.viewState.getEffectiveMapLayerLevel(
                this.viewIndex,
                mapgetLayer.mapId,
                mapgetLayer.layerId
            );
            const visibleTileIds = this.viewState.visibleTileIdsForLevel(this.viewIndex, level);
            const partitions = mapgetLayer.partitionKind === "object"
                ? this.objectPartitionsForViewport(mapgetLayer)
                : this.tilePartitionsForCoverage(visibleTileIds);
            const selectorGroups: GeometryDisplaySelector[][] = [];
            for (let styleOrder = 0; styleOrder < orderedStyles.length; ++styleOrder) {
                const style = orderedStyles[styleOrder];
                if (!style.featureLayerStyle.hasLayerAffinity(mapgetLayer.layerId)) {
                    continue;
                }
                const plannedLod = this.viewState.styleLod(
                    this.viewIndex,
                    level,
                    style.featureLayerStyle
                );
                const plan = this.mapInfo.planStyleFilter(
                    style.featureLayerStyle,
                    mapgetLayer.mapId,
                    mapgetLayer.layerId,
                    coreLib.HighlightMode.NO_HIGHLIGHT.value,
                    plannedLod
                ) as StyleFilterPlan;
                // One preference controls both server and worker sampling. An authored
                // quota must not silently discard more points than the user selected.
                const pointCloud = this.renderService.pointCloudPolicy;
                for (const channel of plan.channels) {
                    if (channel.pointCloudMaxPoints !== undefined) {
                        channel.pointCloudMaxPoints = pointCloud.enabled ? pointCloud.maxPoints : 0;
                    }
                }
                if (!plan.channels.length) {
                    continue;
                }
                const planSignature = this.filterPlanSignature(plan);
                const key = this.regularKey(
                    mapgetLayer,
                    style,
                    planSignature
                );
                const options = this.mapInfo.maps.getLayerStyleOptions(
                    this.viewIndex,
                    mapgetLayer.mapId,
                    mapgetLayer.layerId,
                    style.id
                ) ?? {};
                if (vertices) {
                    const byLayer = this.geometrySelectors.get(style) ?? new WeakMap();
                    this.geometrySelectors.set(style, byLayer);
                    const stamp = JSON.stringify([plannedLod, planSignature, options]);
                    let cached = byLayer.get(mapgetLayer);
                    if (cached?.key !== stamp) {
                        const types = [...new Set(plan.channels.flatMap(channel => channel.featureTypes))];
                        const bindings = Object.fromEntries(style.options.map(option => [option.id, option.defaultValue]));
                        Object.assign(bindings, options);
                        cached = {key: stamp, selectors: JSON.parse(style.featureLayerStyle.geometryDisplaySelectors(
                            JSON.stringify(types), JSON.stringify(bindings), plannedLod)) as GeometryDisplaySelector[]};
                        byLayer.set(mapgetLayer, cached);
                    }
                    selectorGroups.push(cached.selectors);
                }
                desired.set(key, {
                    mapgetLayer,
                    style,
                    styleOrder,
                    partitions,
                    priorityPartitions: partitions,
                    options,
                    plannedLod,
                    plan,
                    planSignature,
                    replacementSlot: this.regularReplacementSlot(
                        mapgetLayer,
                        style
                    )
                });
            }
            if (vertices) {
                // Most pans change only coverage. Reuse the union and its filter signature
                // until a contributing paint, its bindings, its LOD or a view switch changes.
                let cached = this.geometryPlans.get(mapgetLayer);
                if (!cached || cached.groups.length !== selectorGroups.length || cached.groups.some((group, i) => group !== selectorGroups[i])) {
                    const plan = geometryDisplayPlan(selectorGroups.flat());
                    cached = {groups: selectorGroups, plan, signature: this.filterPlanSignature(plan)};
                    this.geometryPlans.set(mapgetLayer, cached);
                }
                addDisplay(mapgetLayer, cached.plan, cached.signature, partitions, "/view");
                if (preview && previewAddress && previewAddress[0] === mapgetLayer.mapId &&
                    previewAddress[1] === mapgetLayer.layerId && this.geometryDisplayStyle) {
                    const owner = this.styledLayers.get(this.regularKey(mapgetLayer, this.geometryDisplayStyle, cached.signature) + "/view");
                    const key = owner?.visualizationKeyByPartition.get(partitionKey(previewAddress[2]));
                    // All original vertices of an eligible geometry arrive together. Finding
                    // its first square means the tree can reuse the resident geometry as-is.
                    if (owner && key) previewCovered = owner.visualizations.get(key)?.hasLocalInteractionTarget({
                        mapTileKey: preview.mapTileKey, featureId: formatFeatureInspectionTarget({
                            ...preview, scope: "shapepoint", pointIndex: 0
                        })
                    }) ?? false;
                }
            }
            hoverDetailCoverage.push({
                mapgetLayer,
                partitions,
                priorityPartitions: partitions
            });
        }
        if (preview && previewAddress && !previewCovered) {
            const layer = this.mapInfo.mapgetLayer(previewAddress[0], previewAddress[1]);
            if (layer?.sourceId === preview.sourceId) {
                const plan = geometryPreviewPlan(preview);
                addDisplay(layer, plan, this.filterPlanSignature(plan), [previewAddress[2]], "/preview");
            }
        }
        this.hoverDetails.reconcileView(this.viewIndex, hoverDetailCoverage);

        // A fast LOD reversal can reuse the still-present retiring owner
        // before the current successor is retired in the pass below.
        for (const [key, next] of desired) {
            if (this.styledLayers.has(key)) {
                continue;
            }
            const fallback =
                this.retiringRegularLayers.get(next.replacementSlot);
            if (!fallback || fallback.key !== key ||
                fallback.owned.layer.style !== next.style ||
                fallback.owned.layer.mapgetLayer !== next.mapgetLayer) {
                continue;
            }
            this.retiringRegularLayers.delete(next.replacementSlot);
            fallback.owned.layer.setSuspended(false);
            this.styledLayers.set(key, fallback.owned);
        }

        for (const [key, owned] of [...this.styledLayers]) {
            if (owned.layer.identity.presentationKind !== "regular") {
                continue;
            }
            const next = desired.get(key);
            if (next && owned.layer.style === next.style &&
                owned.layer.mapgetLayer === next.mapgetLayer) {
                continue;
            }
            this.styledLayers.delete(key);
            const replacementSlot = owned.replacementSlot;
            const replacement = replacementSlot
                ? [...desired.entries()].find(
                    ([, candidate]) =>
                        candidate.replacementSlot === replacementSlot
                )
                : undefined;
            // Sampling edits are also how users reduce memory pressure. Keeping
            // the old cloud until its replacement fits can prevent that reduction.
            const samplingChanged = replacement && owned.layer.filterPlan.channels.some(
                (channel, index) => channel.pointCloudMaxPoints !==
                    replacement[1].plan.channels[index]?.pointCloudMaxPoints
            );
            if (owned.layer.style !== this.geometryDisplayStyle && replacementSlot && replacement &&
                replacement[0] !== key && !samplingChanged) {
                this.retainAsRegularFallback(
                    replacementSlot,
                    key,
                    owned
                );
            } else {
                this.destroyOwnedLayer(owned);
            }
        }

        for (const [key, next] of desired) {
            let owned = this.styledLayers.get(key);
            if (!owned) {
                try {
                    const layer = new StyledMapgetLayer(
                        {
                            viewIndex: this.viewIndex,
                            mapId: next.mapgetLayer.mapId,
                            layerId: next.mapgetLayer.layerId,
                            presentationKind: "regular",
                            presentationInstanceId:
                                `${next.style.id}:${this.styleVersion(next.style)}` +
                                `/p${next.planSignature}`
                        },
                        next.mapgetLayer,
                        next.style,
                        next.options,
                        this.mapInfo,
                        this.tileStream,
                        coreLib.HighlightMode.NO_HIGHLIGHT,
                        next.plannedLod,
                        next.plan
                    );
                    if (!layer.filterPlan.channels.length) {
                        layer.dispose();
                        continue;
                    }
                    owned = {
                        layer,
                        subscription: this.subscribeToStyledLayer(layer),
                        visualizations: new Map(),
                        visualizationKeyByPartition: new Map(),
                        pendingPartitions: new Map(),
                        disposeLayer: true,
                        replacementSlot: next.replacementSlot,
                        replacementPartitionKeys: new Set(
                            next.priorityPartitions.map(partitionKey)
                        )
                    };
                    this.styledLayers.set(key, owned);
                } catch (error) {
                    console.error("Failed to create StyledMapgetLayer.", error);
                    continue;
                }
            }
            owned.layer.styleOrder = next.styleOrder;
            owned.replacementPartitionKeys =
                new Set(next.priorityPartitions.map(partitionKey));
            owned.layer.setOptions(next.options);
            this.setRegularCoverage(owned.layer, next.partitions, next.priorityPartitions);
            this.reconcileOwnedVisualizations(owned);
            this.releaseRegularFallbackWhenReady(owned);
        }

        const desiredReplacementSlots = new Set(
            [...desired.values()].map(next => next.replacementSlot)
        );
        for (const [slot, fallback] of
            [...this.retiringRegularLayers]) {
            if (desiredReplacementSlots.has(slot)) {
                continue;
            }
            this.retiringRegularLayers.delete(slot);
            this.destroyOwnedLayer(fallback.owned);
        }

        this.reconcileSearchLayers(orderedStyles.length);
        const interactionViewportSignature =
            this.interactionViewportSignature();
        if (this.interactionReconcileRequired ||
            interactionViewportSignature !==
            this.lastInteractionViewportSignature) {
            this.interactionReconcileRequired = false;
            this.reconcileHighlightLayers(orderedStyles);
            this.lastInteractionViewportSignature =
                interactionViewportSignature;
        }
        this.occupancyChanged.next();
        this.diagnostics.notifyChanged();
    }

    /** Routes high-volume tile events through the non-Angular render pipeline. */
    private subscribeToStyledLayer(layer: StyledMapgetLayer): Subscription {
        return layer.events.subscribe(event =>
            this.ngZone.runOutsideAngular(() =>
                this.handleStyledLayerEvent(layer, event))
        );
    }

    /** Turn immutable filter events into singleton visualization lifecycle changes. */
    private handleStyledLayerEvent(
        layer: StyledMapgetLayer,
        event: StyledMapgetLayerEvent
    ): void {
        const owned = [...this.styledLayers.values()].find(candidate => candidate.layer === layer);
        if (!owned) {
            return;
        }
        if (event.type === "tile-ready") {
            this.reconcileReadyTile(owned, event.state);
            this.occupancyChanged.next();
            this.diagnostics.notifyChanged();
            return;
        }
        if (event.type === "tiles-removed") {
            this.removeTileVisualizations(owned, event.states);
            this.occupancyChanged.next();
            this.diagnostics.notifyChanged();
            return;
        }
        if (event.type === "tiles-pending") {
            this.occupancyChanged.next();
            this.diagnostics.notifyChanged();
            return;
        }
        if (event.type === "status" &&
            ["Success", "Failed", "Aborted"].includes(event.status.state)) {
            this.reconcileOwnedVisualizations(owned);
        }
        if (event.type === "error") {
            this.occupancyChanged.next();
            this.diagnostics.notifyLayerErrors(this.viewIndex, layer);
            return;
        }
        if (event.type === "status") {
            this.occupancyChanged.next();
            this.diagnostics.notifyChanged();
        }
    }

    /** Retire one filter owner and every GPU/GLTF contribution it controls. */
    private destroyOwnedLayer(owned: OwnedStyledLayer): void {
        owned.subscription.unsubscribe();
        this.clearOwnedVisualizations(owned);
        if (owned.disposeLayer) {
            owned.layer.dispose();
        }
    }

    /** Releases every render and attachment resource while retaining the transport owner. */
    private clearOwnedVisualizations(owned: OwnedStyledLayer): void {
        const hadInstalledVisualizations = owned.visualizations.size > 0;
        for (const tileId of [...owned.pendingPartitions.keys()]) {
            this.discardPendingTile(owned, tileId);
        }
        for (const visualization of owned.visualizations.values()) {
            this.pendingVisualizationRenders.delete(visualization);
            this.localInteractionVisualizationsWithOverlays.delete(
                visualization
            );
            visualization.destroy(this.sceneHandle);
        }
        owned.visualizations.clear();
        owned.visualizationKeyByPartition.clear();
        if (hadInstalledVisualizations) {
            this.scheduleInteractionPresenceReconcile(owned.layer);
        }
    }

    /**
     * Suspend one retiring regular owner and retain its existing presentation as
     * fallback. This does not require all of its tiles to have finished rendering.
     */
    private retainAsRegularFallback(
        slot: string,
        key: string,
        owned: OwnedStyledLayer
    ): void {
        const previous = this.retiringRegularLayers.get(slot);
        if (previous && previous.owned !== owned) {
            this.destroyOwnedLayer(previous.owned);
        }
        owned.layer.setSuspended(true);
        this.retiringRegularLayers.set(slot, { key, owned });
    }

    /**
     * Retires the old owner only after every visible successor tile has its
     * current immutable value installed in a Deck contribution.
     */
    private releaseRegularFallbackWhenReady(
        owned: OwnedStyledLayer
    ): void {
        const slot = owned.replacementSlot;
        if (!slot) {
            return;
        }
        const fallback = this.retiringRegularLayers.get(slot);
        if (!fallback || fallback.owned === owned) {
            return;
        }
        if (!this.regularReplacementIsReady(owned)) {
            return;
        }
        this.retiringRegularLayers.delete(slot);
        this.destroyOwnedLayer(fallback.owned);
    }

    /** Require every demanded successor tile to be visibly installed before handover. */
    private regularReplacementIsReady(
        owned: OwnedStyledLayer
    ): boolean {
        if (!owned.replacementPartitionKeys.size) {
            return true;
        }
        if (!this.sceneHandle) {
            return false;
        }
        for (const tileId of owned.replacementPartitionKeys) {
            const state = owned.layer.tileStates.get(tileId);
            const visualizationKey =
                owned.visualizationKeyByPartition.get(tileId);
            const visualization = visualizationKey
                ? owned.visualizations.get(visualizationKey)
                : undefined;
            if (!state || state.status !== "ready" ||
                !visualization?.isCurrentPresentationInstalled()) {
                return false;
            }
        }
        return true;
    }

    /** Build the immutable transport-owner key for one regular style incarnation. */
    private regularKey(
        mapgetLayer: MapgetLayer,
        style: ErdblickStyle,
        planSignature: string
    ): string {
        return [
            mapgetLayer.key,
            "regular",
            `${style.id}:${this.styleVersion(style)}`,
            `p${planSignature}`
        ].join("/");
    }

    /** Hash one immutable server-filter plan for owner reuse across equivalent LODs. */
    private filterPlanSignature(plan: StyleFilterPlan): string {
        return sipHash64Hex(JSON.stringify(plan));
    }

    /** Build the stable handover slot shared by successive style incarnations. */
    private regularReplacementSlot(
        mapgetLayer: MapgetLayer,
        style: ErdblickStyle
    ): string {
        return `${mapgetLayer.key}/regular/${style.id}`;
    }

    /**
     * Identifies one parsed stylesheet incarnation.
     *
     * The stable style id intentionally remains the replacement slot, while
     * transport owners must change whenever presentation semantics change.
     * Otherwise a style edit can recreate a layer under a still-retiring
     * filter subscription and wait forever for generation one.
     */
    private styleVersion(style: ErdblickStyle): string {
        return style.sourceRef?.sourceHash ?? sipHash64Hex(style.source);
    }

    /** Reconciles service-owned search presentations into this view. */
    private reconcileSearchLayers(styleOrderBase: number): void {
        const layers = this.featureSearch.searchStyledLayersForView(this.viewIndex);
        const desired = new Map(
            layers.map(layer => [this.searchKey(layer), layer])
        );

        for (const [key, owned] of [...this.styledLayers]) {
            if (owned.disposeLayer) {
                continue;
            }
            if (desired.get(key) === owned.layer) {
                continue;
            }
            this.styledLayers.delete(key);
            this.destroyOwnedLayer(owned);
        }

        layers.forEach((layer, index) => {
            const key = this.searchKey(layer);
            let owned = this.styledLayers.get(key);
            if (!owned) {
                owned = {
                    layer,
                    subscription: this.subscribeToStyledLayer(layer),
                    visualizations: new Map(),
                    visualizationKeyByPartition: new Map(),
                    pendingPartitions: new Map(),
                    disposeLayer: false,
                    replacementSlot: null,
                    replacementPartitionKeys: new Set()
                };
                this.styledLayers.set(key, owned);
            }
            layer.styleOrder = styleOrderBase + index;
            this.reconcileOwnedVisualizations(owned);
        });
    }

    /** Keep each service-owned search presentation independently addressable. */
    private searchKey(layer: StyledMapgetLayer): string {
        return `search/${layer.ownerId}`;
    }

    /**
     * Reconcile hover and selection bundles. Use local masks for retained semantic
     * targets and immutable filter owners for authored interaction geometry.
     * Whole-feature relation rules remain additive.
     */
    private reconcileHighlightLayers(orderedStyles: readonly ErdblickStyle[]): void {
        const selectedTargets = this.inspection.selectionIdsTopic.getValue()
            .flatMap(panel => panel.features);
        const groups: Array<{
            kind: "selection" | "hover";
            id: string;
            color?: string;
            features: TileFeatureId[];
            mode: typeof coreLib.HighlightMode.SELECTION_HIGHLIGHT;
        }> = [
                ...this.inspection.selectionIdsTopic.getValue().map(
                    (panel: InspectionPanelModel<TileFeatureId>) => ({
                        kind: "selection" as const,
                        id: String(panel.id),
                        color: panel.color,
                        features: panel.features,
                        mode: coreLib.HighlightMode.SELECTION_HIGHLIGHT
                    })
                ),
                {
                    kind: "hover",
                    id: "current",
                    // Selection dominates hover only for the exact same semantic
                    // target. Nested attribute/validity rows remain hoverable so
                    // their authored inspection visualizations can still run.
                    features: this.inspection.hoverIdsTopic.getValue().filter(
                        hovered => !selectedTargets.some(selected =>
                            tileFeatureInteractionTargetsEqual(
                                hovered,
                                selected))),
                    mode: coreLib.HighlightMode.HOVER_HIGHLIGHT
                }
            ];
        const desired = new Map<string, {
            mapgetLayer: MapgetLayer;
            style: ErdblickStyle;
            mode: typeof coreLib.HighlightMode.SELECTION_HIGHLIGHT;
            presentationKind: "selection" | "hover";
            presentationId: string;
            options: Record<string, boolean | number | string>;
            plan: StyleFilterPlan;
            partitions: PartitionId[];
            roots: Array<{ partition: PartitionId; featureId: string }>;
            pointSourceId?: string;
            styleOrder: number;
            plannedLod: number;
        }>();
        const localOverlaysByLayer = new Map<
            string,
            Map<string, TileSubsetInteractionOverlay>
        >();

        for (const group of groups) {
            const byLayer = new Map<string, {
                mapgetLayer: MapgetLayer;
                features: Array<TileFeatureId & { partition: PartitionId }>;
            }>();
            for (const feature of group.features) {
                const resolved = this.resolveInteractionTargetLayer(feature);
                if (!resolved) {
                    continue;
                }
                const { mapgetLayer, partition } = resolved;
                let entry = byLayer.get(mapgetLayer.key);
                if (!entry) {
                    entry = { mapgetLayer, features: [] };
                    byLayer.set(mapgetLayer.key, entry);
                }
                if (!entry.features.some(candidate =>
                    candidate.mapTileKey === feature.mapTileKey &&
                    candidate.featureId === feature.featureId
                )) {
                    entry.features.push({ ...feature, partition });
                }
            }

            for (const { mapgetLayer, features } of byLayer.values()) {
                let hasAuthoredEffect = false;
                for (let styleIndex = 0;
                    styleIndex < orderedStyles.length;
                    ++styleIndex) {
                    const style = orderedStyles[styleIndex];
                    if (!this.hasInteractionLayerAffinity(
                        style,
                        mapgetLayer.layerId
                    )) {
                        continue;
                    }
                    const options = {
                        ...(this.mapInfo.maps.getLayerStyleOptions(
                            this.viewIndex,
                            mapgetLayer.mapId,
                            mapgetLayer.layerId,
                            style.id
                        ) ?? {})
                    };
                    if (group.color) {
                        options["selectableFeatureHighlightColor"] = group.color;
                    }
                    const remoteAllowed = group.kind !== "hover" ||
                        this.inspection.remoteHoverHighlightAllowed;
                    const targetLevel = features[0].partition.kind === "tile"
                        ? Number(coreLib.getTileLevel(
                            features[0].partition.id
                        ))
                        : this.viewState.getEffectiveMapLayerLevel(
                            this.viewIndex,
                            mapgetLayer.mapId,
                            mapgetLayer.layerId
                        );
                    const plannedLod = this.viewState.styleLod(
                        this.viewIndex,
                        targetLevel,
                        style.featureLayerStyle
                    );
                    const optionsSignature = sipHash64Hex(
                        JSON.stringify(options)
                    );
                    const effect = this.interactionEffect(
                        style,
                        group.mode,
                        options,
                        optionsSignature
                    );
                    const localTargetKeys = new Set(
                        effect
                            ? features
                                .filter(feature =>
                                    this.hasLocalInteractionTarget(
                                        mapgetLayer,
                                        feature
                                    ))
                                .map(interactionTargetKey)
                            : []
                    );
                    let rawPlan: StyleFilterPlan | null = null;
                    let remotePlans: ReturnType<
                        typeof planRemoteInteractionHighlights
                    > = [];
                    if (remoteAllowed) {
                        rawPlan = this.interactionFilterPlan(
                            style,
                            mapgetLayer,
                            group.mode,
                            plannedLod
                        );
                        if (rawPlan) {
                            remotePlans = planRemoteInteractionHighlights(
                                rawPlan,
                                features,
                                { localTargetKeys }
                            );
                        }
                    }
                    if (effect) {
                        hasAuthoredEffect = true;
                        const overlayId = [
                            group.kind,
                            group.id,
                            style.id,
                            this.styleVersion(style),
                            optionsSignature
                        ].join(":");
                        let byId = localOverlaysByLayer.get(mapgetLayer.key);
                        if (!byId) {
                            byId = new Map();
                            localOverlaysByLayer.set(mapgetLayer.key, byId);
                        }
                        for (const feature of features) {
                            // An exact target already materialized by a regular
                            // or search presentation uses the local compositor.
                            // Authored geometry is the fallback only while that
                            // target is absent from the retained scene. Relation
                            // rules on a whole feature remain additive and do
                            // not replace this local host-feature highlight.
                            if (rawPlan &&
                                hasAuthoredInteractionHighlight(
                                    rawPlan,
                                    feature
                                ) &&
                                !localTargetKeys.has(
                                    interactionTargetKey(feature)
                                )) {
                                continue;
                            }
                            const existing = byId.get(overlayId);
                            if (existing) {
                                if (!existing.targets.some(target =>
                                    interactionTargetKey(target) ===
                                    interactionTargetKey(feature))) {
                                    byId.set(overlayId, {
                                        ...existing,
                                        targets: [...existing.targets, feature]
                                    });
                                }
                            }
                            else {
                                byId.set(overlayId, {
                                    id: overlayId,
                                    targets: [feature],
                                    effect,
                                    order: styleIndex +
                                        (group.kind === "hover"
                                            ? INTERACTION_STYLE_ORDER_BASE + 1_000
                                            : INTERACTION_STYLE_ORDER_BASE)
                                });
                            }
                        }
                    }
                    // StyledMapgetLayer plans are immutable. Presence changes
                    // must therefore replace the remote owner even when the
                    // interaction targets and style options did not change.
                    for (const remotePlan of remotePlans) {
                        if (remotePlan.sourceId !== undefined && remotePlan.sourceId !== mapgetLayer.sourceId) continue;
                        const identitySignature = sipHash64Hex(JSON.stringify({
                            filterPlan: remotePlan.plan,
                            partitions: remotePlan.partitions,
                            roots: remotePlan.roots,
                            sourceId: remotePlan.sourceId,
                            options
                        }));
                        const presentationId = [
                            group.id,
                            style.id,
                            this.styleVersion(style),
                            identitySignature
                        ].join(":");
                        const key = [
                            mapgetLayer.key,
                            group.kind,
                            presentationId
                        ].join("/");
                        desired.set(key, {
                            mapgetLayer,
                            style,
                            mode: group.mode,
                            presentationKind: group.kind,
                            presentationId,
                            options,
                            plan: remotePlan.plan,
                            partitions: remotePlan.partitions,
                            roots: remotePlan.roots,
                            pointSourceId: remotePlan.sourceId,
                            styleOrder: styleIndex +
                                (group.kind === "hover"
                                    ? INTERACTION_STYLE_ORDER_BASE + 1_000
                                    : INTERACTION_STYLE_ORDER_BASE),
                            plannedLod
                        });
                    }
                }
                if (group.kind === "hover" && !hasAuthoredEffect && this.geometryDisplayStyle) {
                    const vertices = features.filter(feature => parseFeatureInspectionTarget(feature.featureId).scope === "shapepoint");
                    if (vertices.length) {
                        const effect = this.interactionEffect(this.geometryDisplayStyle, group.mode, {}, "");
                        if (effect) {
                            const overlays = localOverlaysByLayer.get(mapgetLayer.key) ?? new Map();
                            overlays.set("view-vertex-hover", {id: "view-vertex-hover", targets: vertices,
                                geometryDisplayOnly: true, effect, order: INTERACTION_STYLE_ORDER_BASE});
                            localOverlaysByLayer.set(mapgetLayer.key, overlays);
                        }
                    }
                }
            }
        }

        const preview = this.inspection.geometryPreview.value;
        if (preview && this.geometryDisplayStyle) {
            const target = {mapTileKey: preview.mapTileKey, featureId: preview.baseFeatureId};
            const layer = this.resolveInteractionTargetLayer(target)?.mapgetLayer;
            const effect = this.interactionEffect(this.geometryDisplayStyle, coreLib.HighlightMode.HOVER_HIGHLIGHT, {}, "");
            if (layer && effect) {
                const overlays = localOverlaysByLayer.get(layer.key) ?? new Map();
                overlays.set("geometry-vertex-hover", {
                    id: "geometry-vertex-hover", targets: [target], vertexGeometry: preview,
                    geometryDisplayOnly: true, effect, order: INTERACTION_STYLE_ORDER_BASE
                });
                localOverlaysByLayer.set(layer.key, overlays);
            }
        }

        for (const [key, owned] of [...this.styledLayers]) {
            const kind = owned.layer.identity.presentationKind;
            if (kind !== "selection" && kind !== "hover") {
                continue;
            }
            const next = desired.get(key);
            if (next &&
                owned.layer.style === next.style &&
                owned.layer.mapgetLayer === next.mapgetLayer) {
                continue;
            }
            this.styledLayers.delete(key);
            this.destroyOwnedLayer(owned);
        }

        for (const [key, next] of desired) {
            let owned = this.styledLayers.get(key);
            if (!owned) {
                try {
                    const layer = new StyledMapgetLayer(
                        {
                            viewIndex: this.viewIndex,
                            mapId: next.mapgetLayer.mapId,
                            layerId: next.mapgetLayer.layerId,
                            presentationKind: next.presentationKind,
                            presentationInstanceId: next.presentationId
                        },
                        next.mapgetLayer,
                        next.style,
                        next.options,
                        this.mapInfo,
                        this.tileStream,
                        next.mode,
                        next.plannedLod,
                        next.plan,
                        next.pointSourceId
                    );
                    owned = {
                        layer,
                        subscription: this.subscribeToStyledLayer(layer),
                        visualizations: new Map(),
                        visualizationKeyByPartition: new Map(),
                        pendingPartitions: new Map(),
                        disposeLayer: true,
                        replacementSlot: null,
                        replacementPartitionKeys: new Set()
                    };
                    this.styledLayers.set(key, owned);
                } catch (error) {
                    console.error("Failed to create highlight presentation.", error);
                    continue;
                }
            }
            owned.layer.styleOrder = next.styleOrder;
            owned.layer.setPartitionCoverage(
                next.partitions,
                next.partitions,
                next.roots
            );
            this.reconcileOwnedVisualizations(owned);
        }

        this.localInteractionOverlaysByLayer = new Map(
            [...localOverlaysByLayer].map(([layerKey, overlays]) => [
                layerKey,
                [...overlays.values()]
            ])
        );
        const nextVisualizations = this.localInteractionVisualizations(
            localOverlaysByLayer
        );
        for (const visualization of
            this.localInteractionVisualizationsWithOverlays) {
            if (!nextVisualizations.has(visualization)) {
                visualization.setInteractionOverlays([]);
            }
        }
        this.localInteractionVisualizationsWithOverlays.clear();
        for (const visualization of nextVisualizations) {
            this.applyLocalInteractionOverlays(visualization);
        }
    }

    /** Memoizes the immutable layer-affinity query across hover targets. */
    private hasInteractionLayerAffinity(
        style: ErdblickStyle,
        layerId: string
    ): boolean {
        let byLayer = this.interactionLayerAffinityCache.get(style);
        if (!byLayer) {
            byLayer = new Map();
            this.interactionLayerAffinityCache.set(style, byLayer);
        }
        const cached = byLayer.get(layerId);
        if (cached !== undefined) {
            return cached;
        }
        const affinity = style.featureLayerStyle.hasLayerAffinity(layerId);
        byLayer.set(layerId, affinity);
        return affinity;
    }

    /** Memoizes schema-dependent interaction plans until datasource metadata changes. */
    private interactionFilterPlan(
        style: ErdblickStyle,
        mapgetLayer: MapgetLayer,
        mode: typeof coreLib.HighlightMode.SELECTION_HIGHLIGHT,
        lod: number
    ): StyleFilterPlan | null {
        let byContext = this.interactionFilterPlanCache.get(style);
        if (!byContext) {
            byContext = new Map();
            this.interactionFilterPlanCache.set(style, byContext);
        }
        const key = [
            mapgetLayer.key,
            mode.value,
            lod
        ].join("\n");
        if (byContext.has(key)) {
            return byContext.get(key) ?? null;
        }
        let plan: StyleFilterPlan | null = null;
        if (style.featureLayerStyle.supportsHighlightMode(mode)) {
            const candidate = this.mapInfo.planStyleFilter(
                style.featureLayerStyle,
                mapgetLayer.mapId,
                mapgetLayer.layerId,
                mode.value,
                lod
            ) as StyleFilterPlan;
            if (candidate.valid && candidate.channels.length) {
                plan = candidate;
            }
        }
        byContext.set(key, plan);
        return plan;
    }

    /** Memoizes one expression-free interaction material per style option state. */
    private interactionEffect(
        style: ErdblickStyle,
        mode: typeof coreLib.HighlightMode.SELECTION_HIGHLIGHT,
        options: Readonly<Record<string, boolean | number | string>>,
        optionsSignature: string
    ): DeckInteractionEffect | null {
        let byContext = this.interactionEffectCache.get(style);
        if (!byContext) {
            byContext = new Map();
            this.interactionEffectCache.set(style, byContext);
        }
        const key = `${mode.value}\n${optionsSignature}`;
        if (byContext.has(key)) {
            return byContext.get(key) ?? null;
        }
        const effect = resolveDeckInteractionEffect(
            style.featureLayerStyle,
            mode,
            options
        );
        byContext.set(key, effect);
        return effect;
    }

    /** Retire changed-map work before its parser metadata is replaced; keep sibling scenes live. */
    private retireDataSources(mapIds: readonly string[]): void {
        for (const [key, owned] of this.styledLayers) {
            if (mapIds.includes(owned.layer.mapgetLayer.mapId)) {
                this.destroyOwnedLayer(owned);
                this.styledLayers.delete(key);
            }
        }
        for (const [key, fallback] of this.retiringRegularLayers) {
            if (mapIds.includes(fallback.owned.layer.mapgetLayer.mapId)) {
                this.destroyOwnedLayer(fallback.owned);
                this.retiringRegularLayers.delete(key);
            }
        }
        this.interactionLayerAffinityCache = new WeakMap();
        this.interactionFilterPlanCache = new WeakMap();
        this.interactionEffectCache = new WeakMap();
    }

    /** Apply retained semantic overlays only to targets present in one rendered contribution. */
    private applyLocalInteractionOverlays(
        visualization: TileSubsetLayerVisualization
    ): void {
        const kind = visualization.owner.identity.presentationKind;
        if (kind !== "regular" && kind !== "search") {
            return;
        }
        const overlays = this.localInteractionOverlaysByLayer.get(
            visualization.owner.mapgetLayer.key
        ) ?? [];
        const applicable = overlays.flatMap(overlay => {
            if (overlay.geometryDisplayOnly && visualization.owner.style !== this.geometryDisplayStyle) return [];
            if (overlay.vertexGeometry) {
                return overlay.vertexGeometry.mapTileKey === visualization.state.mapTileKey ? [overlay] : [];
            }
            const targets = overlay.targets.filter(target => visualization.hasLocalInteractionTarget(target));
            return targets.length ? [{ ...overlay, targets }] : [];
        });
        visualization.setInteractionOverlays(applicable);
        if (applicable.length) {
            this.localInteractionVisualizationsWithOverlays.add(visualization);
        } else {
            this.localInteractionVisualizationsWithOverlays.delete(visualization);
        }
    }

    /** Resolve only tile visualizations named by the next request-free local masks. */
    private localInteractionVisualizations(
        overlaysByLayer: ReadonlyMap<
            string,
            ReadonlyMap<string, TileSubsetInteractionOverlay>
        >
    ): Set<TileSubsetLayerVisualization> {
        const result = new Set<TileSubsetLayerVisualization>();
        const partitionKeysByLayer = new Map<string, Set<string>>();
        for (const [layerKey, overlays] of overlaysByLayer) {
            const partitionKeys = new Set<string>();
            for (const overlay of overlays.values()) {
                for (const target of overlay.targets) {
                    const parsed = this.parseFeaturePartition(target);
                    if (parsed) {
                        partitionKeys.add(partitionKey(parsed.partition));
                    }
                }
            }
            if (partitionKeys.size) {
                partitionKeysByLayer.set(layerKey, partitionKeys);
            }
        }
        const collect = (owned: OwnedStyledLayer) => {
            const kind = owned.layer.identity.presentationKind;
            const partitionKeys = partitionKeysByLayer.get(
                owned.layer.mapgetLayer.key
            );
            if ((kind !== "regular" && kind !== "search") ||
                !partitionKeys) {
                return;
            }
            for (const key of partitionKeys) {
                const visualizationKey =
                    owned.visualizationKeyByPartition.get(key);
                const visualization = visualizationKey
                    ? owned.visualizations.get(visualizationKey)
                    : undefined;
                if (visualization) {
                    result.add(visualization);
                }
            }
        };
        for (const owned of this.styledLayers.values()) {
            collect(owned);
        }
        for (const { owned } of this.retiringRegularLayers.values()) {
            collect(owned);
        }
        return result;
    }

    /** Resolve one exact interaction target independently of base-layer visibility. */
    private resolveInteractionTargetLayer(feature: TileFeatureId): {
        mapgetLayer: MapgetLayer;
        partition: PartitionId;
    } | null {
        const parsed = this.parseFeaturePartition(feature);
        if (!parsed) {
            return null;
        }
        const { mapId, layerId, partition } = parsed;
        const mapgetLayer = this.mapInfo.mapgetLayer(mapId, layerId);
        if (!mapgetLayer) {
            return null;
        }
        // A hidden ordinary layer has no local contribution by definition;
        // its exact selected/hovered tile is therefore authored-fallback
        // demand, not ineligible interaction demand.
        return { mapgetLayer, partition };
    }

    /** Test exact entity presence in any regular/search contribution for this map layer. */
    private hasLocalInteractionTarget(
        mapgetLayer: MapgetLayer,
        target: TileFeatureId
    ): boolean {
        const parsed = this.parseFeaturePartition(target);
        if (!parsed || parsed.mapId !== mapgetLayer.mapId ||
            parsed.layerId !== mapgetLayer.layerId) {
            return false;
        }
        const matches = (owned: OwnedStyledLayer): boolean => {
            const kind = owned.layer.identity.presentationKind;
            if ((kind !== "regular" && kind !== "search") ||
                owned.layer.mapgetLayer.key !== mapgetLayer.key) {
                return false;
            }
            const visualizationKey =
                owned.visualizationKeyByPartition.get(
                    partitionKey(parsed.partition)
                );
            const visualization = visualizationKey
                ? owned.visualizations.get(visualizationKey)
                : undefined;
            return visualization?.hasLocalInteractionTarget(target) ?? false;
        };
        for (const owned of this.styledLayers.values()) {
            if (matches(owned)) {
                return true;
            }
        }
        return [...this.retiringRegularLayers.values()]
            .some(({ owned }) => matches(owned));
    }

    /** Re-evaluate local-versus-authored highlighting after scene geometry changes. */
    private scheduleInteractionPresenceReconcile(
        layer: StyledMapgetLayer,
        changedPartitionKey?: string
    ): void {
        const kind = layer.identity.presentationKind;
        if (kind !== "regular" && kind !== "search") {
            return;
        }
        const matchesChangedPresentation = (target: TileFeatureId) => {
            const parsed = this.parseFeaturePartition(target);
            return parsed?.mapId === layer.mapgetLayer.mapId &&
                parsed.layerId === layer.mapgetLayer.layerId &&
                (changedPartitionKey === undefined ||
                    partitionKey(parsed.partition) === changedPartitionKey);
        };
        if (this.geometryDisplayStyle && layer.style === this.geometryDisplayStyle &&
            layer.filterPlan.channels.some(channel => channel.channelId.startsWith("view-geometry-"))) {
            const preview = this.inspection.geometryPreview.value;
            if (preview && matchesChangedPresentation({mapTileKey: preview.mapTileKey, featureId: preview.baseFeatureId}))
                this.scheduleReconcile();
        }
        const relevantTargetExists =
            this.inspection.selectionIdsTopic.getValue().some(panel =>
                panel.features.some(matchesChangedPresentation)) ||
            this.inspection.hoverIdsTopic.getValue()
                .some(matchesChangedPresentation);
        if (relevantTargetExists) {
            this.scheduleInteractionReconcile();
        }
    }

    /** Decode a semantic target through the authoritative partition-key parser. */
    private parseFeaturePartition(feature: TileFeatureId): {
        mapId: string;
        layerId: string;
        partition: PartitionId;
    } | null {
        try {
            const [mapId, layerId, partition] = parseMapPartitionKey(
                coreLib,
                feature.mapTileKey
            );
            return {
                mapId: String(mapId),
                layerId: String(layerId),
                partition
            };
        } catch (_error) {
            return null;
        }
    }

    /** Track viewport-derived state that can switch targets between local and authored rendering. */
    private interactionViewportSignature(): string {
        const layers = new Map<string, {
            mapId: string;
            layerId: string;
            partition: PartitionId;
        }>();
        const features = [
            ...this.inspection.selectionIdsTopic.getValue()
                .flatMap(panel => panel.features),
            ...this.inspection.hoverIdsTopic.getValue()
        ];
        for (const feature of features) {
            const parsed = this.parseFeaturePartition(feature);
            if (!parsed) {
                continue;
            }
            const key = `${parsed.mapId}\n${parsed.layerId}`;
            if (!layers.has(key)) {
                layers.set(key, parsed);
            }
        }
        const styles = [...this.styleService.styles.values()]
            .filter(style => style.visible);
        return [...layers.values()]
            .sort((left, right) =>
                left.mapId.localeCompare(right.mapId) ||
                left.layerId.localeCompare(right.layerId))
            .map(({ mapId, layerId, partition }) => {
                const visible = this.mapInfo.maps.getMapLayerVisibility(
                    this.viewIndex,
                    mapId,
                    layerId
                );
                const visibleLevel = visible
                    ? this.viewState.getEffectiveMapLayerLevel(
                        this.viewIndex,
                        mapId,
                        layerId
                    )
                    : -1;
                const targetLevel = partition.kind === "tile"
                    ? Number(coreLib.getTileLevel(partition.id))
                    : this.viewState.getEffectiveMapLayerLevel(
                        this.viewIndex,
                        mapId,
                        layerId
                    );
                const parts: Array<string | number> = [
                    mapId,
                    layerId,
                    visible ? 1 : 0,
                    visibleLevel,
                    targetLevel
                ];
                for (const style of styles) {
                    if (!this.hasInteractionLayerAffinity(style, layerId)) {
                        continue;
                    }
                    parts.push(
                        style.id,
                        this.viewState.styleLod(
                            this.viewIndex,
                            targetLevel,
                            style.featureLayerStyle
                        )
                    );
                }
                return parts.join(":");
            })
            .join("|");
    }

    /** Reconcile one independently owned visualization for every demanded tile. */
    private reconcileOwnedVisualizations(owned: OwnedStyledLayer): void {
        for (const [key, visualization] of [...owned.visualizations]) {
            const state = visualization.state;
            const retained =
                owned.layer.tileStates.get(state.partitionKey) === state &&
                this.presentationStillDemanded(owned.layer, state);
            const lod = this.presentationLod(owned.layer, state);
            const terminalIncomplete = state.status === "error";
            visualization.setLod(lod);
            if (!retained || terminalIncomplete) {
                this.replaceVisualization(owned, key, true);
                continue;
            }
            visualization.setLineSimplificationTolerance(this.lineSimplificationToleranceMeters());
            visualization.setDigitizationDirection(this.viewState.state.digitizationDirectionState.getValue(this.viewIndex));
            visualization.setPointCloudScale(this.viewState.viewStateFor(this.viewIndex)?.metersPerPixel ?? null);
            if (state.status === "ready" && state.subsetBlob &&
                !visualization.isCurrentPresentationInstalled()) {
                this.queueVisualizationRender(visualization);
            }
        }

        for (const state of owned.layer.tileStates.values()) {
            if (this.shouldVisualize(owned.layer, state) &&
                !owned.visualizationKeyByPartition.has(state.partitionKey)) {
                this.enqueueTile(owned, state);
            }
        }

        for (const [key, pending] of [...owned.pendingPartitions]) {
            if (owned.layer.tileStates.get(key) !== pending.state ||
                !this.shouldVisualize(owned.layer, pending.state)) {
                this.discardPendingTile(owned, key);
            }
        }
        this.schedulePendingTiles();
    }

    /** Queue a changed ready tile; worker credit is consumed later during dispatch. */
    private reconcileReadyTile(
        owned: OwnedStyledLayer,
        state: FilterTileState
    ): void {
        if (!this.shouldVisualize(owned.layer, state)) {
            return;
        }
        const existingKey = owned.visualizationKeyByPartition.get(
            state.partitionKey
        );
        if (!existingKey) {
            this.enqueueTile(owned, state);
            return;
        }
        const visualization = owned.visualizations.get(existingKey);
        if (!visualization) {
            owned.visualizationKeyByPartition.delete(state.partitionKey);
            this.enqueueTile(owned, state);
            return;
        }
        const lod = this.presentationLod(owned.layer, state);
        visualization.setLod(lod);
        if (visualization.state !== state) {
            this.replaceVisualization(owned, existingKey, true);
            return;
        }
        visualization.setLineSimplificationTolerance(this.lineSimplificationToleranceMeters());
        visualization.setDigitizationDirection(this.viewState.state.digitizationDirectionState.getValue(this.viewIndex));
        this.queueVisualizationRender(visualization);
    }

    /** Add or replace one pending tile without constructing a render batch. */
    private enqueueTile(
        owned: OwnedStyledLayer,
        state: FilterTileState,
        preservedContributionIdentity: string | null = null
    ): void {
        const previous = owned.pendingPartitions.get(state.partitionKey);
        owned.pendingPartitions.set(state.partitionKey, {
            state,
            lod: this.presentationLod(owned.layer, state),
            lineSimplificationToleranceMeters:
                this.lineSimplificationToleranceMeters(),
            preservedContributionIdentity:
                preservedContributionIdentity ??
                previous?.preservedContributionIdentity ??
                null
        });
        this.schedulePendingTiles();
    }

    /** Drop one pending successor and retire any installed contribution it inherited. */
    private discardPendingTile(
        owned: OwnedStyledLayer,
        key: string
    ): void {
        const pending = owned.pendingPartitions.get(key);
        if (!pending) {
            return;
        }
        owned.pendingPartitions.delete(key);
        if (pending.preservedContributionIdentity) {
            TileSubsetLayerVisualization.retireContribution(
                this.sceneHandle,
                pending.preservedContributionIdentity
            );
            this.scheduleInteractionPresenceReconcile(owned.layer, key);
        }
    }

    /** Coalesce dispatch notifications while preserving worker-credit backpressure. */
    private schedulePendingTiles(): void {
        this.ngZone.runOutsideAngular(() => {
            if (this.disposed || this.pendingDispatchQueued) {
                return;
            }
            this.pendingDispatchQueued = true;
            queueMicrotask(() => {
                this.pendingDispatchQueued = false;
                if (!this.disposed) {
                    this.drainPendingTiles();
                }
            });
        });
    }

    /**
     * Dispatch changed and newly visible singleton tiles under one worker budget.
     * Spend available slots on queued rerenders first, then pending tiles; newly
     * admitted tiles rotate across active styled layers.
     */
    private drainPendingTiles(): void {
        if (!this.sceneHandle) {
            return;
        }
        while (this.renderService.availableWorkerSlots() > 0) {
            const rerender = this.pendingVisualizationRenders.values()
                .next().value as TileSubsetLayerVisualization | undefined;
            if (rerender) {
                this.pendingVisualizationRenders.delete(rerender);
                this.startVisualizationRender(rerender);
                continue;
            }
            if (!this.dispatchOnePendingStyledLayerTile()) {
                return;
            }
        }
    }

    /** Dispatches one tile while rotating fairly across all active styled layers. */
    private dispatchOnePendingStyledLayerTile(): boolean {
        const layers = [...this.styledLayers.values()];
        if (!layers.length) {
            this.nextStyledLayerDispatchIndex = 0;
            return false;
        }
        const start = this.nextStyledLayerDispatchIndex % layers.length;
        for (let offset = 0; offset < layers.length; ++offset) {
            const index = (start + offset) % layers.length;
            if (!this.dispatchOnePendingTile(layers[index])) {
                continue;
            }
            this.nextStyledLayerDispatchIndex = (index + 1) % layers.length;
            return true;
        }
        return false;
    }

    /** Turn one current pending tile into an independently replaceable scene owner. */
    private dispatchOnePendingTile(owned: OwnedStyledLayer): boolean {
        if (!this.sceneHandle) {
            return false;
        }
        for (const [key, pending] of owned.pendingPartitions) {
            if (owned.layer.tileStates.get(key) !== pending.state ||
                !this.shouldVisualize(owned.layer, pending.state) ||
                owned.visualizationKeyByPartition.has(key)) {
                this.discardPendingTile(owned, key);
                continue;
            }
            // The new visualization takes responsibility for the stable
            // contribution identity retained by its predecessor.
            owned.pendingPartitions.delete(key);
            const visualizationKey = [
                `partition-${encodeURIComponent(key)}`,
                `s${pending.lineSimplificationToleranceMeters}`
            ].join("/");
            const coordinateOrigin = pending.state.partition.kind === "tile"
                ? tileCoordinateOrigin(pending.state.partition.id)
                : null;
            const visualization = new TileSubsetLayerVisualization(
                owned.layer,
                pending.state,
                visualizationKey,
                coordinateOrigin,
                this.renderService,
                this.styleValidationReports,
                pending.lod,
                pending.lineSimplificationToleranceMeters,
                this.viewIndex,
                item => this.queueVisualizationRender(item)
            );
            visualization.setDigitizationDirection(this.viewState.state.digitizationDirectionState.getValue(this.viewIndex));
            owned.visualizations.set(visualizationKey, visualization);
            owned.visualizationKeyByPartition.set(key, visualizationKey);
            this.startVisualizationRender(visualization);
            return true;
        }
        return false;
    }

    /** Remove one tile and its exact GPU contribution without touching siblings. */
    private removeTileVisualization(
        owned: OwnedStyledLayer,
        key: string
    ): void {
        this.discardPendingTile(owned, key);
        const visualizationKey = owned.visualizationKeyByPartition.get(key);
        if (!visualizationKey) {
            return;
        }
        owned.visualizationKeyByPartition.delete(key);
        const visualization = owned.visualizations.get(visualizationKey);
        if (!visualization) {
            return;
        }
        owned.visualizations.delete(visualizationKey);
        this.pendingVisualizationRenders.delete(visualization);
        this.localInteractionVisualizationsWithOverlays.delete(visualization);
        visualization.destroy(this.sceneHandle);
        this.scheduleInteractionPresenceReconcile(owned.layer, key);
    }

    /**
     * Retire local tile owners and batch their persistent vector removals. GLTF,
     * mask and pending-successor cleanup occurs separately; this is not a rollback
     * boundary for the whole coverage change.
     */
    private removeTileVisualizations(
        owned: OwnedStyledLayer,
        states: readonly FilterTileState[]
    ): void {
        const visualizations: TileSubsetLayerVisualization[] = [];
        for (const state of states) {
            this.discardPendingTile(owned, state.partitionKey);
            const key = owned.visualizationKeyByPartition.get(
                state.partitionKey
            );
            if (!key) {
                continue;
            }
            owned.visualizationKeyByPartition.delete(state.partitionKey);
            const visualization = owned.visualizations.get(key);
            if (!visualization) {
                continue;
            }
            owned.visualizations.delete(key);
            this.pendingVisualizationRenders.delete(visualization);
            this.localInteractionVisualizationsWithOverlays.delete(
                visualization
            );
            visualizations.push(visualization);
        }
        TileSubsetLayerVisualization.destroyMany(
            visualizations,
            this.sceneHandle
        );
        if (visualizations.length) {
            this.scheduleInteractionPresenceReconcile(owned.layer);
        }
    }

    /**
     * Replace a tile owner, preserving its GPU identity only when requeueing the
     * same still-demanded ready state. Otherwise retire the old contribution now.
     */
    private replaceVisualization(
        owned: OwnedStyledLayer,
        key: string,
        requeue: boolean
    ): void {
        const visualization = owned.visualizations.get(key);
        if (!visualization) {
            return;
        }
        owned.visualizations.delete(key);
        this.pendingVisualizationRenders.delete(visualization);
        this.localInteractionVisualizationsWithOverlays.delete(visualization);
        const state = visualization.state;
        if (state && owned.visualizationKeyByPartition.get(
            state.partitionKey
        ) === key) {
            owned.visualizationKeyByPartition.delete(state.partitionKey);
        }
        const preserve = requeue && !!state &&
            owned.layer.tileStates.get(state.partitionKey) === state &&
            this.shouldVisualize(owned.layer, state);
        const preservedContributionIdentity = visualization.destroy(
            this.sceneHandle,
            preserve
        );
        if (!preservedContributionIdentity) {
            this.scheduleInteractionPresenceReconcile(
                owned.layer,
                state?.partitionKey
            );
        }
        if (preserve && state) {
            this.enqueueTile(
                owned,
                state,
                preservedContributionIdentity
            );
        }
    }

    /** Coalesce one visualization's desired revision behind global worker credit. */
    private queueVisualizationRender(
        visualization: TileSubsetLayerVisualization
    ): void {
        visualization.setPointCloudScale(this.viewState.viewStateFor(this.viewIndex)?.metersPerPixel ?? null);
        this.pendingVisualizationRenders.add(visualization);
        this.schedulePendingTiles();
    }

    /** Start one credited immutable worker render and publish state on admission. */
    private startVisualizationRender(
        visualization: TileSubsetLayerVisualization
    ): void {
        if (!this.sceneHandle) {
            return;
        }
        visualization.render(this.sceneHandle)
            .then(rendered => {
                if (!rendered) {
                    return;
                }
                const owned = [...this.styledLayers.values()].find(
                    candidate => candidate.layer === visualization.owner
                );
                if (owned) {
                    this.releaseRegularFallbackWhenReady(owned);
                }
                this.applyLocalInteractionOverlays(visualization);
                this.scheduleInteractionPresenceReconcile(
                    visualization.owner,
                    visualization.state.partitionKey
                );
                this.diagnostics.notifyChanged();
            })
            .catch(error => {
                if (error instanceof GpuMaterialBufferExhaustedError) {
                    // Allocation rollback and failed-signature tracking have already
                    // run. Only presentation enters Angular; rendering stays outside it.
                    this.ngZone.run(() => this.infoMessages.show(GPU_BUFFER_EXHAUSTED_NOTICE));
                } else {
                    console.error("TileSubsetLayer visualization failed.", error);
                }
            });
    }

    /** Resolve continuous GPU LOD independently of an owner's integer filter plan. */
    private presentationLod(
        layer: StyledMapgetLayer,
        state: FilterTileState
    ): number {
        if (layer.identity.presentationKind !== "regular") {
            return MAX_STYLE_LOD;
        }
        const level = state.partition.kind === "tile"
            ? Number(coreLib.getTileLevel(state.partition.id))
            : this.viewState.getEffectiveMapLayerLevel(
                this.viewIndex,
                layer.mapgetLayer.mapId,
                layer.mapgetLayer.layerId
            );
        return this.viewState.stylePresentationLod(
            this.viewIndex,
            level,
            layer.featureLayerStyle
        );
    }

    /** Return the view's quantized line LOD without coupling it to tile state. */
    private lineSimplificationToleranceMeters(): number {
        return this.viewState.viewStateFor(this.viewIndex)
            ?.lineSimplificationToleranceMeters ?? 0;
    }

    /** Test whether diagnostics may retain a tile after asynchronous state changes. */
    private presentationStillDemanded(
        layer: StyledMapgetLayer,
        state: FilterTileState
    ): boolean {
        if (layer.tileStates.get(state.partitionKey) !== state) {
            return false;
        }
        if (layer.identity.presentationKind !== "search" ||
            state.status !== "ready") {
            return true;
        }
        return this.featureSearch.shouldRenderSearchStyledLayer(
            this.viewIndex,
            layer,
            state.partition
        );
    }

    /** Gate scene ownership on ready data and search-density policy. */
    private shouldVisualize(
        layer: StyledMapgetLayer,
        state: FilterTileState
    ): boolean {
        if (state.status !== "ready" || !state.subsetBlob) {
            return false;
        }
        if (layer.identity.presentationKind !== "search") {
            return true;
        }
        return this.featureSearch.shouldRenderSearchStyledLayer(
            this.viewIndex,
            layer,
            state.partition
        );
    }

    /**
     * Return the last completed object union and asynchronously refresh it when
     * the fixed-level discovery footprint changes or its semantic TTL expires.
     * Superseded replies are ignored, not aborted. A failed refresh retains old
     * coverage and retries after one second.
     */
    private objectPartitionsForViewport(
        layer: MapgetLayer
    ): readonly PartitionId[] {
        const level = layer.tileAssociationLevel;
        if (level === null) {
            return [];
        }
        const discoveryTileIds = this.viewState.visibleTileIdsForLevel(
            this.viewIndex,
            level
        );
        const signature = discoveryTileIds.join(",");
        let state = this.objectCoverageByLayer.get(layer);
        if (!state) {
            state = {
                discoverySignature: "",
                requestVersion: 0,
                partitions: [],
                timer: null
            };
            this.objectCoverageByLayer.set(layer, state);
        }
        if (state.discoverySignature === signature) {
            return state.partitions;
        }
        state.discoverySignature = signature;
        const requestVersion = ++state.requestVersion;
        if (state.timer !== null) {
            clearTimeout(state.timer);
            state.timer = null;
        }
        void this.tileStream.discoverObjectPartitions(layer, discoveryTileIds)
            .then(coverage => {
                if (this.disposed || state!.requestVersion !== requestVersion ||
                    state!.discoverySignature !== signature) {
                    return;
                }
                state!.partitions = coverage.associations.map(
                    association => association.partition
                );
                if (coverage.expiresAtMs !== null) {
                    const delay = Math.min(
                        0x7fff_ffff,
                        Math.max(
                            0,
                            Math.ceil(coverage.expiresAtMs - Date.now()) + 1
                        )
                    );
                    state!.timer = setTimeout(() => {
                        state!.timer = null;
                        if (!this.disposed &&
                            state!.discoverySignature === signature) {
                            state!.discoverySignature = "";
                            this.scheduleReconcile();
                        }
                    }, delay);
                }
                this.scheduleReconcile();
            })
            .catch(error => {
                if (!this.disposed && state!.requestVersion === requestVersion) {
                    console.error(
                        `Object discovery failed for '${layer.key}'.`,
                        error
                    );
                    state!.timer = setTimeout(() => {
                        state!.timer = null;
                        if (!this.disposed &&
                            state!.discoverySignature === signature) {
                            state!.discoverySignature = "";
                            this.scheduleReconcile();
                        }
                    }, 1_000);
                }
            });
        return state.partitions;
    }

    /**
     * Preserve cached viewport-array identity across its tagged representation.
     * Callers must replace coverage arrays rather than mutate them in place.
     */
    private tilePartitionsForCoverage(
        tileIds: readonly number[]
    ): readonly PartitionId[] {
        let partitions = this.tilePartitionsByCoverage.get(tileIds);
        if (!partitions) {
            partitions = tileIds.map(tilePartition);
            this.tilePartitionsByCoverage.set(tileIds, partitions);
        }
        return partitions;
    }

    /**
     * Avoid rescanning unchanged large coverage arrays on non-viewport
     * reconciliations. Forward coverage only when either immutable array identity
     * changes; contents are not compared for in-place edits.
     */
    private setRegularCoverage(
        layer: StyledMapgetLayer,
        partitions: readonly PartitionId[],
        priorityPartitions: readonly PartitionId[]
    ): void {
        const previous = this.regularCoverageByLayer.get(layer);
        if (previous?.partitions === partitions &&
            previous.priorityPartitions === priorityPartitions) {
            return;
        }
        layer.setPartitionCoverage(partitions, priorityPartitions);
        this.regularCoverageByLayer.set(layer, {
            partitions,
            priorityPartitions
        });
    }
}
