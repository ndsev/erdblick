/**
 * One styled layer presentation and its filter-subscription lifetime.
 * View, search and interaction owners create these presentations; each routes
 * subset deliveries and retires its own values when that presentation ends.
 */
import {
    PresentationKind,
    StyledMapgetLayerIdentity,
    StyleFilterPlanIssue,
    StyleFilterPlan,
    StyledMapgetLayerEvent
} from "./styled-mapget-layer.model";
import {Subject} from "rxjs";
import type {SpatialRequestContext} from "./spatial-extent.model";
import type {
    FeatureLayerStyle,
    HighlightMode
} from "../../build/libs/core/erdblick-core";
import {coreLib} from "../integrations/wasm.adapter";
import type { ErdblickStyle } from "../mapstyle/mapstyle.model";
import {sipHash64Hex} from "../utils/hash.util";
import type {MapgetLayer} from "./mapget-layer.model";
import type {MapDataService} from "./mapdata.service";
import type {MapTileStreamService} from "./map-tile-stream.service";
import { MAX_STYLE_LOD } from "../mapstyle/style-lod.model";
import {
    FilterSubscriptionCoverage,
    FilterSubscriptionDefinition,
    FilterSubscriptionRef,
    TileAttachmentRef,
    filterSubscriptionCoverageEqual,
    type FilterChannelDefinition,
    type FilterTileInstallResult,
    type TileSubsetDelivery
} from "./filter-subscription.model";
import {
    FilterTileState
} from "./filter-tile-state.model";
import type { MapTileStreamFilterStatusPayload } from "./map-tile-stream.protocol";
import {
    parsePartition,
    partitionKey,
    partitionKeySuffix,
    tilePartition,
    type PartitionId
} from "./partition.model";

/**
 * View-scoped aggregate for one mapget layer and one presentation.
 *
 * It owns filter demand and every delivered subset directly. It deliberately
 * exposes no cache lookup or hydration API to other styled layers.
 */
export class StyledMapgetLayer {
    readonly ownerId: string;
    renderStyleKey: string;
    readonly events = new Subject<StyledMapgetLayerEvent>();
    readonly tileStates = new Map<string, FilterTileState>();
    readonly filterPlan: StyleFilterPlan;
    readonly filterRef: FilterSubscriptionRef;
    latestStatus: MapTileStreamFilterStatusPayload | null = null;
    styleOrder = 0;
    private requestContext: SpatialRequestContext;
    private readonly explicitRequestContext: boolean;
    private coverage: FilterSubscriptionCoverage = {partitions: []};
    private coverageVersionValue = 0;
    private disposed = false;
    private options: Record<string, boolean | number | string>;
    private readonly retiredTileStates = new Map<string, FilterTileState>();
    private readonly obsoleteTileStates = new Set<FilterTileState>();
    private readonly tileStatePresentationRefs =
        new Map<FilterTileState, number>();

    /** Create one filter subscription whose deliveries are owned by this presentation. */
    constructor(
        readonly identity: StyledMapgetLayerIdentity,
        readonly mapgetLayer: MapgetLayer,
        public style: ErdblickStyle,
        options: Record<string, boolean | number | string>,
        readonly mapInfo: MapDataService,
        private readonly tileStream: MapTileStreamService,
        readonly highlightMode: HighlightMode = coreLib.HighlightMode.NO_HIGHLIGHT,
        readonly plannedLod: number = MAX_STYLE_LOD,
        filterPlan?: StyleFilterPlan,
        private readonly pointSourceId?: string,
        requestContext?: SpatialRequestContext
    ) {
        this.explicitRequestContext = !!requestContext;
        this.requestContext = requestContext ?? mapInfo.spatialRequestContext(identity.viewIndex);
        this.ownerId = [
            identity.viewIndex,
            identity.mapId,
            identity.layerId,
            identity.presentationKind,
            identity.presentationInstanceId
        ].map(value => encodeURIComponent(String(value))).join("/");
        this.renderStyleKey = [
            style.sourceRef.sourceHash ?? sipHash64Hex(style.source),
            style.source.length
        ].join(":");
        this.options = {...options};
        this.filterPlan = filterPlan
            ? structuredClone(filterPlan)
            : this.plan(style.featureLayerStyle, highlightMode, plannedLod);
        if (!this.filterPlan.valid) {
            const detail = this.filterPlan.issues.map(issue =>
                `rule ${issue.ruleIndex}: ${issue.message}`
            ).join("; ");
            throw new Error(`Cannot plan '${style.id}' for '${mapgetLayer.key}': ${detail}`);
        }
        this.filterRef = tileStream.createFilterSubscription(
            this.filterDefinition(),
            this.coverage,
            {
                onTile: (delivery, remainsPending) =>
                    this.acceptTile(delivery, remainsPending),
                onPartitionsPending: (partitions, generation) =>
                    this.markPartitionsPending(partitions, generation),
                onPartitionsFailed: (partitions, generation, message) => {
                    for (const partition of partitions) {
                        this.tileStates.get(partitionKey(partition))?.fail(generation, message, true);
                    }
                    this.events.next({type: "error", message});
                },
                onStatus: status => this.acceptStatus(status),
                onError: message => this.acceptError(message),
                onRequestSynchronized: () => this.disposeRetiredTileStates()
            },
            `styled:${this.ownerId}`
        );
    }

