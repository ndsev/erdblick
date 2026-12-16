/**
 * Filter demand, delivery values and retained attachment references.
 * These contracts describe a presentation subscription independently of its
 * network client; the transport service supplies delivery and release callbacks.
 */
import { jsonBytes, outputIdentityBytes, type MapTileStreamFilterStatusPayload } from "./map-tile-stream.protocol";
import {
    parsePartition,
    partitionJson,
    partitionKey,
    partitionsEqual,
    type PartitionId
} from "./partition.model";

/** JSON scalar values accepted by mapget filter bindings. */
export type FilterBindingValue = null | boolean | number | string;

/** One generic mapget evaluation channel produced by Erdblick's style planner. */
export interface FilterChannelDefinition {
    channelId: string;
    /** Exact schema used to prepare this search predicate. */
    schemaId?: string;
    scope: "feature" | "attribute" | "relation" | "shapepoint" | "shapepoint-attribute" | "auto";
    rewrite: boolean;
    featureTypes: string[];
    featureFields: string[];
    entryFields: string[];
    geometryTypes: number;
    geometryName?: string;
    pointCloudMaxPoints?: number;
    featureFilter?: string;
    entryFilter?: string;
    pointSeries?: {attributeType?: string; attributeLayerType?: string; field?: string};
    group?: {
        kind: "point-grid";
        origin: [number, number, number];
        cellSize: [number, number, number];
    };
    relation?: {
        namePattern?: string;
        recursive: boolean;
        mergeTwoway: boolean;
    };
}

/** Stable source and evaluation definition owned by one presentation subscription. */
export interface FilterSubscriptionDefinition {
    mapId: string;
    layerId: string;
    sourceId?: string;
    channels: FilterChannelDefinition[];
    bindings?: Record<string, FilterBindingValue>;
}

/** Mutable output demand for one filter definition. Order is significant. */
export interface FilterSubscriptionCoverage {
    /** Client-only derived drawing demand; never changes accepted GeoJSON or remote filters. */
    drawingViewport?: {
        west: number; south: number; width: number; height: number;
        camPosLon: number; camPosLat: number; metersPerPixel: number;
        measurementBasis: 'ground' | 'physical';
    };
    partitions: PartitionId[];
    priorityPartitions?: PartitionId[];
    roots?: Array<{
        partition: PartitionId;
        typeId?: string;
        featureId: string | Array<string | number>;
    }>;
}

/** One immutable subset byte value plus its cheaply decoded routing metadata. */
export interface TileSubsetDelivery {
    readonly blob: Uint8Array;
    readonly filterId: string;
    readonly generation: number;
    readonly mapId: string;
    readonly layerId: string;
    readonly partition: PartitionId;
    readonly partitionKey: string;
    readonly mapTileKey: string;
    readonly stringPoolId: string;
    readonly conversionTimestampMs: number | null;
    readonly ttlMs: number | null;
    readonly dependencies: Array<{
        sourceTileKey: string;
        mapId: string;
        layerId: string;
        partition: PartitionId;
        sourceFeatureCount: number;
        sourceId?: string;
    }>;
    readonly error?: string | null;
    readonly warnings?: readonly string[];
    readonly issues: Array<{
        channelId: string;
        expression: string;
        scope: string;
        message: string;
        occurrenceCount: number;
    }>;
    readonly info: Record<string, unknown>;
    readonly numEntries: number;
    readonly geometryVertexCount: number;
    readonly glbAttachmentName: string;
    readonly receivedAt: number;
}

/** Result of attempting to install one semantically current subset value. */
export type FilterTileInstallResult =
    | {readonly status: "accepted"; readonly valueVersion: number}
    | {readonly status: "superseded"};

/** Outcome of routing one subset through the subscription admission boundary. */
export type FilterSubsetAdmission = "accepted" | "benign-rejection";

