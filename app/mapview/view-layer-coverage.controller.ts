/**
 * Owns partition membership for one map view. Tiled layers can reuse the same
 * visible-tile array. Object layers discover members asynchronously at the
 * datasource’s association level, with expiry and retry scoped to this view.
 */
import type {FilterSubscriptionCoverage} from "../mapdata/filter-subscription.model";
import type {SpatialRequestContext} from "../mapdata/spatial-extent.model";
import type {MapgetLayer} from "../mapdata/mapget-layer.model";
import type {MapTileStreamService} from "../mapdata/map-tile-stream.service";
import {tilePartition, type PartitionId} from "../mapdata/partition.model";
import type {StyledMapgetLayer} from "../mapdata/styled-mapget-layer.presentation";

interface ObjectLayerCoverageState {
    policyRevision: string;
    discoverySignature: string;
    requestVersion: number;
    partitions: readonly PartitionId[];
    timer: ReturnType<typeof setTimeout> | null;
}

export class ViewLayerCoverage {
    private disposed = false;

    constructor(
        private readonly visibleTiles: (layer: MapgetLayer, level: number) => readonly number[],
        private readonly discover: MapTileStreamService["discoverObjectPartitions"],
        private readonly scheduleReconcile: () => void,
        private readonly drawingViewport: () => FilterSubscriptionCoverage["drawingViewport"] = () => undefined
    ) {}

    dispose(): void {
        this.disposed = true;
        for (const state of this.objectCoverageByLayer.values()) {
            if (state.timer !== null) {
                clearTimeout(state.timer);
            }
        }
        this.objectCoverageByLayer.clear();
    }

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

    /**
     * Return the last completed object union and asynchronously refresh it when
     * the fixed-level discovery footprint changes or its semantic TTL expires.
     * A pan can keep the previous union while discovery runs. Changing policy
     * retires that union immediately. A failed discovery retries after one second.
     */
    objectPartitionsForViewport(
        layer: MapgetLayer, context: SpatialRequestContext
    ): readonly PartitionId[] {
        if (layer.origin === "virtual") return [{kind: "object", id: "0"}];
        const level = layer.tileAssociationLevel;
        if (level === null) {
            return [];
        }
        const discoveryTileIds = this.visibleTiles(layer, level);
        const signature = discoveryTileIds.join(",");
        const state = this.objectCoverageByLayer.get(layer) ?? {
            policyRevision: context.revision, discoverySignature: "", requestVersion: 0, partitions: [], timer: null
        };
        this.objectCoverageByLayer.set(layer, state);
        if (state.policyRevision !== context.revision) {
            state.policyRevision = context.revision;
            state.partitions = [];
        } else if (state.discoverySignature === signature) {
            return state.partitions;
        }
        state.discoverySignature = signature;
        const requestVersion = ++state.requestVersion;
        if (state.timer !== null) {
            clearTimeout(state.timer);
            state.timer = null;
        }
        if (!discoveryTileIds.length) {
            state.partitions = [];
            return state.partitions;
        }
        void this.discover(layer, discoveryTileIds, context)
            .then(coverage => {
                if (this.disposed || state.requestVersion !== requestVersion ||
                    state.discoverySignature !== signature) {
                    return;
                }
                state.partitions = coverage.associations.map(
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
                    state.timer = setTimeout(() => {
                        state.timer = null;
                        if (!this.disposed &&
                            state.discoverySignature === signature) {
                            state.discoverySignature = "";
                            this.scheduleReconcile();
                        }
                    }, delay);
                }
                this.scheduleReconcile();
            })
            .catch(error => {
                if (!this.disposed && state.requestVersion === requestVersion) {
                    console.error(
                        `Object discovery failed for '${layer.key}'.`,
                        error
                    );
                    state.timer = setTimeout(() => {
                        state.timer = null;
                        if (!this.disposed &&
                            state.discoverySignature === signature) {
                            state.discoverySignature = "";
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
    tilePartitionsForCoverage(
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
    setRegularCoverage(
        layer: StyledMapgetLayer,
        partitions: readonly PartitionId[],
        priorityPartitions: readonly PartitionId[]
    ): void {
        const previous = this.regularCoverageByLayer.get(layer);
        if (layer.mapgetLayer.origin !== "virtual" && previous?.partitions === partitions &&
            previous.priorityPartitions === priorityPartitions) {
            return;
        }
        layer.setPartitionCoverage(partitions, priorityPartitions, undefined,
            layer.mapgetLayer.origin === "virtual" ? this.drawingViewport() : undefined);
        this.regularCoverageByLayer.set(layer, {
            partitions,
            priorityPartitions
        });
    }
}