    /** Replaces rendering material only when the exact backend channel contract is unchanged. */
    updateStyle(style: ErdblickStyle, plan: StyleFilterPlan): boolean {
        this.assertLive();
        if (!plan.valid || JSON.stringify(plan.channels) !== JSON.stringify(this.filterPlan.channels)) return false;
        this.style = style;
        this.renderStyleKey = `${style.sourceRef.sourceHash ?? sipHash64Hex(style.source)}:${style.source.length}`;
        this.events.next({type: "style-changed"});
        return true;
    }

    get generation(): number {
        return this.filterRef.generation;
    }

    get featureLayerStyle(): FeatureLayerStyle {
        return this.style.featureLayerStyle;
    }

    get resolvedOptions(): Readonly<Record<string, boolean | number | string>> {
        return this.options;
    }

    /** Monotonic exact-coverage version used by view-local reconciliation. */
    get coverageVersion(): number {
        return this.coverageVersionValue;
    }

    /** Replace exact tile demand while retaining ready values through transport handover. */
    setCoverage(
        tileIds: readonly number[],
        priorityTileIds: readonly number[] = [],
        roots: Array<{
            tileId: number;
            typeId?: string;
            featureId: string | Array<string | number>;
        }> | undefined = undefined
    ): void {
        this.setPartitionCoverage(
            tileIds.map(tilePartition),
            priorityTileIds.map(tilePartition),
            roots?.map(root => ({
                partition: tilePartition(root.tileId),
                typeId: root.typeId,
                featureId: root.featureId
            }))
        );
    }

    /**
     * Replace exact tagged partition demand. Copies requested coverage and retires
     * values whose partitions were removed.
     */
    setPartitionCoverage(
        partitions: readonly PartitionId[],
        priorityPartitions: readonly PartitionId[] = [],
        roots: FilterSubscriptionCoverage["roots"] = undefined
    ): void {
        this.assertLive();
        if (!this.explicitRequestContext)
            this.setSpatialRequestContext(this.mapInfo.spatialRequestContext(this.identity.viewIndex));
        const orderedPartitions = partitions.filter(partition => partition.kind !== "tile" ||
            this.mapInfo.permitsSpatialTile(this.mapgetLayer.mapId, this.mapgetLayer.layerId, partition.id,
                this.requestContext.policy)).map(partition => ({...partition}));
        const admitted = new Set(orderedPartitions.map(partitionKey));
        const nextCoverage: FilterSubscriptionCoverage = {
            partitions: orderedPartitions,
            ...(priorityPartitions.length ? {
                priorityPartitions: priorityPartitions.filter(partition => admitted.has(partitionKey(partition))).map(partition => ({
                    ...partition
                }))
            } : {}),
            ...(roots?.length ? {roots: structuredClone(roots.filter(root => admitted.has(partitionKey(root.partition))))} : {})
        };
        if (filterSubscriptionCoverageEqual(
            nextCoverage,
            this.coverage
        )) {
            return;
        }
        const demanded = new Set(orderedPartitions.map(partitionKey));
        const removedStates: FilterTileState[] = [];
        for (const [key, state] of this.tileStates) {
            if (demanded.has(key)) {
                continue;
            }
            this.tileStates.delete(key);
            removedStates.push(state);
            if (this.filterRef.suspended &&
                !this.tileStatePresentationRefs.has(state)) {
                state.dispose();
            } else {
                this.retiredTileStates.set(key, state);
            }
        }
        if (removedStates.length) {
            this.events.next({type: "tiles-removed", states: removedStates});
        }
        this.coverage = nextCoverage;
        this.coverageVersionValue += 1;
        const previousGeneration = this.generation;
        this.filterRef.setCoverage(nextCoverage);
        if (this.generation !== previousGeneration) {
            this.disposeRetiredTileStates();
        }
        for (const partition of orderedPartitions) {
            const key = partitionKey(partition);
            let state = this.tileStates.get(key);
            let restored = false;
            if (!state) {
                state = this.retiredTileStates.get(key);
                if (state) {
                    this.retiredTileStates.delete(key);
                    restored = true;
                } else {
                    const mapTileKey = coreLib.createMapTileKey(
                        "Features",
                        this.mapgetLayer.mapId,
                        this.mapgetLayer.layerId,
                        partitionKeySuffix(partition)
                    );
                    state = new FilterTileState(
                        this.mapgetLayer.mapId,
                        this.mapgetLayer.layerId,
                        partition,
                        mapTileKey,
                        this.generation
                    );
                }
                this.tileStates.set(key, state);
            }
            if (this.filterRef.isPending(partition)) {
                state.markPending(this.generation);
            }
            if (restored && state.status === "ready") {
                this.events.next({type: "tile-ready", state});
            }
        }
        if (this.generation !== previousGeneration) {
            this.events.next({type: "generation", generation: this.generation});
        }
    }