/** Consumer callbacks invoked only for the currently active generation. */
export interface FilterSubscriptionCallbacks {
    onTile(
        delivery: TileSubsetDelivery,
        remainsPending: boolean
    ): FilterTileInstallResult;
    onPartitionsPending?(
        partitions: readonly PartitionId[],
        generation: number
    ): void;
    /** A terminal failure affects only the outputs included in this replacement. */
    onPartitionsFailed?(partitions: readonly PartitionId[], generation: number, message: string): void;
    onStatus?(status: MapTileStreamFilterStatusPayload): void;
    onError?(message: string): void;
    onRequestSynchronized?(): void;
}

/** Narrow owner interface keeps the ref independent of Angular transport implementation details. */
export interface FilterSubscriptionOwner {
    nextFilterGeneration?(): number;
    updateFilterSubscription(ref: FilterSubscriptionRef, force: boolean): void;
    releaseFilterSubscription(ref: FilterSubscriptionRef): void;
    updateFilterPartitionExpiry?(
        ref: FilterSubscriptionRef,
        partition: PartitionId,
        valueVersion: number,
        expiresAtMs: number | null
    ): void;
    cancelFilterPartitionExpiries?(
        ref: FilterSubscriptionRef,
        partitions?: readonly PartitionId[]
    ): void;
}

function cloneDefinition(definition: FilterSubscriptionDefinition): FilterSubscriptionDefinition {
    return {
        mapId: definition.mapId,
        layerId: definition.layerId,
        ...(definition.sourceId ? {sourceId: definition.sourceId} : {}),
        channels: structuredClone(definition.channels),
        bindings: {...(definition.bindings ?? {})}
    };
}

function cloneCoverage(coverage: FilterSubscriptionCoverage): FilterSubscriptionCoverage {
    return {
        ...(coverage.drawingViewport ? {drawingViewport:{...coverage.drawingViewport}} : {}),
        partitions: coverage.partitions.map(partitionJson),
        ...(coverage.priorityPartitions ? {
            priorityPartitions: coverage.priorityPartitions.map(partitionJson)
        } : {}),
        ...(coverage.roots ? {
            roots: coverage.roots.map(root => ({
                ...structuredClone(root),
                partition: partitionJson(root.partition)
            }))
        } : {})
    };
}

function orderedValuesEqual<T>(
    left: readonly T[] | undefined,
    right: readonly T[] | undefined
): boolean {
    const leftValues = left ?? [];
    const rightValues = right ?? [];
    return leftValues.length === rightValues.length &&
        leftValues.every((value, index) => value === rightValues[index]);
}

function featureIdsEqual(
    left: string | Array<string | number>,
    right: string | Array<string | number>
): boolean {
    if (typeof left === "string" || typeof right === "string") {
        return left === right;
    }
    return orderedValuesEqual(left, right);
}

function rootsEqual(
    left: FilterSubscriptionCoverage["roots"],
    right: FilterSubscriptionCoverage["roots"]
): boolean {
    const leftRoots = left ?? [];
    const rightRoots = right ?? [];
    return leftRoots.length === rightRoots.length &&
        leftRoots.every((root, index) => {
            const other = rightRoots[index];
            return partitionsEqual(root.partition, other.partition) &&
                root.typeId === other.typeId &&
                featureIdsEqual(root.featureId, other.featureId);
        });
}

function orderedPartitionsEqual(
    left: readonly PartitionId[] | undefined,
    right: readonly PartitionId[] | undefined
): boolean {
    const leftValues = left ?? [];
    const rightValues = right ?? [];
    return leftValues.length === rightValues.length &&
        leftValues.every((value, index) =>
            partitionsEqual(value, rightValues[index])
        );
}

/** Compares ordered coverage structurally; partition and root order are semantic. */
export function filterSubscriptionCoverageEqual(
    left: FilterSubscriptionCoverage,
    right: FilterSubscriptionCoverage
): boolean {
    return JSON.stringify(left.drawingViewport) === JSON.stringify(right.drawingViewport) && orderedPartitionsEqual(left.partitions, right.partitions) &&
        orderedPartitionsEqual(
            left.priorityPartitions,
            right.priorityPartitions
        ) &&
        rootsEqual(left.roots, right.roots);
}

/**
 * One independently owned filter demand.
 *
 * Definition and exact-root replacement advance the semantic generation.
 * Partition coverage and priority changes retain it, allowing mapget to preserve
 * overlapping pending work. The transport never stores delivered
 * subsets: the callback receives the immutable byte value and its metadata.
 */
