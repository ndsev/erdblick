import {
    SubsetDiagnosticsTile,
    SubsetDiagnosticsError,
    ViewLayerDiagnosticsSummary
} from "./view-layer-diagnostics.model";
import { Injectable } from "@angular/core";
import { BehaviorSubject, Subject } from "rxjs";
import type { FilterTileState } from "../mapdata/filter-tile-state.model";
import { partitionKeySuffix } from "../mapdata/partition.model";
import type { StyledMapgetLayer } from "../mapdata/styled-mapget-layer.presentation";
import type { PresentationKind } from "../mapdata/styled-mapget-layer.model";

type StyledLayerProvider = () => Iterable<StyledMapgetLayer>;
type PresentationDemandProvider = (
    layer: StyledMapgetLayer,
    state: FilterTileState
) => boolean;

interface DiagnosticsProvider {
    layers: StyledLayerProvider;
    presentationDemanded: PresentationDemandProvider;
}

const POINT_CLOUD_DOWNSAMPLING_WARNING =
    "One or more point-cloud objects were downsampled for visualization. Inspection and export retain the original points.";

/**
 * Read-through registry for current view presentation diagnostics.
 *
 * It owns neither subsets nor historical samples. Snapshots come from the
 * StyledMapgetLayers currently owned or consumed by live view controllers and
 * are cached until a provider change or notification invalidates them. Callers
 * must treat returned objects as read-only; the service does not clone per read.
 */
@Injectable({providedIn: "root"})
export class ViewLayerDiagnosticsService {
    readonly tileWarning = new Subject<SubsetDiagnosticsError>();
    private readonly warnedValues = new WeakMap<FilterTileState, {
        version: number;
        messages: Set<string>;
    }>();
    private readonly failedValues = new WeakMap<FilterTileState, string>();
    private readonly failedRequests = new WeakMap<StyledMapgetLayer, string>();
    readonly tileError = new Subject<SubsetDiagnosticsError>();
    readonly cameraInteracting$ = new BehaviorSubject(false);
    private readonly providers = new Map<number, DiagnosticsProvider>();
    private readonly interactingViews = new Set<number>();
    private cachedTiles: SubsetDiagnosticsTile[] | null = null;
    private cachedSummary: ViewLayerDiagnosticsSummary | null = null;

    /** Register one live view's presentation providers and return its teardown callback. */
    register(
        viewIndex: number,
        provider: StyledLayerProvider,
        presentationDemanded: PresentationDemandProvider = () => true
    ): () => void {
        const registration = {layers: provider, presentationDemanded};
        this.providers.set(viewIndex, registration);
        this.invalidate();
        return () => {
            if (this.providers.get(viewIndex) === registration) {
                this.providers.delete(viewIndex);
                if (this.interactingViews.delete(viewIndex) &&
                    this.interactingViews.size === 0) {
                    this.cameraInteracting$.next(false);
                }
                this.invalidate();
            }
        };
    }

    /** Publish only aggregate camera-interaction transitions across live views. */
    setViewInteracting(viewIndex: number, active: boolean): void {
        const wasInteracting = this.interactingViews.size > 0;
        if (active) {
            this.interactingViews.add(viewIndex);
        }
        else {
            this.interactingViews.delete(viewIndex);
        }
        const isInteracting = this.interactingViews.size > 0;
        if (isInteracting !== wasInteracting) {
            this.cameraInteracting$.next(isInteracting);
        }
    }

    get cameraInteracting(): boolean {
        return this.interactingViews.size > 0;
    }

    /** Invalidate lazily polled aggregate state without publishing into Angular. */
    notifyChanged(): void {
        this.invalidate();
    }

    /** Observe accepted values immediately, independently of performance sampling. */
    notifyTileChanged(viewIndex: number, layer: StyledMapgetLayer, state: FilterTileState): void {
        this.invalidate();
        let warned = this.warnedValues.get(state);
        if (warned?.version !== state.valueVersion) {
            warned = {version: state.valueVersion, messages: new Set()};
            this.warnedValues.set(state, warned);
        }
        const context = {viewIndex, ownerId: layer.ownerId, presentationKind: layer.identity.presentationKind,
            mapName: state.mapId, layerName: state.layerId, mapTileKey: state.mapTileKey};
        for (const message of this.tileWarnings(state)) {
            // Search owns source warnings even without a view; only render-added
            // warnings (for example downsampling) originate here for searches.
            if (layer.identity.presentationKind === "search" && state.warnings.includes(message)) continue;
            if (warned.messages.has(message)) continue;
            warned.messages.add(message);
            this.tileWarning.next({...context, message});
        }
        // SearchService records its own request/value errors, including searches
        // without a view destination. Do not duplicate them through each view.
        if (layer.identity.presentationKind === "search") return;
        if (!state.error) {
            this.failedValues.delete(state);
        } else {
            const identity = JSON.stringify([state.pendingGeneration, state.valueVersion, state.error]);
            if (this.failedValues.get(state) !== identity) {
                this.failedValues.set(state, identity);
                this.tileError.next({...context, message: state.error});
            }
        }
    }