    /** Retire policy-dependent values immediately, preserving raw shared tile identities. */
    setSpatialRequestContext(context: SpatialRequestContext): void {
        if (this.requestContext.revision === context.revision) return;
        this.requestContext = context;
        const removed = [...this.tileStates.values()];
        for (const state of [...removed, ...this.retiredTileStates.values()]) this.obsoleteTileStates.add(state);
        this.tileStates.clear();
        this.retiredTileStates.clear();
        if (removed.length) this.events.next({type: "tiles-removed", states: removed});
        this.disposeRetiredTileStates();
        this.coverage = {partitions: []};
        this.filterRef.replace(this.filterDefinition(), this.coverage);
        this.events.next({type: "generation", generation: this.generation});
    }

    /** Identify derived values that must not survive a spatial policy or catalog change. */
    get spatialRequestRevision(): string { return this.requestContext.revision; }

    /** Restart filtering only when resolved style bindings materially change. */
    setOptions(options: Record<string, boolean | number | string>): void {
        this.assertLive();
        const normalized = {...options};
        const keys = Object.keys(normalized);
        if (keys.length === Object.keys(this.options).length &&
            keys.every(key => normalized[key] === this.options[key])) {
            return;
        }
        this.disposeRetiredTileStates();
        this.options = normalized;
        this.filterRef.replace(this.filterDefinition(), this.coverage);
        for (const state of this.tileStates.values()) {
            state.markPending(this.generation);
        }
        this.events.next({type: "generation", generation: this.generation});
    }

    /** Pause backend demand without discarding the last complete presentation. */
    setSuspended(suspended: boolean): void {
        this.assertLive();
        if (suspended) {
            this.disposeRetiredTileStates();
            this.filterRef.suspend();
        } else {
            this.filterRef.resume();
        }
    }

    /** Re-evaluate the unchanged definition and coverage as a fresh generation. */
    refresh(): void {
        this.assertLive();
        this.disposeRetiredTileStates();
        this.filterRef.refresh();
        for (const state of this.tileStates.values()) {
            state.markPending(this.generation);
        }
        this.events.next({type: "generation", generation: this.generation});
    }

    /** Creates one independently releasable presentation ref for a tile attachment. */
    retainAttachment(state: FilterTileState, name: string): TileAttachmentRef {
        this.assertLive();
        return this.tileStream.retainTileAttachment({
            sourceId: this.mapgetLayer.sourceId,
            mapId: this.mapgetLayer.mapId,
            layerId: this.mapgetLayer.layerId,
            partition: state.partition,
            name,
            incarnation: state.valueVersion,
            context: this.requestContext
        });
    }

    /**
     * Retain a tile state while an in-flight visualization owns it, protecting it
     * against off-coverage disposal. Deliveries may still replace its installed
     * value, and disposing this presentation releases even pinned states.
     */
    retainTileState(state: FilterTileState): void {
        this.assertLive();
        this.tileStatePresentationRefs.set(
            state,
            (this.tileStatePresentationRefs.get(state) ?? 0) + 1
        );
    }

    /** Releases one presentation pin and eagerly drops an off-coverage value. */
    releaseTileState(state: FilterTileState): void {
        const count = this.tileStatePresentationRefs.get(state) ?? 0;
        if (count <= 1) {
            this.tileStatePresentationRefs.delete(state);
            if (this.obsoleteTileStates.delete(state)) state.dispose();
            if (this.retiredTileStates.get(state.partitionKey) === state) {
                this.retiredTileStates.delete(state.partitionKey);
                state.dispose();
            }
            return;
        }
        this.tileStatePresentationRefs.set(state, count - 1);
    }