export class FilterSubscriptionRef {
    private definitionValue: FilterSubscriptionDefinition;
    private coverageValue: FilterSubscriptionCoverage;
    private generationValue = 1;
    private revision = 0;
    private releasedValue = false;
    private suspendedValue = false;
    private coveredPartitions = new Map<string, PartitionId>();
    /** Each new pending incarnation distinguishes late responses to an earlier window. */
    private pendingPartitionKeys = new Map<string, number>();
    private nextPendingToken = 0;
    private readonly pendingPriority = new Set<string>();
    private readonly expiredHandoffs = new Set<string>();
    private readonly coverageOrder = new Map<string, number>();
    private readonly priorityOrder = new Map<string, number[]>();
    private readonly rootOrder = new Map<string, number[]>();
    private headerBytes?: number;
    private identityBytes?: number;
    private readonly acceptedValueVersionsByPartition = new Map<string, number>();
    private readonly expiredWhileSuspended = new Map<string, number>();

    constructor(
        private readonly owner: FilterSubscriptionOwner,
        readonly filterId: string,
        definition: FilterSubscriptionDefinition,
        coverage: FilterSubscriptionCoverage,
        private readonly callbacks: FilterSubscriptionCallbacks
    ) {
        this.generationValue = owner.nextFilterGeneration?.() ?? 1;
        this.definitionValue = cloneDefinition(definition);
        this.coverageValue = cloneCoverage(coverage);
        this.resetCoveredPartitions();
        this.resetPendingPartitions();
    }

    get generation(): number {
        return this.generationValue;
    }

    /** Guards cleanup callbacks when the same generation pans during an outstanding send. */
    get demandRevision(): number { return this.revision; }

    get released(): boolean {
        return this.releasedValue;
    }

    get suspended(): boolean {
        return this.suspendedValue;
    }

    /** Number of pending outputs, including demand still waiting in the browser. */
    get pendingPartitionCount(): number {
        return this.releasedValue || this.suspendedValue
            ? 0
            : this.pendingPartitionKeys.size;
    }

    get coveredPartitionCount(): number {
        return this.suspendedValue || this.releasedValue ? 0 : this.coveredPartitions.size;
    }

    /** The token changes on removal/re-addition, refresh and already-expired installation. */
    pendingToken(key: string): number | undefined {
        return this.releasedValue || this.suspendedValue ? undefined : this.pendingPartitionKeys.get(key);
    }

    /** Visit priority outputs first. Each iterator stops as soon as the window is full. */
    *pendingOutputs(): IterableIterator<PartitionId> {
        for (const key of this.pendingPriority) {
            if (!this.expiredHandoffs.has(key)) yield this.coveredPartitions.get(key)!;
        }
        for (const key of this.pendingPartitionKeys.keys()) {
            if (!this.pendingPriority.has(key) && !this.expiredHandoffs.has(key)) yield this.coveredPartitions.get(key)!;
        }
        for (const key of this.expiredHandoffs) yield this.coveredPartitions.get(key)!;
    }

    /** Returns whether one covered output is currently awaiting acceptance. */
    isPending(partition: PartitionId): boolean {
        return this.pendingPartitionKeys.has(partitionKey(partition));
    }

    hasInstalled(key: string): boolean {
        return this.acceptedValueVersionsByPartition.has(key);
    }

    matchesLayer(mapId: string, layerId: string): boolean {
        return this.definitionValue.mapId === mapId && this.definitionValue.layerId === layerId;
    }

    /** Returns whether one output identity still belongs to current coverage. */
    covers(partition: PartitionId): boolean {
        return this.coveredPartitions.has(partitionKey(partition));
    }

    /** Replaces both immutable definition and output coverage as one generation. */
    replace(definition: FilterSubscriptionDefinition, coverage: FilterSubscriptionCoverage): void {
        this.assertLive();
        const nextDefinition = cloneDefinition(definition);
        const nextCoverage = cloneCoverage(coverage);
        if (JSON.stringify(nextDefinition) === JSON.stringify(this.definitionValue)
            && filterSubscriptionCoverageEqual(
                nextCoverage,
                this.coverageValue
            )) {
            return;
        }
        this.definitionValue = nextDefinition;
        this.coverageValue = nextCoverage;
        this.resetCoveredPartitions();
        this.advanceGeneration();
    }