    /** Forward terminal failures even when a request produced no tile state. */
    notifyLayerErrors(viewIndex: number, layer: StyledMapgetLayer, message?: string): void {
        this.invalidate();
        if (layer.identity.presentationKind === "search") return;
        let hasTileError = false;
        for (const state of layer.tileStates.values()) {
            hasTileError ||= !!state.error && (!message || state.error === message);
            this.notifyTileChanged(viewIndex, layer, state);
        }
        if (!hasTileError && message) {
            const identity = JSON.stringify([layer.generation, message]);
            if (this.failedRequests.get(layer) === identity) return;
            this.failedRequests.set(layer, identity);
            this.tileError.next({viewIndex, ownerId: layer.ownerId,
                presentationKind: layer.identity.presentationKind,
                mapName: layer.identity.mapId, layerName: layer.identity.layerId,
                mapTileKey: '', message});
        }
    }

    /**
     * Returns progress counters without constructing per-tile statistic maps.
     *
     * This is the normal loading/UI path. `currentTiles()` remains the
     * intentionally richer on-demand performance/export path.
     */
    currentSummary(): ViewLayerDiagnosticsSummary {
        if (this.cachedSummary) {
            return this.cachedSummary;
        }
        const presentationTileSeen = new Set<string>();
        const sourceFeatureCounts = new Map<string, number>();
        const result: ViewLayerDiagnosticsSummary = {
            expected: 0,
            ready: 0,
            errors: 0,
            sourceFeatures: 0,
            vertices: 0
        };
        for (const [viewIndex, provider] of this.providers) {
            for (const layer of provider.layers()) {
                for (const state of layer.tileStates.values()) {
                    const presentationTileKey =
                        `${viewIndex}|${layer.ownerId}|${state.mapTileKey}`;
                    if (presentationTileSeen.has(presentationTileKey)) {
                        continue;
                    }
                    presentationTileSeen.add(presentationTileKey);
                    result.expected += 1;
                    if (this.presentationReady(provider, layer, state)) {
                        result.ready += 1;
                    }
                    if (state.error) {
                        result.errors += 1;
                    }
                    if (layer.identity.presentationKind === "regular" &&
                        state.sourceFeatureCount !== null) {
                        sourceFeatureCounts.set(
                            `${state.mapId}|${state.layerId}|${state.mapTileKey}`,
                            state.sourceFeatureCount
                        );
                    }
                    const vertices = state.renderStats["vertexCount"];
                    if (Number.isFinite(vertices)) {
                        result.vertices += vertices;
                    }
                }
            }
        }
        result.sourceFeatures = [...sourceFeatureCounts.values()]
            .reduce((sum, value) => sum + value, 0);
        this.cachedSummary = result;
        return result;
    }