    /** Release transport ownership and every retained current or retired tile value. */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.filterRef.release();
        const removedStates = [...this.tileStates.values()];
        if (removedStates.length) {
            this.events.next({type: "tiles-removed", states: removedStates});
        }
        for (const state of removedStates) {
            state.dispose();
        }
        this.tileStates.clear();
        for (const state of this.retiredTileStates.values()) {
            state.dispose();
        }
        this.retiredTileStates.clear();
        for (const state of this.obsoleteTileStates) state.dispose();
        this.obsoleteTileStates.clear();
        this.tileStatePresentationRefs.clear();
        this.events.complete();
    }

    /** Ask WASM to translate style semantics into server-side filter channels. */
    private plan(
        style: FeatureLayerStyle,
        highlightMode: HighlightMode,
        lod: number
    ): StyleFilterPlan {
        return this.mapInfo.planStyleFilter(
            style,
            this.mapgetLayer.mapId,
            this.mapgetLayer.layerId,
            highlightMode.value,
            lod
        ) as StyleFilterPlan;
    }

    /** Project the validated plan and a copy of current bindings into the request definition. */
    private filterDefinition(): FilterSubscriptionDefinition {
        return {
            mapId: this.mapgetLayer.mapId,
            layerId: this.mapgetLayer.layerId,
            ...(this.mapgetLayer.sourceId
                ? {sourceId: this.mapgetLayer.sourceId}
                : {}),
            channels: this.filterPlan.channels,
            spatialExtentPolicy: this.requestContext.policy,
            bindings: {...this.options}
        };
    }

    /** Install a delivery only when its generation and tile are still demanded. */
    private acceptTile(
        delivery: TileSubsetDelivery,
        remainsPending: boolean
    ): FilterTileInstallResult {
        if (this.disposed || delivery.generation !== this.generation) {
            return {status: "superseded"};
        }
        const state = this.tileStates.get(delivery.partitionKey);
        if (!state) {
            return {status: "superseded"};
        }
        // Vertex ordinals address the requested provider's host, not a peer's copy of the partition.
        if (this.pointSourceId !== undefined && !delivery.dependencies.some(dependency =>
            dependency.sourceTileKey === state.mapTileKey && dependency.sourceId === this.pointSourceId)) {
            return {status: "superseded"};
        }
        if (!state.install(delivery, remainsPending)) {
            return {status: "superseded"};
        }
        const valueVersion = state.valueVersion;
        try {
            this.events.next({type: "tile-ready", state});
        } catch (error) {
            // Immutable-byte installation is the acceptance boundary.
            // Presentation observers run downstream and cannot roll it back.
            console.error("Subset presentation observer failed.", error);
        }
        return {status: "accepted", valueVersion};
    }

    /** Mark retained values stale while their ordinary replacement is pending. */
    private markPartitionsPending(
        partitions: readonly PartitionId[],
        generation: number
    ): void {
        if (this.disposed || generation !== this.generation) {
            return;
        }
        const states = partitions.flatMap(partition => {
            const state = this.tileStates.get(partitionKey(partition));
            if (!state) {
                return [];
            }
            state.markPending(generation);
            return [state];
        });
        if (states.length) {
            this.events.next({type: "tiles-pending", states});
        }
    }

    /** Publish generation-wide diagnostics. Terminal per-partition status arrives separately. */
    private acceptStatus(status: MapTileStreamFilterStatusPayload): void {
        this.latestStatus = status;
        for (const value of status.excludedPartitions ?? []) {
            const partition = parsePartition(value);
            const state = this.tileStates.get(partitionKey(partition));
            if (state) state.fail(this.generation, "Outside spatial extent");
        }
        this.events.next({type: "status", status});
        // Filter progress spans replacement windows. Only a tagged group disposition
        // or an actual subset can mark particular pending tile states as failed.
        if (status.error) this.events.next({type: "error", message: status.error});
    }

    /** Record errors on currently pending outputs while retaining previously installed bytes. */
    private acceptError(message: string): void {
        for (const state of this.tileStates.values()) {
            state.fail(this.generation, message);
        }
        this.events.next({type: "error", message});
    }

    /** Releases values removed from presentation coverage once transport state agrees. */
    private disposeRetiredTileStates(): void {
        for (const state of this.obsoleteTileStates) {
            if (this.tileStatePresentationRefs.has(state)) continue;
            state.dispose();
            this.obsoleteTileStates.delete(state);
        }
        for (const [key, state] of [...this.retiredTileStates]) {
            if (this.tileStatePresentationRefs.has(state)) {
                continue;
            }
            state.dispose();
            this.retiredTileStates.delete(key);
        }
    }

    /** Fail fast when stale reconciliation code touches a retired owner. */
    private assertLive(): void {
        if (this.disposed) {
            throw new Error(`StyledMapgetLayer '${this.ownerId}' is disposed.`);
        }
    }
}