    /** Replaces only output coverage while preserving the planned channel bundle. */
    setCoverage(coverage: FilterSubscriptionCoverage): void {
        this.assertLive();
        if (filterSubscriptionCoverageEqual(coverage, this.coverageValue)) return;
        const nextCoverage = cloneCoverage(coverage);
        const rootsChanged = !rootsEqual(nextCoverage.roots, this.coverageValue.roots)
            || JSON.stringify(nextCoverage.drawingViewport) !== JSON.stringify(this.coverageValue.drawingViewport);
        const previousPartitions = this.coveredPartitions;
        ++this.revision;
        this.coverageValue = nextCoverage;
        this.resetCoveredPartitions();
        const removedPartitions: PartitionId[] = [];
        for (const [key, partition] of previousPartitions) {
            if (this.coveredPartitions.has(key)) continue;
            removedPartitions.push(partition);
            this.expiredHandoffs.delete(key);
            this.acceptedValueVersionsByPartition.delete(key);
            this.expiredWhileSuspended.delete(key);
        }
        // Reorder only on coverage edits. A pan preserves the incarnation of every
        // overlapping pending partition and gives newly visible outputs fresh tokens.
        const nextPending = new Map<string, number>();
        for (const key of this.coveredPartitions.keys()) {
            const token = this.pendingPartitionKeys.get(key);
            if (token !== undefined) nextPending.set(key, token);
            else if (!previousPartitions.has(key)) nextPending.set(key, ++this.nextPendingToken);
        }
        this.pendingPartitionKeys = nextPending;
        this.pendingPriority.clear();
        for (const key of this.priorityOrder.keys()) {
            if (this.pendingPartitionKeys.has(key)) this.pendingPriority.add(key);
        }
        if (removedPartitions.length) {
            this.owner.cancelFilterPartitionExpiries?.(
                this,
                removedPartitions
            );
        }
        if (rootsChanged) {
            this.advanceGeneration();
        } else {
            this.owner.updateFilterSubscription(this, true);
        }
    }

    /** Forces backend re-evaluation without changing definition or coverage. */
    refresh(): void {
        this.assertLive();
        this.advanceGeneration();
    }

    /** Temporarily removes demand while retaining already delivered consumer state. */
    suspend(): void {
        this.assertLive();
        if (this.suspendedValue) {
            return;
        }
        ++this.revision;
        this.suspendedValue = true;
        // A pull can be discarded during a suspension shorter than the
        // replacement debounce. Re-admit pending outputs on resume.
        for (const key of this.pendingPartitionKeys.keys()) {
            this.pendingPartitionKeys.set(key, ++this.nextPendingToken);
        }
        this.owner.updateFilterSubscription(this, true);
    }

    /** Restores suspended demand without changing its semantic generation. */
    resume(): void {
        this.assertLive();
        if (!this.suspendedValue) {
            return;
        }
        ++this.revision;
        this.suspendedValue = false;
        const expiredPartitions = [...this.expiredWhileSuspended]
            .filter(([key, valueVersion]) =>
                this.acceptedValueVersionsByPartition.get(key) === valueVersion
            )
            .flatMap(([key]) => {
                const partition = this.coveredPartitions.get(key);
                return partition ? [partition] : [];
            });
        this.expiredWhileSuspended.clear();
        for (const partition of expiredPartitions) {
            this.markPending(partitionKey(partition));
        }
        if (expiredPartitions.length) {
            this.callbacks.onPartitionsPending?.(
                expiredPartitions,
                this.generationValue
            );
        }
        this.owner.updateFilterSubscription(this, true);
    }

    /** Cancels this consumer's demand. It cannot be reactivated. */
    release(): void {
        if (this.releasedValue) {
            return;
        }
        this.releasedValue = true;
        this.owner.cancelFilterPartitionExpiries?.(this);
        this.owner.releaseFilterSubscription(this);
    }