    /**
     * Return the cached diagnostics snapshot, one row per view/owner/tile. Source
     * conversion metrics count once across regular presentations, while request
     * counters count once per filter generation to avoid inflating aggregate totals.
     */
    currentTiles(): SubsetDiagnosticsTile[] {
        if (this.cachedTiles) {
            return this.cachedTiles;
        }
        const result: SubsetDiagnosticsTile[] = [];
        const sourceInfoSeen = new Set<string>();
        const requestStatusSeen = new Set<string>();
        const presentationTileSeen = new Set<string>();

        for (const [viewIndex, provider] of [...this.providers.entries()]
            .sort(([left], [right]) => left - right)) {
            for (const layer of provider.layers()) {
                for (const state of layer.tileStates.values()) {
                    const presentationTileKey = [
                        viewIndex,
                        layer.ownerId,
                        state.mapTileKey
                    ].join("|");
                    if (presentationTileSeen.has(presentationTileKey)) {
                        continue;
                    }
                    presentationTileSeen.add(presentationTileKey);
                    const stats = new Map<string, number[]>();
                    const sourceKey = [
                        state.mapId,
                        state.layerId,
                        state.mapTileKey
                    ].join("|");
                    const includeSourceInfo =
                        layer.identity.presentationKind === "regular" &&
                        !sourceInfoSeen.has(sourceKey);
                    if (includeSourceInfo) {
                        sourceInfoSeen.add(sourceKey);
                    }
                    for (const [key, rawValue] of Object.entries(state.info)) {
                        const isFilterStat = key.startsWith("Filter/");
                        if (!isFilterStat && !includeSourceInfo) {
                            continue;
                        }
                        const values = this.numericValues(rawValue);
                        if (values.length) {
                            stats.set(
                                isFilterStat ? `Rendering/${key}` : key,
                                values
                            );
                        }
                    }
                    if (state.subsetBlob) {
                        stats.set(
                            "Rendering/Filter/Subset-Size#bytes",
                            [state.subsetBlob.byteLength]
                        );
                    }
                    const wasmStatKeys: Record<string, string> = {
                        deserializeMs: "Deserialize#ms",
                        runMs: "Run#ms",
                        packetMs: "Packet#ms",
                        bridgeMs: "Bridge#ms",
                        renderMs: "Render#ms",
                        totalMs: "Total#ms",
                        clientWallMs: "Client-Wall#ms",
                        vertexCount: "Vertices#count"
                    };
                    for (const [key, value] of Object.entries(state.renderStats)) {
                        if (Number.isFinite(value)) {
                            const mapped = wasmStatKeys[key];
                            if (mapped) {
                                stats.set(`Rendering/WASM/${mapped}`, [value]);
                            }
                        }
                    }

                    // Request counters describe a whole filter generation, not each tile.
                    const status = layer.latestStatus;
                    if (status) {
                        const requestKey = `${status.filterId}|${status.generation}`;
                        if (!requestStatusSeen.has(requestKey)) {
                            requestStatusSeen.add(requestKey);
                            for (const field of [
                                "outputTilesRequested",
                                "sourceTilesQueued",
                                "sourceTilesLoaded",
                                "sourceTilesEvaluated",
                                "outputTilesReady",
                                "outputTilesEmitted",
                                "entriesEmitted"
                            ] as const) {
                                const value = status[field];
                                if (typeof value === "number" &&
                                    Number.isFinite(value)) {
                                    stats.set(
                                        `Rendering/Filter/Request/${field}#count`,
                                        [value]
                                    );
                                }
                            }
                        }
                    }
                    result.push({
                        viewIndex,
                        ownerId: layer.ownerId,
                        presentationKind: layer.identity.presentationKind,
                        mapName: state.mapId,
                        layerName: state.layerId,
                        tileId: partitionKeySuffix(state.partition),
                        mapTileKey: state.mapTileKey,
                        conversionTimestampMs: includeSourceInfo
                            ? state.conversionTimestampMs
                            : null,
                        ready: this.presentationReady(provider, layer, state),
                        error: state.error,
                        warnings: this.tileWarnings(state),
                        sourceFeatureCount: state.sourceFeatureCount,
                        renderedEntryCount: state.renderedEntryCount,
                        stats
                    });
                }
            }
        }
        this.cachedTiles = result;
        return result;
    }

    /** Merge sampling diagnostics from existing counts without visiting geometry. */
    private tileWarnings(state: FilterTileState): readonly string[] {
        const source = state.info["PointCloud/SourceRecords"];
        const delivered = state.info["PointCloud/DeliveredRecords"];
        const backendSampled = typeof source === "number" && typeof delivered === "number" && source > delivered;
        const workerSampled = state.renderStats["pointCloudDeliveredCount"] > state.renderStats["pointCloudRenderedCount"];
        return (backendSampled || workerSampled) && !state.warnings.includes(POINT_CLOUD_DOWNSAMPLING_WARNING)
            ? [...state.warnings, POINT_CLOUD_DOWNSAMPLING_WARNING]
            : state.warnings;
    }

    /**
     * A ready backend value counts as presentation-ready immediately if it has no
     * render demand; otherwise wait until that exact value version was rendered.
     */
    private presentationReady(
        provider: DiagnosticsProvider,
        layer: StyledMapgetLayer,
        state: FilterTileState
    ): boolean {
        return state.status === "ready" &&
            (!provider.presentationDemanded(layer, state) ||
                state.renderedValueVersion === state.valueVersion);
    }

    private invalidate(): void {
        this.cachedTiles = null;
        this.cachedSummary = null;
    }

    /** Normalize scalar/array metrics and discard non-finite or non-numeric entries. */
    private numericValues(value: unknown): number[] {
        if (typeof value === "number" && Number.isFinite(value)) {
            return [value];
        }
        if (!Array.isArray(value)) {
            return [];
        }
        return value.filter(
            (entry): entry is number =>
                typeof entry === "number" && Number.isFinite(entry)
        );
    }
}