    /** A local document edit prepares replacement bytes for every covered partition, including delivered ones. */
    fullCoverageRequestJson(): Record<string, unknown> {
        return this.requestJson(this.coverageValue.partitions);
    }

    /** UTF-8 bytes for the immutable definition, filter identity and empty partition array. */
    requestHeaderBytes(): number {
        return this.headerBytes ??= jsonBytes({
            ...this.definitionValue, partitions: [], filterId: this.filterId, generation: this.generationValue
        });
    }

    /** Bytes of group identity repeated in each additional native output key. */
    repeatedIdentityBytes(): number {
        return this.identityBytes ??= outputIdentityBytes({...this.definitionValue, filterId: this.filterId});
    }

    /** Array contents for one output. The planner accounts separately for brackets, keys and commas. */
    requestEntryBytes(partition: PartitionId, byteLimit: number): {partition: number; priorities: number; roots: number} {
        const key = partitionKey(partition);
        const bytes = jsonBytes(partition);
        const priorities = this.priorityOrder.get(key)?.length ?? 0;
        let roots = 0;
        for (const index of this.rootOrder.get(key) ?? []) {
            roots += (roots ? 1 : 0) + jsonBytes(this.coverageValue.roots![index]);
            if (roots > byteLimit) break;
        }
        return {partition: bytes, priorities: priorities ? priorities * (bytes + 1) - 1 : 0, roots};
    }

    /**
     * Project only the selected outputs. Exact roots and priorities retain their own
     * declared order, even when fairness admitted the partitions in a different order.
     */
    requestJson(selected: readonly PartitionId[] = [...this.pendingOutputs()]): Record<string, unknown> {
        const partitions = [...selected].sort((a, b) =>
            this.coverageOrder.get(partitionKey(a))! - this.coverageOrder.get(partitionKey(b))!);
        const indices = (index: Map<string, number[]>) =>
            partitions.flatMap(p => index.get(partitionKey(p)) ?? []).sort((a, b) => a - b);
        const priorities = indices(this.priorityOrder);
        const roots = indices(this.rootOrder);
        return {
            ...cloneDefinition(this.definitionValue),
            ...(this.coverageValue.drawingViewport ? {drawingViewport:{...this.coverageValue.drawingViewport}} : {}),
            partitions: partitions.map(partitionJson),
            ...(priorities.length ? {
                priorityPartitions: priorities.map(i => partitionJson(this.coverageValue.priorityPartitions![i]))
            } : {}),
            ...(roots.length ? {
                roots: roots.map(i => structuredClone(this.coverageValue.roots![i]))
            } : {}),
            filterId: this.filterId,
            generation: this.generationValue
        };
    }

    /** Dispose an identified terminal failure; a later generation or re-entered partition can retry. */
    failPending(outputs: readonly {partition: PartitionId; token: number}[], message: string): void {
        const failed: PartitionId[] = [];
        for (const {partition, token} of outputs) {
            const key = partitionKey(partition);
            if (this.pendingToken(key) !== token) continue;
            this.pendingPartitionKeys.delete(key);
            this.pendingPriority.delete(key);
            this.expiredHandoffs.delete(key);
            failed.push(partition);
        }
        if (!failed.length) return;
        if (this.callbacks.onPartitionsFailed) this.callbacks.onPartitionsFailed(failed, this.generation, message);
        else this.reportError(message);
        this.owner.updateFilterSubscription(this, false);
    }

    /** A definition that cannot fit even without outputs fails once for its current coverage. */
    failAllPending(message: string): void {
        this.failPending([...this.pendingPartitionKeys].map(([key, token]) => ({
            partition: this.coveredPartitions.get(key)!, token
        })), message);
    }

    /**
     * Install a subset for this subscription. A current value, including an empty
     * subset, frees its pending slot once onTile returns and the demand token
     * still matches. An already-expired value stays pending for a fresh delivery.
     * Superseded frames leave the current demand alone. An install exception
     * propagates so the stream service can fail the identified demand and
     * the transport can close the connection.
     */
    accept(delivery: TileSubsetDelivery): FilterSubsetAdmission {
        if (this.releasedValue || this.suspendedValue ||
            delivery.generation !== this.generationValue ||
            !this.covers(delivery.partition)) {
            return "benign-rejection";
        }
        const expiresAtMs = delivery.conversionTimestampMs !== null &&
            delivery.ttlMs !== null
            ? delivery.conversionTimestampMs + delivery.ttlMs
            : null;
        const finiteExpiry = expiresAtMs !== null &&
            Number.isFinite(expiresAtMs)
            ? expiresAtMs
            : null;
        const remainsPending = finiteExpiry !== null &&
            Date.now() > finiteExpiry;
        const tokenBeforeInstall = this.pendingPartitionKeys.get(delivery.partitionKey);
        const installResult = this.callbacks.onTile(
            delivery,
            remainsPending
        );
        // Installing publishes synchronously. An observer can replace or withdraw
        // this subscription before onTile returns; its new demand owns a different token.
        if (installResult.status === "superseded" || this.releasedValue || this.suspendedValue ||
            this.generation !== delivery.generation || !this.covers(delivery.partition) ||
            this.pendingPartitionKeys.get(delivery.partitionKey) !== tokenBeforeInstall) {
            return "benign-rejection";
        }
        this.acceptedValueVersionsByPartition.set(
            delivery.partitionKey,
            installResult.valueVersion
        );
        if (remainsPending) {
            this.markPending(delivery.partitionKey, true);
            this.owner.cancelFilterPartitionExpiries?.(
                this,
                [delivery.partition]
            );
            // An already-expired handoff can leave the logical body unchanged,
            // so bypass suppression and give mapget a fresh reconciliation.
            this.owner.updateFilterSubscription(this, true);
        } else {
            this.pendingPartitionKeys.delete(delivery.partitionKey);
            this.pendingPriority.delete(delivery.partitionKey);
            this.expiredHandoffs.delete(delivery.partitionKey);
            this.owner.updateFilterPartitionExpiry?.(
                this,
                delivery.partition,
                installResult.valueVersion,
                finiteExpiry
            );
            this.owner.updateFilterSubscription(this, false);
        }
        return "accepted";
    }

    /** Internal scheduler boundary; expires only the installed value incarnation. */
    expirePartitions(tokens: ReadonlyArray<{
        partitionKey: string;
        valueVersion: number;
    }>): void {
        if (this.releasedValue) {
            return;
        }
        const partitions = tokens
            .filter(token =>
                this.acceptedValueVersionsByPartition.get(token.partitionKey) ===
                    token.valueVersion
            )
            .flatMap(token => {
                const partition = this.coveredPartitions.get(
                    token.partitionKey
                );
                return partition ? [partition] : [];
            });
        if (!partitions.length) {
            return;
        }
        if (this.suspendedValue) {
            for (const token of tokens) {
                if (this.acceptedValueVersionsByPartition.get(
                    token.partitionKey
                ) ===
                    token.valueVersion) {
                    this.expiredWhileSuspended.set(
                        token.partitionKey,
                        token.valueVersion
                    );
                }
            }
            return;
        }
        for (const partition of partitions) {
            this.markPending(partitionKey(partition));
        }
        this.callbacks.onPartitionsPending?.(
            partitions,
            this.generationValue
        );
        this.owner.updateFilterSubscription(this, true);
    }

    /** A spatial exclusion completes a pending output without a subset. Its window must still own that demand. */
    acceptStatus(status: MapTileStreamFilterStatusPayload,
                 ownsOutput?: (key: string, token: number) => boolean): void {
        if (this.releasedValue || this.suspendedValue ||
            status.generation !== this.generationValue) {
            return;
        }
        if (!status.excludedPartitions?.length) {
            this.callbacks.onStatus?.(status);
            return;
        }
        const excluded: PartitionId[] = [];
        for (const value of status.excludedPartitions) {
            const partition = parsePartition(value);
            const key = partitionKey(partition);
            const token = this.pendingToken(key);
            if (token === undefined || (ownsOutput && !ownsOutput(key, token))) continue;
            this.pendingPartitionKeys.delete(key);
            this.pendingPriority.delete(key);
            this.expiredHandoffs.delete(key);
            this.acceptedValueVersionsByPartition.delete(key);
            this.expiredWhileSuspended.delete(key);
            excluded.push(partition);
        }
        if (excluded.length) this.owner.cancelFilterPartitionExpiries?.(this, excluded);
        this.callbacks.onStatus?.({...status, excludedPartitions: excluded.map(partitionJson)});
        if (excluded.length) this.owner.updateFilterSubscription(this, false);
    }

    /** Internal transport error boundary for malformed or failed deliveries. */
    reportError(message: string): void {
        if (!this.releasedValue) {
            this.callbacks.onError?.(message);
        }
    }

    /**
     * Internal transport acknowledgement for a sent or already-current
     * request envelope.
     */
    notifyRequestSynchronized(): void {
        if (!this.releasedValue && !this.suspendedValue) {
            this.callbacks.onRequestSynchronized?.();
        }
    }

    private advanceGeneration(): void {
        this.owner.cancelFilterPartitionExpiries?.(this);
        this.generationValue = this.owner.nextFilterGeneration?.() ?? this.generationValue + 1;
        this.headerBytes = undefined;
        this.identityBytes = undefined;
        ++this.revision;
        this.resetPendingPartitions();
        this.owner.updateFilterSubscription(this, true);
    }

    private markPending(key: string, renew = false): void {
        if (!renew && this.pendingPartitionKeys.has(key)) return;
        this.pendingPartitionKeys.delete(key);
        this.pendingPartitionKeys.set(key, ++this.nextPendingToken);
        if (this.priorityOrder.has(key)) this.pendingPriority.add(key);
        if (renew) this.expiredHandoffs.add(key);
    }

    private resetPendingPartitions(): void {
        this.expiredHandoffs.clear();
        this.pendingPriority.clear();
        this.pendingPartitionKeys.clear();
        this.acceptedValueVersionsByPartition.clear();
        this.expiredWhileSuspended.clear();
        for (const key of this.coveredPartitions.keys()) {
            this.pendingPartitionKeys.set(key, ++this.nextPendingToken);
        }
        for (const key of this.priorityOrder.keys()) {
            if (this.pendingPartitionKeys.has(key)) this.pendingPriority.add(key);
        }
    }

    private resetCoveredPartitions(): void {
        this.coveredPartitions = new Map();
        this.coverageOrder.clear();
        this.priorityOrder.clear();
        this.rootOrder.clear();
        this.coverageValue.partitions.forEach((partition, index) => {
            const key = partitionKey(partition);
            this.coveredPartitions.set(key, partition);
            this.coverageOrder.set(key, index);
        });
        const indexByPartition = (map: Map<string, number[]>, partition: PartitionId, index: number) => {
            const key = partitionKey(partition);
            const indices = map.get(key);
            if (indices) indices.push(index);
            else map.set(key, [index]);
        };
        this.coverageValue.priorityPartitions?.forEach((p, i) => indexByPartition(this.priorityOrder, p, i));
        this.coverageValue.roots?.forEach((root, i) => indexByPartition(this.rootOrder, root.partition, i));
    }

    private assertLive(): void {
        if (this.releasedValue) {
            throw new Error(`Filter subscription '${this.filterId}' has already been released.`);
        }
    }
}

export type TileAttachmentState = "pending" | "ready" | "failed" | "released";

export interface TileAttachmentValue {
    readonly bytes: Uint8Array;
    readonly etag: string | null;
    readonly mimeType: string;
}

/** Narrow owner interface for request coalescing and last-ref cleanup. */
export interface TileAttachmentOwner {
    releaseTileAttachment(ref: TileAttachmentRef): void;
}

/** Retained reference to one separately transferred tile attachment. */
export class TileAttachmentRef {
    state: TileAttachmentState = "pending";
    value: TileAttachmentValue | null = null;
    error: string | null = null;

    constructor(
        private readonly owner: TileAttachmentOwner,
        readonly key: string,
        readonly ready: Promise<TileAttachmentValue | null>
    ) {}

    release(): void {
        if (this.state === "released") {
            return;
        }
        this.state = "released";
        this.value = null;
        this.owner.releaseTileAttachment(this);
    }
}
