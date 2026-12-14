import {OutsideSpatialExtentError, type SpatialRequestContext} from "./spatial-extent.model";
import type {InfoMessageRef} from "../diagnostics/info-message.model";
import type {ConnectionDiagnostics} from "../diagnostics/diagnostics.model";
import { Injectable, NgZone, OnDestroy } from "@angular/core";
import { BehaviorSubject, Subject, Subscription } from "rxjs";
import { z } from "zod";
import { rejectAction } from "../action/action.model";
import { featureIdentitySchema } from "../inspection/feature-identity.model";
import { TileFeatureId } from "../inspection/inspection.model";
import { coreLib, uint8ArrayToWasmOrThrow } from "../integrations/wasm.adapter";
import {
    ConnectionRetryAttempt,
    connectionRetryDeadline,
    ConnectionRetryPolicy,
    recordConnectionFailure
} from "./connection-retry-policy.model";
import { InfoMessageService } from "../diagnostics/info.service";
import {
    formatFeatureInspectionTarget,
    namedFeatureReferenceJson,
    parseFeatureInspectionTarget,
    stripFeatureInspectionTarget,
    type FeaturePickTarget,
    type NamedFeatureReference
} from "../inspection/feature-identity.model";

import { AppStateService } from "../appstate/appstate.service";
import { MapDataState } from "./mapdata.state";
import { FeatureWrapper, InspectionFeatureTile } from "./feature-inspection.adapter";
import {
    FilterSubscriptionCallbacks,
    FilterSubscriptionCoverage,
    FilterSubscriptionDefinition,
    FilterSubscriptionRef,
    TileAttachmentRef,
    TileAttachmentValue,
    TileSubsetDelivery
} from "./filter-subscription.model";
import { MapDataService } from "./mapdata.service";
import { VirtualSourceService } from "../drawing/virtual-source.service";
import type { MapgetLayer } from "./mapget-layer.model";
import {
    parseMapPartitionKey,
    parseMapPartitionKeyOrNull,
    parsePartition,
    partitionJson,
    partitionKey,
    partitionKeySuffix,
    type ObjectPartitionId,
    type PartitionId
} from "./partition.model";
import { ViewportRequestWindow, type ViewportWindowSnapshot } from "./viewport-request-window.model";
import { TileExpiryScheduler } from "./tile-expiry-scheduler.util";
import { MapTileStreamClientInteractive, MapTileStreamClientTiles } from "./map-tile-stream.client";
import {
    MapTileRequestStatus,
    type MapTileStreamFilterStatusPayload,
    type MapTileStreamSourceCatalogChangePayload,
    type MapTileStreamStatusPayload,
    type MapTileStreamTransportCompressionStats
} from "./map-tile-stream.protocol";

export interface RetainedTileExpiryOwner {
    expireTiles(tokens: ReadonlyArray<{
        tileId: string | number;
        valueVersion: number;
    }>): void;
}

type StreamExpiryOwner = RetainedTileExpiryOwner | FilterSubscriptionRef;

export interface BackendRequestProgress {
    done: number;
    total: number;
    allDone: boolean;
    requestId?: number;
}

export interface ObjectPartitionAssociation {
    readonly partition: ObjectPartitionId;
    readonly bounds?: readonly [number, number, number, number];
    readonly discoveryTileId: number;
}

export interface ObjectDiscoveryCoverage {
    readonly associations: readonly ObjectPartitionAssociation[];
    readonly expiresAtMs: number | null;
}

interface ObjectDiscoveryTileValue {
    readonly objects: ReadonlyArray<{
        partition: ObjectPartitionId;
        bounds?: readonly [number, number, number, number];
    }>;
    readonly expiresAtMs: number | null;
}

interface ObjectDiscoveryCacheEntry {
    value?: ObjectDiscoveryTileValue;
    pending?: Promise<ObjectDiscoveryTileValue>;
}

const MAX_OBJECT_DISCOVERY_CACHE_TILES = 4096;

/** Bound the distinct partitions in a one-shot inspection request, independently of viewport settings. */
const MAX_ONE_SHOT_PARTITIONS = 512;

/**
 * Owns interactive filter transport and attachment refs.
 *
 * Delivered subsets are transferred directly to their subscription owner.
 * Complete feature data is fetched only through feature-restricted, one-shot
 * `/tiles` requests for inspection and is never inserted into a viewport cache.
 */
@Injectable({ providedIn: "root" })
export class MapTileStreamService implements OnDestroy {
    private connectionNotice?: InfoMessageRef;
    private protocolNotice?: InfoMessageRef;
    /** Only successfully located foreign references enter this bounded generation-qualified cache. */
    private readonly locatedFeatureReferences = new Map<string, TileFeatureId[]>();
    readonly tilePipelinePaused$ = new BehaviorSubject<boolean>(false);
    readonly actionClientId$ = new BehaviorSubject<string | null>(null);
    readonly actionControlReceived = new Subject<{ payload: unknown; receivedAt: number }>();
    readonly filterStatusReceived =
        new Subject<MapTileStreamFilterStatusPayload>();

    private tileStream: MapTileStreamClientInteractive | null = null;
    private pageHidden = false;
    private pageResumeFrame: number | null = null;
    private readonly filterSubscriptionsById =
        new Map<string, FilterSubscriptionRef>();
    private nextFilterSubscriptionId = 0;
    private generationSerial = 0;
    private readonly viewportWindow = new ViewportRequestWindow();
    private admissionRetry?: ReturnType<typeof setTimeout>;
    private busyAttempts = 0;
    private partitionLimit = Infinity;
    private omitOffsets = false;
    private updateTimer: ReturnType<typeof setTimeout> | null = null;
    private refillTimer: ReturnType<typeof setTimeout> | null = null;
    private refillStartedAt?: number;
    private updatePending = false;
    private updateInProgress = false;
    private updateRequestedWhilePaused = false;
    private forceNextUpdate = false;
    private readonly tileExpiryScheduler =
        new TileExpiryScheduler<StreamExpiryOwner, string | number>(
            (owner, tokens) => {
                if (owner instanceof FilterSubscriptionRef) {
                    owner.expirePartitions(tokens.map(token => ({
                        partitionKey: String(token.tileId),
                        valueVersion: token.valueVersion
                    })));
                } else {
                    owner.expireTiles(tokens);
                }
            }
        );
    private connectionRetry?: ConnectionRetryAttempt;
    private catalogRetry?: ConnectionRetryAttempt;
    private catalogRetryTerminal = false;
    private catalogFailureRevision: number | null = null;
    private catalogRefreshController?: AbortController;
    private catalogEpoch = 0;
    private destroyed = false;
    private connectionTerminalError = "";
    private activeInspectionLoads = 0;
    private retryPolicy: ConnectionRetryPolicy;
    private readonly stateSubscriptions = new Subscription();
    private readonly connectionRetryOwner: RetainedTileExpiryOwner = {
        expireTiles: () => {
            if (this.connectionRetry) this.connectionRetry.at = 0;
            this.forceNextUpdate = true;
            this.scheduleUpdate();
        }
    };
    /** Catalog HTTP recovery shares timer infrastructure, never the socket's failure state. */
    private readonly catalogRetryOwner: RetainedTileExpiryOwner = {
        expireTiles: () => {
            if (this.catalogRetry) this.catalogRetry.at = 0;
            this.requestSourceCatalogRefresh();
        }
    };
    private readonly connectionRetryScheduler = new TileExpiryScheduler<RetainedTileExpiryOwner, string>(
        (owner, tokens) => {
            if (!this.backendProtocolMismatchActive) owner.expireTiles(tokens);
        }
    );
    private readonly updateDebounceMs = 25;
    private readonly refillQuietMs = 100;
    private readonly refillMaxLatencyMs = 500;
    private lastUpdateAt = 0;

    private viewportLoadStartedAtMs: number | null = null;
    private viewportCompletedAtMs: number | null = null;
    private sourceCatalogReloadPromise: Promise<void> | null = null;
    private sourceCatalogRefreshTargetRevision: number | null = null;
    /** Guarantees an authoritative refresh after an older connection's in-flight reload completes. */
    private sourceCatalogReloadAfterCurrent: boolean = false;
    private backendProtocolMismatchActive = false;
    private readonly liveAttachments = new Map<string, {
        controller: AbortController;
        refs: Set<TileAttachmentRef>;
        promise: Promise<TileAttachmentValue | null>;
    }>();
    private readonly objectDiscoveryCache =
        new WeakMap<MapgetLayer, Map<number, ObjectDiscoveryCacheEntry>>();

    constructor(
        private readonly stateService: AppStateService,
        private readonly mapInfo: MapDataService,
        private readonly messageService: InfoMessageService,
        private readonly ngZone: NgZone,
        public readonly state: MapDataState,
        private readonly virtualSources?: VirtualSourceService
    ) {
        this.retryPolicy = this.state.connectionRetryPolicy;
        this.stateSubscriptions.add(this.state.connectionRetryPolicyChanges.subscribe(() => this.applyRetryPolicy()));
        this.stateSubscriptions.add(this.state.tilePullCompressionEnabledState.subscribe(enabled =>
            this.tileStream?.setPullCompressionEnabled(enabled)
        ));
        this.stateSubscriptions.add(this.mapInfo.dataSourceInfoChanged.subscribe(mapIds => {
            if (mapIds.length && mapIds.every(mapId => this.virtualSources?.owns(mapId))) return;
            this.ngZone.runOutsideAngular(() => {
                this.resetViewportWindow();
                this.tileStream?.resetAfterDataSourceInfoChange();
                this.scheduleUpdate();
            });
        }));
        this.stateSubscriptions.add(this.mapInfo.sourceCatalogLoaded.subscribe(revision => {
            const target = this.sourceCatalogRefreshTargetRevision;
            if (target === null || (revision !== null && revision >= target)) {
                this.sourceCatalogRefreshTargetRevision = null;
                this.clearCatalogRetry();
                this.scheduleUpdate();
            }
        }));
    }

    async initialize(): Promise<void> {
        this.tileStream = new MapTileStreamClientInteractive(
            "/interactive",
            this.mapInfo.tileLayerParser,
            stringPoolId => !this.virtualSources?.owns(stringPoolId)
        );
        this.tileStream.onClientId = clientId => this.actionClientId$.next(clientId);
        this.tileStream.onActionControl = (payload, receivedAt) => this.actionControlReceived.next({ payload, receivedAt });
        this.tileStream.setPullCompressionEnabled(
            this.state.tilePullCompressionEnabled
        );
        this.tileStream.setFrameProcessingPaused(this.tilePipelinePaused);
        this.tileStream.onSubsets = payload =>
            this.ngZone.runOutsideAngular(() => this.acceptSubset(payload));
        this.tileStream.onFields = () =>
            this.mapInfo.invalidateFieldDictBlobCache();
        this.tileStream.onRequestContext = context =>
            this.ngZone.runOutsideAngular(() => this.acknowledgeWindow(context.requestId));
        this.tileStream.onWindowStatus = status =>
            this.ngZone.runOutsideAngular(() => this.acceptRequestStatus(status));
        this.tileStream.onFilterStatus = status =>
            this.ngZone.runOutsideAngular(() => this.acceptFilterStatus(status));
        this.tileStream.onSourceCatalogChanged = change =>
            this.ngZone.runOutsideAngular(() =>
                this.handleSourceCatalogChanged(change)
            );
        this.tileStream.onSourcesRevisionChanged = (revision, reconnected) =>
            this.ngZone.runOutsideAngular(() => {
                this.clearConnectionFailure();
                this.handleSourcesRevisionChanged(revision, reconnected);
            });
        this.tileStream.onOpen = () => this.ngZone.run(() => {
            this.backendProtocolMismatchActive = false;
            this.connectionNotice?.dismiss();
            this.protocolNotice?.dismiss();
            this.connectionNotice = undefined;
            this.protocolNotice = undefined;
            // A websocket reconnect creates a blank server-side session, so
            // offer current demand from the browser backlog.
            this.scheduleUpdate();
        });
        this.tileStream.onProtocolMismatch = mismatch => {
            const actual =
                `${mismatch.actual.major}.${mismatch.actual.minor}.${mismatch.actual.patch}`;
            const expected =
                `${mismatch.expected.major}.${mismatch.expected.minor}.x`;
            this.resetViewportWindow();
            this.backendProtocolMismatchActive = true;
            ++this.catalogEpoch;
            this.catalogRefreshController?.abort();
            this.sourceCatalogRefreshTargetRevision = null;
            this.sourceCatalogReloadAfterCurrent = false;
            this.clearCatalogRetry();
            this.connectionRetryScheduler.dispose();
            this.connectionRetry = undefined;
            this.showBackendProtocolError(
                `The map backend uses unsupported tile-stream protocol ${actual}; ` +
                `this erdblick build requires ${expected}.`
            );
        };
        this.tileStream.onError = event => {
            if (this.pageHidden) {
                return;
            }
            console.error("Tile WebSocket error.", event);
            if (!this.backendProtocolMismatchActive) {
                this.scheduleConnectionRetry("Could not connect to the map backend.");
                this.showBackendConnectionError(
                    "Could not connect to the map backend."
                );
            }
        };
        this.tileStream.onClose = event => {
            this.resetViewportWindow();
            if (this.pageHidden) {
                return;
            }
            if (!this.backendProtocolMismatchActive && event.code !== 1000) {
                const detail = event.reason ? ` (${event.reason})` : "";
                this.showBackendConnectionError(
                    `The map backend connection was closed${detail}.`
                );
                if (event.code === 1002 || event.code === 1003 || event.code === 1008) {
                    this.connectionTerminalError = event.reason || "Backend rejected the connection.";
                    this.connectionRetryScheduler.cancelOwner(this.connectionRetryOwner);
                    this.connectionRetry = undefined;
                } else {
                    this.scheduleConnectionRetry(event.reason || "Backend connection closed.");
                }
            }
            if (!this.backendProtocolMismatchActive) {
                this.scheduleUpdate();
            }
        };
        this.ngZone.runOutsideAngular(() => {
            window.addEventListener("beforeunload", this.onBeforeUnload);
            window.addEventListener("pagehide", this.onPageHide);
            window.addEventListener("pageshow", this.onPageShow);
        });
        this.requestSourceCatalogRefresh();
        await this.sourceCatalogReloadPromise;
        this.scheduleUpdate();
    }

    /** WebKit may cancel fetches before pagehide; resume only when this document renders again. */
    private readonly onBeforeUnload = (): void => {
        this.onPageHide();
        // A zero-delay timer can reopen the socket while WebKit is still unloading.
        this.pageResumeFrame = requestAnimationFrame(() => {
            this.pageResumeFrame = null;
            this.onPageShow();
        });
    };

    /** Stops transport work without destroying state that a back/forward-cache restore still needs. */
    private readonly onPageHide = (): void => {
        this.cancelPageResume();
        this.pageHidden = true;
        this.catalogRefreshController?.abort();
        this.connectionRetryScheduler.cancelOwner(this.catalogRetryOwner);
        this.clearUpdateTimers();
        this.resetViewportWindow();
        this.tileStream?.setFrameProcessingPaused(true);
        this.tileStream?.close(1000, "page hidden");
    };

    /** A back/forward-cache restore opens a new session from the current browser backlog. */
    private readonly onPageShow = (): void => {
        this.cancelPageResume();
        if (!this.pageHidden || this.destroyed) {
            return;
        }
        this.pageHidden = false;
        this.tileStream?.clearPendingFrames();
        this.tileStream?.setFrameProcessingPaused(this.tilePipelinePaused);
        this.forceNextUpdate = true;
        if (!this.backendProtocolMismatchActive) {
            this.requestSourceCatalogRefresh(null, true);
            this.scheduleUpdate();
        }
    };

    /** Prevents a deferred cancelled-navigation recovery from reviving a hidden or destroyed page. */
    private cancelPageResume(): void {
        if (this.pageResumeFrame !== null) {
            cancelAnimationFrame(this.pageResumeFrame);
            this.pageResumeFrame = null;
        }
    }

    /** Removes page listeners and releases the owned transport when the Angular root is destroyed. */
    ngOnDestroy(): void {
        this.destroyed = true;
        this.sourceCatalogRefreshTargetRevision = null;
        this.sourceCatalogReloadAfterCurrent = false;
        this.connectionNotice?.dismiss();
        this.protocolNotice?.dismiss();
        this.stateSubscriptions.unsubscribe();
        window.removeEventListener("beforeunload", this.onBeforeUnload);
        window.removeEventListener("pagehide", this.onPageHide);
        window.removeEventListener("pageshow", this.onPageShow);
        this.onPageHide();
        this.tileStream?.destroy();
        this.tileStream = null;
        this.tileExpiryScheduler.dispose();
        this.connectionRetryScheduler.dispose();
    }

    /** Sends an action reply on its original live connection without opening another transport. */
    sendActionControl(clientId: string, payload: object): boolean {
        return this.tileStream?.sendActionControl(clientId, payload) ?? false;
    }

    /** A reused filter ID cannot accept a delayed delivery from its previous owner. */
    nextFilterGeneration(): number {
        return ++this.generationSerial;
    }

    createFilterSubscription(
        definition: FilterSubscriptionDefinition,
        coverage: FilterSubscriptionCoverage,
        callbacks: FilterSubscriptionCallbacks,
        filterId?: string
    ): FilterSubscriptionRef {
        if (this.virtualSources?.owns(definition.mapId)) {
            return this.virtualSources.subscribe(definition, coverage, callbacks);
        }
        const resolvedId = filterId?.trim() ||
            `erdblick-filter-${++this.nextFilterSubscriptionId}`;
        if (this.filterSubscriptionsById.has(resolvedId)) {
            throw new Error(`Filter subscription '${resolvedId}' already exists.`);
        }
        const ref = new FilterSubscriptionRef(
            this,
            resolvedId,
            definition,
            coverage,
            callbacks
        );
        this.filterSubscriptionsById.set(resolvedId, ref);
        // Most styled layers are created immediately before their first
        // viewport reconciliation. Avoid sending an empty generation that has
        // no output demand and will be replaced a few milliseconds later.
        if (coverage.partitions.length > 0) {
            this.updateFilterSubscription(ref, true);
        }
        return ref;
    }

    /**
     * Resolve visible spatial discovery tiles into one ordered object union.
     * Per-tile results are cached only for their advertised semantic lifetime;
     * concurrent callers share the same bounded HTTP batch.
     */
    async discoverObjectPartitions(
        layer: MapgetLayer,
        discoveryTileIds: readonly number[],
        context?: SpatialRequestContext
    ): Promise<ObjectDiscoveryCoverage> {
        if (layer.origin === "virtual") {
            return {
                associations: [{partition: {kind: "object", id: "0"}, discoveryTileId: 0}],
                expiresAtMs: null
            };
        }
        if (layer.partitionKind !== "object" ||
            layer.tileAssociationLevel === null) {
            throw new Error(
                `Layer '${layer.key}' does not advertise object discovery.`
            );
        }
        const uniqueTiles = [...new Set(discoveryTileIds.map(Number))].filter(tile => !context ||
            this.mapInfo.permitsSpatialTile(layer.mapId, layer.layerId, tile, context.policy));
        if (!uniqueTiles.length) {
            return { associations: [], expiresAtMs: null };
        }
        let cache = this.objectDiscoveryCache.get(layer);
        if (!cache) {
            cache = new Map();
            this.objectDiscoveryCache.set(layer, cache);
        }
        const now = Date.now();
        const missing = uniqueTiles.filter(tileId => {
            const entry = cache!.get(tileId);
            return !entry?.pending && (!entry?.value ||
                (entry.value.expiresAtMs !== null && now >= entry.value.expiresAtMs));
        });
        for (let offset = 0; offset < missing.length; offset += 256) {
            const tileIds = missing.slice(offset, offset + 256);
            const batch = this.fetchObjectDiscoveryBatch(layer, tileIds);
            tileIds.forEach((tileId, index) => {
                const pending = batch.then(values => values[index]);
                const entry: ObjectDiscoveryCacheEntry = { pending };
                cache!.set(tileId, entry);
                pending.then(value => {
                    if (cache!.get(tileId) === entry) {
                        cache!.set(tileId, { value });
                    }
                }).catch(() => {
                    if (cache!.get(tileId) === entry) {
                        cache!.delete(tileId);
                    }
                });
            });
        }
        const values = await Promise.all(uniqueTiles.map(async tileId => {
            const entry = cache!.get(tileId);
            if (entry?.pending) {
                return entry.pending;
            }
            if (entry?.value) {
                return entry.value;
            }
            throw new Error(
                `Object discovery cache lost tile '${tileId}'.`
            );
        }));
        this.trimObjectDiscoveryCache(cache, new Set(uniqueTiles));
        const seen = new Set<string>();
        const associations: ObjectPartitionAssociation[] = [];
        let expiresAtMs: number | null = null;
        values.forEach((value, tileIndex) => {
            if (value.expiresAtMs !== null) {
                expiresAtMs = expiresAtMs === null
                    ? value.expiresAtMs
                    : Math.min(expiresAtMs, value.expiresAtMs);
            }
            for (const object of value.objects) {
                const key = partitionKey(object.partition);
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                associations.push({
                    partition: object.partition,
                    ...(object.bounds ? { bounds: object.bounds } : {}),
                    discoveryTileId: uniqueTiles[tileIndex]
                });
            }
        });
        return { associations, expiresAtMs };
    }

    /** Bound long-running pan sessions without evicting current or in-flight discovery. */
    private trimObjectDiscoveryCache(
        cache: Map<number, ObjectDiscoveryCacheEntry>,
        protectedTileIds: ReadonlySet<number>
    ): void {
        if (cache.size <= MAX_OBJECT_DISCOVERY_CACHE_TILES) {
            return;
        }
        for (const [tileId, entry] of cache) {
            if (cache.size <= MAX_OBJECT_DISCOVERY_CACHE_TILES) {
                break;
            }
            if (!entry.pending && !protectedTileIds.has(tileId)) {
                cache.delete(tileId);
            }
        }
    }

    /** Load one server-limited discovery batch and validate every response slot. */
    private async fetchObjectDiscoveryBatch(
        layer: MapgetLayer,
        tileIds: readonly number[]
    ): Promise<ObjectDiscoveryTileValue[]> {
        const response = await fetch("/objects/discover", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                requests: [{
                    mapId: layer.mapId,
                    layerId: layer.layerId,
                    ...(layer.sourceId ? { sourceId: layer.sourceId } : {}),
                    tileIds
                }]
            })
        });
        if (!response.ok) {
            throw new Error(
                `Object discovery for '${layer.key}' failed with ` +
                `${response.status} ${response.statusText}.`
            );
        }
        const body = await response.json() as { responses?: unknown[] };
        if (!Array.isArray(body.responses) ||
            body.responses.length !== tileIds.length) {
            throw new Error(
                `Object discovery for '${layer.key}' returned an ` +
                "incomplete response."
            );
        }
        const byTile = new Map<number, ObjectDiscoveryTileValue>();
        for (const raw of body.responses) {
            const item = raw as {
                mapId?: unknown;
                layerId?: unknown;
                tileId?: unknown;
                sourceId?: unknown;
                status?: unknown;
                message?: unknown;
                timestamp?: unknown;
                ttlMs?: unknown;
                objects?: unknown;
            };
            const tileId = Number(item.tileId);
            if (item.mapId !== layer.mapId ||
                item.layerId !== layer.layerId ||
                item.sourceId !== (layer.sourceId || undefined) ||
                !tileIds.includes(tileId) ||
                byTile.has(tileId)) {
                throw new Error(
                    `Object discovery for '${layer.key}' returned an ` +
                    "unexpected identity."
                );
            }
            if (item.status === "failed") {
                throw new Error(
                    `Object discovery for '${layer.key}' tile ${tileId} ` +
                    `failed: ${String(item.message ?? "unknown error")}`
                );
            }
            if (item.status !== "success" && item.status !== "unavailable") {
                throw new Error(
                    `Object discovery for '${layer.key}' returned invalid status.`
                );
            }
            const timestamp = Number(item.timestamp);
            const ttlMs = Number(item.ttlMs);
            const expiresAtMs = timestamp + ttlMs;
            if (!Number.isSafeInteger(timestamp) || timestamp < 0 ||
                !Number.isSafeInteger(ttlMs) || ttlMs < 0 ||
                !Number.isSafeInteger(expiresAtMs)) {
                throw new Error(
                    `Object discovery for '${layer.key}' returned invalid freshness.`
                );
            }
            const objects = item.status === "success"
                ? this.parseDiscoveredObjects(item.objects, layer.key)
                : [];
            byTile.set(tileId, {
                objects,
                expiresAtMs: ttlMs === 0 ? null : expiresAtMs
            });
        }
        return tileIds.map(tileId => byTile.get(tileId)!);
    }

    /** Parse lossless object references and optional WGS84 bounds. */
    private parseDiscoveredObjects(
        value: unknown,
        layerKey: string
    ): ObjectDiscoveryTileValue["objects"] {
        if (!Array.isArray(value)) {
            throw new Error(
                `Object discovery for '${layerKey}' returned invalid objects.`
            );
        }
        return value.map(raw => {
            const item = raw as { id?: unknown; bounds?: unknown };
            const partition = parsePartition({
                kind: "object",
                id: item.id
            });
            if (partition.kind !== "object") {
                throw new Error("Object discovery returned a tile partition.");
            }
            if (item.bounds === undefined) {
                return { partition };
            }
            if (!Array.isArray(item.bounds) || item.bounds.length !== 4 ||
                item.bounds.some(coordinate =>
                    typeof coordinate !== "number" ||
                    !Number.isFinite(coordinate)
                ) ||
                item.bounds[0] < -180 || item.bounds[0] > 180 ||
                item.bounds[2] < -180 || item.bounds[2] > 180 ||
                item.bounds[1] < -90 || item.bounds[3] > 90 ||
                item.bounds[1] > item.bounds[3]) {
                throw new Error(
                    `Object discovery for '${layerKey}' returned invalid bounds.`
                );
            }
            return {
                partition,
                bounds: item.bounds as [number, number, number, number]
            };
        });
    }

    updateFilterSubscription(
        ref: FilterSubscriptionRef,
        force: boolean
    ): void {
        if (!ref.released &&
            this.filterSubscriptionsById.get(ref.filterId) === ref) {
            if (force) {
                if (ref.pendingPartitionCount) {
                    this.viewportLoadStartedAtMs = performance.now();
                    this.viewportCompletedAtMs = null;
                }
                this.forceNextUpdate = true;
                this.scheduleUpdate();
            } else {
                this.scheduleRefill();
            }
        }
    }

    updateFilterPartitionExpiry(
        ref: FilterSubscriptionRef,
        partition: PartitionId,
        valueVersion: number,
        expiresAtMs: number | null
    ): void {
        if (this.filterSubscriptionsById.get(ref.filterId) !== ref ||
            ref.released) {
            return;
        }
        if (expiresAtMs === null) {
            this.tileExpiryScheduler.cancel(ref, partitionKey(partition));
            return;
        }
        this.tileExpiryScheduler.schedule(
            ref,
            partitionKey(partition),
            valueVersion,
            expiresAtMs
        );
    }

    /** Shares the application's indexed one-timer heap with retained non-subset tiles. */
    updateRetainedTileExpiry(
        owner: RetainedTileExpiryOwner,
        tileId: string | number,
        valueVersion: number,
        expiresAtMs: number | null
    ): void {
        // A renewal may retain the old wrapper when its feature disappeared.
        // Re-arming that elapsed lifetime would create an immediate request loop.
        if (expiresAtMs === null || expiresAtMs <= Date.now()) {
            this.tileExpiryScheduler.cancel(owner, tileId);
            return;
        }
        this.tileExpiryScheduler.schedule(
            owner,
            tileId,
            valueVersion,
            expiresAtMs
        );
    }

    cancelRetainedTileExpiries(
        owner: RetainedTileExpiryOwner
    ): void {
        this.tileExpiryScheduler.cancelOwner(owner);
    }

    cancelFilterPartitionExpiries(
        ref: FilterSubscriptionRef,
        partitions?: readonly PartitionId[]
    ): void {
        if (partitions) {
            for (const partition of partitions) {
                this.tileExpiryScheduler.cancel(ref, partitionKey(partition));
            }
            return;
        }
        this.tileExpiryScheduler.cancelOwner(ref);
    }

    releaseFilterSubscription(ref: FilterSubscriptionRef): void {
        if (this.filterSubscriptionsById.get(ref.filterId) !== ref) {
            return;
        }
        this.cancelFilterPartitionExpiries(ref);
        this.filterSubscriptionsById.delete(ref.filterId);
        this.scheduleUpdate();
    }

    retainTileAttachment(request: {
        mapId: string;
        layerId: string;
        partition: PartitionId;
        name: string;
        sourceId?: string;
        incarnation?: number;
        context?: SpatialRequestContext;
    }): TileAttachmentRef {
        request.context ??= this.mapInfo.spatialRequestContextForViewId();
        const key = [
            request.sourceId ?? "",
            request.context.revision,
            request.mapId,
            request.layerId,
            partitionKey(request.partition),
            request.name,
            Math.max(0, Math.trunc(request.incarnation ?? 0))
        ].map(value => encodeURIComponent(String(value))).join("/");
        let live = this.liveAttachments.get(key);
        if (!live) {
            const controller = new AbortController();
            const promise = this.fetchTileAttachment(
                request,
                controller.signal
            );
            live = {
                controller,
                refs: new Set<TileAttachmentRef>(),
                promise
            };
            this.liveAttachments.set(key, live);
            promise.finally(() => {
                if (this.liveAttachments.get(key) === live &&
                    live?.refs.size === 0) {
                    this.liveAttachments.delete(key);
                }
            });
        }
        const ref = new TileAttachmentRef(this, key, live.promise);
        live.refs.add(ref);
        live.promise.then(value => {
            if (ref.state === "released") {
                return;
            }
            if (value) {
                ref.value = value;
                ref.state = "ready";
            } else {
                ref.error = "Attachment transfer returned no value.";
                ref.state = "failed";
            }
        }).catch(error => {
            if (ref.state !== "released") {
                ref.error = error instanceof Error
                    ? error.message
                    : String(error);
                ref.state = "failed";
            }
        });
        return ref;
    }

    releaseTileAttachment(ref: TileAttachmentRef): void {
        const live = this.liveAttachments.get(ref.key);
        if (!live) {
            return;
        }
        live.refs.delete(ref);
        if (live.refs.size === 0) {
            live.controller.abort();
            this.liveAttachments.delete(ref.key);
        }
    }

    /** Fetch the current models from their declared partitions, in selection order. */
    async loadFeatures(
        tileFeatureIds: (TileFeatureId | null)[],
        signal?: AbortSignal,
        context = this.mapInfo.spatialRequestContextForViewId()
    ): Promise<FeatureWrapper[]> {
        const finishLoading = this.beginInspectionLoad();
        try {
            const requested = tileFeatureIds.filter((value): value is TileFeatureId => !!value);
            const local = requested.filter(value => this.virtualSources?.ownsKey(value.mapTileKey));
            const remote = requested.filter(value => !this.virtualSources?.ownsKey(value.mapTileKey));
            const [localResults, remoteResults] = await Promise.all([
                local.length ? this.virtualSources!.loadFeatures(local, signal) : [],
                remote.length ? this.loadFeaturesOnce(remote, signal, context) : []
            ]);
            const resolved = new Map([...localResults, ...remoteResults].map(feature =>
                [this.featureIdentityKey(feature), feature]));
            return requested.flatMap(feature => {
                const result = resolved.get(this.featureIdentityKey(feature));
                return result ? [result] : [];
            });
        } finally {
            finishLoading();
        }
    }

    private async loadFeaturesOnce(
        tileFeatureIds: (TileFeatureId | null)[], signal: AbortSignal | undefined, context: SpatialRequestContext
    ): Promise<FeatureWrapper[]> {
        signal?.throwIfAborted();
        const requested = tileFeatureIds.filter(
            (value): value is TileFeatureId => !!value
        );
        if (!requested.length) {
            return [];
        }
        const direct = await this.loadFeaturesFromDeclaredTiles(requested, signal, context);
        const directByKey = new Map(direct.map(feature => [this.featureIdentityKey(feature), feature]));
        const missing = requested.filter(feature =>
            !directByKey.has(this.featureIdentityKey(feature)) &&
            parseFeatureInspectionTarget(feature.featureId).scope !== "shapepoint"
        );
        if (!missing.length) {
            return requested.flatMap(feature => {
                const result = directByKey.get(this.featureIdentityKey(feature));
                return result ? [result] : [];
            });
        }

        const relocated = await this.locateCanonicalFeatures(missing, signal, context);
        const relocatedRequests = relocated
            .filter((value): value is TileFeatureId => !!value);
        const relocatedFeatures = relocatedRequests.length
            ? await this.loadFeaturesFromDeclaredTiles(relocatedRequests, signal, context)
            : [];
        const relocatedByKey = new Map(relocatedFeatures.map(feature => [
            this.featureIdentityKey(feature),
            feature
        ]));
        const resolvedForOriginal = new Map<string, FeatureWrapper>();
        missing.forEach((original, index) => {
            const identity = relocated[index];
            if (!identity) {
                return;
            }
            const wrapper = relocatedByKey.get(this.featureIdentityKey(identity));
            if (wrapper) {
                resolvedForOriginal.set(this.featureIdentityKey(original), wrapper);
            }
        });
        return requested.flatMap(feature => {
            const key = this.featureIdentityKey(feature);
            const result = directByKey.get(key) ?? resolvedForOriginal.get(key);
            return result ? [result] : [];
        });
    }

    private async loadFeaturesFromDeclaredTiles(
        requested: TileFeatureId[],
        signal: AbortSignal | undefined, context: SpatialRequestContext
    ): Promise<FeatureWrapper[]> {
        signal?.throwIfAborted();
        if (requested.some(feature => !this.permitsFeatureKey(feature.mapTileKey, context)))
            throw new OutsideSpatialExtentError();
        if (this.tilePipelinePaused) {
            this.showInfo(
                "Tile pipeline is paused; cannot load inspection features."
            );
            return [];
        }

        const groups = new Map<string, {
            mapId: string;
            layerId: string;
            sourceId?: string;
            partitions: Map<string, {
                partition: PartitionId;
                ids: string[];
            }>;
        }>();
        for (const feature of requested) {
            const parsed = this.parseMapPartitionKeySafe(feature.mapTileKey);
            if (!parsed) {
                continue;
            }
            const [mapId, layerId, partition] = parsed;
            const target = parseFeatureInspectionTarget(feature.featureId);
            const sourceId = target.scope === "shapepoint" ? target.sourceId : undefined;
            const groupKey = JSON.stringify([mapId, layerId, sourceId]);
            let group = groups.get(groupKey);
            if (!group) {
                group = { mapId, layerId, sourceId, partitions: new Map() };
                groups.set(groupKey, group);
            }
            const key = partitionKey(partition);
            let entry = group.partitions.get(key);
            if (!entry) {
                entry = { partition, ids: [] };
                group.partitions.set(key, entry);
            }
            const baseId = target.baseFeatureId;
            if (!entry.ids.includes(baseId)) {
                entry.ids.push(baseId);
            }
        }
        const distinctPartitionCount = [...groups.values()]
            .reduce((count, group) => count + group.partitions.size, 0);
        if (distinctPartitionCount > MAX_ONE_SHOT_PARTITIONS) {
            throw new Error(
                `Inspection feature request exceeds ` +
                `${MAX_ONE_SHOT_PARTITIONS} partitions.`
            );
        }

        await this.mapInfo.waitForMapLayersReady([...groups.values()], signal);
        signal?.throwIfAborted();

        const transport = new MapTileStreamClientTiles(
            "/tiles",
            this.mapInfo.tileLayerParser,
            stringPoolId => !this.virtualSources?.owns(stringPoolId)
        );
        transport.onFields = () =>
            this.mapInfo.invalidateFieldDictBlobCache();
        const tiles = new Map<string, InspectionFeatureTile[]>();
        transport.onFeatures = blob => {
            const tile = new InspectionFeatureTile(
                this.mapInfo.tileLayerParser,
                blob, "remote", stringPoolId => !this.virtualSources?.owns(stringPoolId), context
            );
            const snapshots = tiles.get(tile.mapTileKey) ?? [];
            snapshots.push(tile);
            tiles.set(tile.mapTileKey, snapshots);
            for (const warning of tile.warnings) console.warn(`Tile warning (${tile.mapTileKey}): ${warning}`);
            if (tile.legalInfo) {
                this.mapInfo.setLegalInfo(tile.mapName, tile.legalInfo);
            }
        };
        const requests = [...groups.values()].map(group => ({
            mapId: group.mapId,
            layerId: group.layerId,
            ...(group.sourceId ? {sourceId: group.sourceId} : {}),
            partitions: [...group.partitions.values()].map(entry =>
                partitionJson(entry.partition)
            ),
            featureIds: [...group.partitions.values()].map(entry => ({
                partition: partitionJson(entry.partition),
                ids: entry.ids
            }))
        }));
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let abort: (() => void) | undefined;
        let catalogSubscription: Subscription | undefined;
        try {
            const cancelled = new Promise<never>((_, reject) => {
                const cancel = (reason: unknown) => {
                    // Stop decoding before a catalog edit releases this map's
                    // dictionaries; promise cleanup alone would run too late.
                    transport.destroy();
                    reject(reason);
                };
                abort = () => cancel(signal?.reason ?? new DOMException("Aborted", "AbortError"));
                signal?.addEventListener("abort", abort, { once: true });
                if (signal?.aborted) abort();
                catalogSubscription = this.mapInfo.dataSourceInfoChanged.subscribe(mapIds => {
                    if ([...groups.values()].some(group => mapIds.includes(group.mapId))) {
                        cancel(new DOMException("Inspection datasource changed.", "AbortError"));
                    }
                });
            });
            const timeoutPromise = new Promise<never>((_, reject) => {
                timeout = setTimeout(
                    () => reject(new Error(
                        "Inspection feature request timed out."
                    )),
                    30_000
                );
            });
            await Promise.race([
                transport.request(requests),
                timeoutPromise,
                cancelled
            ]);
            const received = [...tiles.values()].reduce((count, snapshots) => count + snapshots.length, 0);
            if (received < distinctPartitionCount) {
                console.warn(
                    "Inspection feature request returned fewer partitions than requested.",
                    { requested: distinctPartitionCount, received }
                );
            }
        } finally {
            catalogSubscription?.unsubscribe();
            if (abort) signal?.removeEventListener("abort", abort);
            if (timeout) {
                clearTimeout(timeout);
            }
            transport.destroy();
        }

        return requested.flatMap(feature => {
            const target = parseFeatureInspectionTarget(feature.featureId);
            for (const tile of tiles.get(feature.mapTileKey) ?? []) {
                if (target.scope === "shapepoint" && tile.sourceId !== target.sourceId) continue;
                // Read the optional geometry name during the same lookup that verifies the host.
                const wrapper = tile.peekFeature(target.baseFeatureId, host => {
                    const name = target.scope === "shapepoint" ? host.shapePointGeometryName(target.geometryOrdinal) : undefined;
                    return new FeatureWrapper(feature.featureId, tile, name);
                });
                if (wrapper) return [wrapper];
            }
            return [];
        });
    }

    /**
     * Resolves identities whose picked owner tile does not contain the feature.
     * `/locate` schema-resolves canonical IDs and may return another layer/level.
     */
    private async locateCanonicalFeatures(
        requested: TileFeatureId[],
        signal: AbortSignal | undefined, context: SpatialRequestContext
    ): Promise<Array<TileFeatureId | null>> {
        const requests = requested.map(feature => {
            const parsed = this.parseMapPartitionKeySafe(feature.mapTileKey);
            return parsed && !this.virtualSources?.owns(parsed[0])
                ? {
                    mapId: parsed[0],
                    layerId: parsed[1],
                    partition: partitionJson(parsed[2]),
                    featureId: stripFeatureInspectionTarget(feature.featureId)
                }
                : null;
        });
        const validRequests = requests.filter((value): value is NonNullable<typeof value> => value !== null);
        if (!validRequests.length) {
            return requested.map(() => null);
        }
        try {
            const response = await fetch("/locate", {
                signal,
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ requests: validRequests })
            });
            if (!response.ok) {
                throw new Error(
                    `HTTP ${response.status}: ${response.statusText}`
                );
            }
            const payload = await response.json() as {
                responses?: Array<Array<{
                    tileId?: string;
                    partitionKey?: string;
                    canonicalFeatureId?: string;
                }>>;
            };
            let nextResponseIndex = 0;
            return requests.map((request, requestIndex): TileFeatureId | null => {
                if (!request) {
                    return null;
                }
                const responseIndex = nextResponseIndex++;
                const matches = payload.responses?.[responseIndex] ?? [];
                const candidates = this.locatedFeaturesInCoverage(matches, context)
                    .sort((left, right) =>
                        String(left.partitionKey ?? left.tileId).localeCompare(
                            String(right.partitionKey ?? right.tileId)
                        ) ||
                        String(left.canonicalFeatureId ?? "")
                            .localeCompare(String(right.canonicalFeatureId ?? ""))
                    );
                const candidate = candidates[0];
                const mapTileKey = candidate?.partitionKey ?? candidate?.tileId;
                if (!mapTileKey) {
                    return null;
                }
                return {
                    mapTileKey,
                    featureId: formatFeatureInspectionTarget({
                        ...parseFeatureInspectionTarget(requested[requestIndex].featureId),
                        baseFeatureId: candidate.canonicalFeatureId ?? request.featureId
                    })
                };
            });
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof OutsideSpatialExtentError) throw error;
            console.warn("Canonical feature locate failed.", error);
            return requested.map(() => null);
        }
    }

    /** Resolves a canonical feature string using the backend schema, preserving ambiguous matches for callers. */
    async locateFeature(mapId: string, featureId: string, layerId?: string, signal?: AbortSignal,
        context = this.mapInfo.spatialRequestContextForViewId()): Promise<TileFeatureId[]> {
        if (this.virtualSources?.owns(mapId)) return [];
        const canonicalId = stripFeatureInspectionTarget(featureId);
        return this.locateFeatureRequest(JSON.stringify({ requests: [{
            mapId, ...(layerId ? {layerId} : {}), featureId: canonicalId
        }] }), canonicalId, signal, context);
    }

    /** Resolve named foreign parts only against the target map, without importing its schema into the source. */
    async locateFeatureReference(reference: NamedFeatureReference, signal?: AbortSignal,
        context = this.mapInfo.spatialRequestContextForViewId()): Promise<TileFeatureId[]> {
        signal?.throwIfAborted();
        if (this.virtualSources?.owns(reference.mapId)) return [];
        const referenceJson = namedFeatureReferenceJson(reference);
        const key = context.revision + "\n" + this.mapInfo.schemaScopeSignature([reference.mapId]) + "\n" + referenceJson;
        const cached = this.locatedFeatureReferences.get(key);
        if (cached) return cached.filter(target => this.permitsFeatureKey(target.mapTileKey, context));
        const located = await this.locateFeatureRequest(`{"requests":[${referenceJson}]}`, undefined, signal, context);
        if (key !== context.revision + "\n" + this.mapInfo.schemaScopeSignature([reference.mapId]) + "\n" + referenceJson)
            throw new Error("Target datasource changed while locating the reference. Please retry.");
        if (located.length) {
            this.locatedFeatureReferences.set(key, located);
            if (this.locatedFeatureReferences.size > 256)
                this.locatedFeatureReferences.delete(this.locatedFeatureReferences.keys().next().value!);
        }
        return located;
    }

    /** Convert render picks to persistent canonical identities before inspection or hover publication. */
    async resolveFeaturePicks(picks: FeaturePickTarget[], signal?: AbortSignal,
        context = this.mapInfo.spatialRequestContextForViewId()): Promise<TileFeatureId[]> {
        const sourceMaps = [...new Set(picks.flatMap(pick => {
            const source = this.parseMapPartitionKeySafe(pick.mapTileKey);
            return source ? [source[0]] : [];
        }))];
        const sourceGeneration = this.mapInfo.schemaScopeSignature(sourceMaps);
        const groups = await Promise.all(picks.map(async pick => {
            if (!pick.featureReference) return this.permitsFeatureKey(pick.mapTileKey, context) ? [pick] : [];
            const located = await this.locateFeatureReference(pick.featureReference, signal, context);
            if (!located.length)
                throw new Error(`Referenced ${pick.featureReference.typeId} is unavailable in ${pick.featureReference.mapId}.`);
            return located.map(target => this.applyPickedFeatureSelectors(target, pick));
        }));
        signal?.throwIfAborted();
        if (sourceGeneration !== this.mapInfo.schemaScopeSignature(sourceMaps)) {
            throw new Error("Picked datasource changed while locating the reference. Please retry.");
        }
        const unique = new Map(groups.flat().map(target => [`${target.mapTileKey}\n${target.featureId}`, target]));
        return [...unique.values()];
    }

    /** Synchronous navigation/mask checks may use resolved references, never guess unresolved IDs. */
    cachedFeaturePicks(picks: FeaturePickTarget[], context = this.mapInfo.spatialRequestContextForViewId()): TileFeatureId[] {
        return picks.flatMap(pick => {
            if (!pick.featureReference) return this.permitsFeatureKey(pick.mapTileKey, context) ? [pick] : [];
            const key = context.revision + "\n" + this.mapInfo.schemaScopeSignature([pick.featureReference.mapId]) + "\n"
                + namedFeatureReferenceJson(pick.featureReference);
            return (this.locatedFeatureReferences.get(key) ?? [])
                .filter(target => this.permitsFeatureKey(target.mapTileKey, context))
                .map(target => this.applyPickedFeatureSelectors(target, pick));
        });
    }

    /** Row ordinals remain separate from the named reference until its base ID is canonical. */
    private applyPickedFeatureSelectors(target: TileFeatureId, pick: FeaturePickTarget): TileFeatureId {
        if (!pick.featureReference) return target;
        const baseFeatureId = target.featureId;
        const featureId = pick.attributeIndex !== undefined
            ? formatFeatureInspectionTarget({scope: "attribute", baseFeatureId,
                attributeIndex: pick.attributeIndex, validityIndex: pick.validityIndex})
            : pick.relationIndex !== undefined
                ? formatFeatureInspectionTarget({scope: "relation", baseFeatureId,
                    relationIndex: pick.relationIndex, validityIndex: pick.validityIndex})
                : baseFeatureId;
        return {...target, featureId};
    }

    /** Shared bounded locate response path; a foreign request has no canonical fallback string. */
    private async locateFeatureRequest(body: string, fallbackId: string | undefined, signal: AbortSignal | undefined, context: SpatialRequestContext): Promise<TileFeatureId[]> {
        signal?.throwIfAborted();
        const response = await fetch("/locate", {
            method: "POST", headers: { "Content-Type": "application/json" }, signal,
            body
        });
        if (!response.ok) throw new Error(`Feature locate failed: HTTP ${response.status}`);
        const content = await response.text();
        signal?.throwIfAborted();
        if (content.length > 256 * 1024) throw new Error("Feature locate response exceeds the bound");
        const payload: { responses?: Array<Array<{ partitionKey?: string; tileId?: string; canonicalFeatureId?: string }>> } = JSON.parse(content);
        const candidates = this.locatedFeaturesInCoverage(payload.responses?.[0] ?? [], context);
        if (candidates.length > 100) throw new Error("Feature locate is ambiguous; provide a layer or partition");
        return candidates.flatMap(candidate => {
            const mapTileKey = candidate.partitionKey ?? candidate.tileId;
            const featureId = candidate.canonicalFeatureId ?? fallbackId;
            return mapTileKey && typeof featureId === "string" && featureId
                ? [{ mapTileKey, featureId }] : [];
        });
    }

    /** A located feature can belong to a different layer or map from the requested identity. */
    private locatedFeaturesInCoverage<T extends {partitionKey?: string; tileId?: string}>(
        candidates: T[], context: SpatialRequestContext
    ): T[] {
        let excluded = false;
        const admitted = candidates.filter(candidate => {
            const key = candidate.partitionKey ?? candidate.tileId;
            const parsed = typeof key === "string" ? this.parseMapPartitionKeySafe(key) : null;
            if (!parsed) return false;
            const [mapId, layerId, partition] = parsed;
            if (partition.kind !== "tile" || this.mapInfo.permitsSpatialTile(mapId, layerId, partition.id, context.policy)) return true;
            excluded = true;
            return false;
        });
        if (excluded && !admitted.length) throw new OutsideSpatialExtentError();
        return admitted;
    }

    /** Apply the captured policy on both cached identities and outgoing payload requests. */
    permitsFeatureKey(key: string, context: SpatialRequestContext): boolean {
        const parsed = this.parseMapPartitionKeySafe(key);
        return !parsed || parsed[2].kind !== "tile" ||
            this.mapInfo.permitsSpatialTile(parsed[0], parsed[1], parsed[2].id, context.policy);
    }

    private featureIdentityKey(feature: TileFeatureId): string {
        return JSON.stringify([feature.mapTileKey, feature.featureId]);
    }

    parseMapTileKeySafe(tileKey: string): [string, string, number] | null {
        const parsed = this.parseMapPartitionKeySafe(tileKey);
        return parsed?.[2].kind === "tile"
            ? [parsed[0], parsed[1], parsed[2].id]
            : null;
    }

    /** Parse a generic MapPartitionKey without narrowing an object id. */
    parseMapPartitionKeySafe(
        key: string
    ): [string, string, PartitionId] | null {
        return parseMapPartitionKeyOrNull(coreLib, key);
    }

    get tilePipelinePaused(): boolean {
        return this.tilePipelinePaused$.getValue();
    }

    pauseTilePipeline(source: string = "diagnostics"): void {
        if (this.tilePipelinePaused) {
            return;
        }
        this.tilePipelinePaused$.next(true);
        this.updateRequestedWhilePaused ||= this.updatePending || this.refillTimer !== null;
        this.clearUpdateTimers();
        this.tileStream?.setFrameProcessingPaused(true);
        this.showInfo("Tile pipeline paused");
        console.info(`Tile pipeline paused (${source})`);
    }

    /** Cancel scheduled control updates when pausing, leaving the page or destroying the service. */
    private clearUpdateTimers(): void {
        if (this.updateTimer) {
            clearTimeout(this.updateTimer);
            this.updateTimer = null;
        }
        this.clearRefillTimer();
    }

    resumeTilePipeline(source: string = "diagnostics"): void {
        if (!this.tilePipelinePaused) {
            return;
        }
        this.tilePipelinePaused$.next(false);
        this.tileStream?.setFrameProcessingPaused(false);
        this.showInfo("Tile pipeline resumed");
        console.info(`Tile pipeline resumed (${source})`);
        if (this.updatePending || this.updateRequestedWhilePaused) {
            this.updateRequestedWhilePaused = false;
            this.scheduleUpdate();
        }
    }

    toggleTilePipelinePause(source: string = "diagnostics"): void {
        if (this.tilePipelinePaused) {
            this.resumeTilePipeline(source);
        } else {
            this.pauseTilePipeline(source);
        }
    }

    isTileStreamConnected(): boolean {
        return this.tileStream?.isOpen() ?? false;
    }

    /** Counts actual inspection transfers for connection diagnostics. */
    beginInspectionLoad(): () => void {
        ++this.activeInspectionLoads;
        return () => --this.activeInspectionLoads;
    }

    /** Recomputes waiting deadlines when preferences change, retaining attempts and live work. */
    private applyRetryPolicy(): void {
        this.retryPolicy = this.state.connectionRetryPolicy;
        if (this.connectionRetry && this.connectionRetry.at > 0) {
            this.connectionRetry.at = connectionRetryDeadline(this.retryPolicy, this.connectionRetry);
            this.connectionRetryScheduler.schedule(this.connectionRetryOwner, "connection", 0, this.connectionRetry.at);
        }
        if (this.catalogRetry && this.catalogRetry.at > 0 && !this.catalogRetryTerminal) {
            this.catalogRetry.at = connectionRetryDeadline(this.retryPolicy, this.catalogRetry);
            if (!this.pageHidden && !this.destroyed)
                this.connectionRetryScheduler.schedule(this.catalogRetryOwner, "catalog", 0, this.catalogRetry.at);
        }
    }

    /** Coalesces error/close callbacks for one failed connection attempt. */
    private scheduleConnectionRetry(message: string): void {
        if (this.pageHidden || this.backendProtocolMismatchActive || this.connectionTerminalError) return;
        this.connectionRetry = recordConnectionFailure(this.connectionRetry, message);
        this.connectionRetry.at = connectionRetryDeadline(this.retryPolicy, this.connectionRetry);
        this.connectionRetryScheduler.schedule(this.connectionRetryOwner, "connection", 0, this.connectionRetry.at);
    }

    /** A compatible context/status frame proves recovery; an open TCP/WebSocket alone does not. */
    private clearConnectionFailure(): void {
        this.connectionRetry = undefined;
        this.connectionTerminalError = "";
        this.connectionRetryScheduler.cancelOwner(this.connectionRetryOwner);
    }

    /** Current owner state drives the circle; historical logs and pending counts do not. */
    getConnectionDiagnostics(): ConnectionDiagnostics {
        const catalog = this.mapInfo.getSourceRecoveryState();
        const browserRetrying = this.retryPolicy.enabled && !!this.connectionRetry;
        const activeFilters = [...this.filterSubscriptionsById.values()].some(ref =>
            !ref.released && !ref.suspended && ref.pendingPartitionCount > 0);
        const loading = this.isTileStreamConnected() && !this.connectionRetry &&
            (this.activeInspectionLoads > 0 || activeFilters);
        const describe = (retry: ConnectionRetryAttempt, source: string) => {
            const action = !this.retryPolicy.enabled ? "Automatic retry disabled." :
                retry.at > 0 ? `Retry in ${Math.max(0, Math.ceil((retry.at - Date.now()) / 1000))} s.` : "Retrying.";
            return `${source}: ${retry.message} ${action}`;
        };
        const backendFailed = !!this.connectionRetry || !!this.connectionTerminalError || this.backendProtocolMismatchActive;
        const catalogFailed = !!catalog.catalogError || !!this.catalogRetry;
        const backendRetrying = !this.pageHidden && !this.tilePipelinePaused && browserRetrying;
        const catalogRetrying = !!this.catalogRetry && !this.catalogRetryTerminal && this.retryPolicy.enabled &&
            !this.pageHidden && !this.destroyed && !this.backendProtocolMismatchActive;
        const messages = [catalog.message, catalog.catalogError, this.connectionTerminalError,
        this.catalogRetry && (this.catalogRetryTerminal ? `${this.catalogRetry.message} Automatic retry stopped.` : describe(this.catalogRetry, "Datasource metadata")),
        this.connectionRetry && describe(this.connectionRetry, "Backend")].filter(Boolean);
        return {
            retrying: catalog.retrying || backendRetrying || catalogRetrying,
            failed: catalog.failed || catalogFailed || backendFailed,
            backendFailed, backendRetrying, catalogFailed,
            sourceCount: catalog.sourceCount, failedSourceCount: catalog.failedSourceCount,
            loading,
            message: [...new Set(messages)].join("\n")
        };
    }

    getPendingFrameQueueSize(): number {
        return this.tileStream?.getPendingFrameQueueSize() ?? 0;
    }

    getDownstreamBytesPerSecond(): number {
        return this.tileStream?.getDownstreamBytesPerSecond() ?? 0;
    }

    getTileStreamTransportCompressionStats(): MapTileStreamTransportCompressionStats {
        return this.tileStream?.getTransportCompressionStats() ?? {
            totalPullResponses: 0,
            totalPullGzipResponses: 0,
            totalUncompressedBytes: 0,
            knownCompressedBytes: 0,
            knownCompressedUncompressedBytes: 0,
            responsesWithKnownCompressedBytes: 0,
            compressionRatioPct: null,
            compressionSavingsPct: null,
            knownCompressedCoveragePct: 0
        };
    }

    getBackendRequestProgress(): BackendRequestProgress {
        let total = 0;
        let pending = 0;
        for (const ref of this.filterSubscriptionsById.values()) {
            total += ref.coveredPartitionCount;
            pending += ref.pendingPartitionCount;
        }
        return {done: total - pending, total, allDone: pending === 0, requestId: this.viewportWindow.applied?.id};
    }

    currentViewportRenderSeconds(): number {
        if (this.viewportLoadStartedAtMs === null) {
            return 0;
        }
        const end = this.viewportCompletedAtMs ?? performance.now();
        return Math.max(0, (end - this.viewportLoadStartedAtMs) / 1000);
    }

    /** Freezes the end-to-end viewport timer after all presentation work is terminal. */
    markCurrentViewportRendered(): void {
        if (this.viewportLoadStartedAtMs !== null &&
            this.viewportCompletedAtMs === null) {
            this.viewportCompletedAtMs = performance.now();
        }
    }

    featureSearchDiagnosticsSnapshot(): unknown {
        return {
            updatePending: this.updatePending,
            updateInProgress: this.updateInProgress,
            transport: this.tileStream?.getDebugState() ?? null,
            backendRequestProgress: this.getBackendRequestProgress(),
            appliedWindowOutputs: this.viewportWindow.applied?.snapshot.count ?? 0,
            offeredWindowOutputs: this.viewportWindow.offered?.snapshot.count ?? 0,
            tileExpiry: {
                scheduledTiles: this.tileExpiryScheduler.size,
                pendingFilterTiles: [...this.filterSubscriptionsById.values()]
                    .reduce((count, ref) => count + ref.pendingPartitionCount, 0)
            },
            activeFilters: [...this.filterSubscriptionsById.values()].map(ref => ({
                filterId: ref.filterId,
                generation: ref.generation,
                suspended: ref.suspended,
                released: ref.released
            }))
        };
    }

    private scheduleUpdate(): void {
        if (this.pageHidden) {
            return;
        }
        this.clearRefillTimer();
        this.updatePending = true;
        if (this.tilePipelinePaused) {
            this.updateRequestedWhilePaused = true;
            return;
        }
        if (this.updateTimer) {
            return;
        }
        const delay = Math.max(
            0,
            this.updateDebounceMs - (Date.now() - this.lastUpdateAt)
        );
        this.updateTimer = this.ngZone.runOutsideAngular(() =>
            setTimeout(() => {
                this.updateTimer = null;
                void this.runUpdate();
            }, delay)
        );
    }

    private clearRefillTimer(): void {
        if (this.refillTimer !== null) clearTimeout(this.refillTimer);
        this.refillTimer = null;
        this.refillStartedAt = undefined;
    }

    /**
     * Batch installations on a stationary viewport. A small qualifying batch waits
     * for a pause in delivery, up to 500 ms from when it first qualified. A half-empty
     * window, a drained window, and explicit viewport changes use the ordinary scheduler.
     */
    private scheduleRefill(): void {
        if (this.pageHidden || this.updatePending) return;
        const timing = this.viewportWindow.refillTiming();
        if (timing === "wait") {
            this.clearRefillTimer();
            return;
        }
        if (timing === "now") {
            this.scheduleUpdate();
            return;
        }
        if (this.tilePipelinePaused) {
            this.updateRequestedWhilePaused = true;
            return;
        }
        const now = Date.now();
        this.refillStartedAt ??= now;
        const dueAt = Math.min(now + this.refillQuietMs, this.refillStartedAt + this.refillMaxLatencyMs);
        if (this.refillTimer !== null) clearTimeout(this.refillTimer);
        this.refillTimer = this.ngZone.runOutsideAngular(() =>
            setTimeout(() => this.scheduleUpdate(), Math.max(0, dueAt - now))
        );
    }

    private async runUpdate(): Promise<void> {
        if (this.pageHidden) {
            return;
        }
        if (this.tilePipelinePaused) {
            this.updateRequestedWhilePaused = true;
            return;
        }
        if (this.backendProtocolMismatchActive || this.connectionTerminalError ||
            (this.connectionRetry && this.connectionRetry.at > Date.now())) return;
        if (this.updateInProgress) {
            this.updatePending = true;
            return;
        }
        const stream = this.tileStream;
        if (!stream) return;
        // A rejection leaves the previous request in force. Wait for the tagged
        // reply before computing another replacement against that same window.
        const cancelOffer = this.viewportWindow.canWithdrawOffer();
        if (this.viewportWindow.offered && !cancelOffer) {
            this.updatePending = true;
            return;
        }
        this.updatePending = false;
        const withdrawing = cancelOffer || this.admissionRetry !== undefined;
        if (!cancelOffer && withdrawing && (!this.viewportWindow.applied?.snapshot.count || this.viewportWindow.pendingInWindow() > 0)) return;

        this.updateInProgress = true;
        const force = this.forceNextUpdate;
        this.forceNextUpdate = false;
        try {
            const refs = [...this.filterSubscriptionsById.values()].filter(ref => !ref.released && !ref.suspended);
            if (cancelOffer && refs.some(ref => ref.pendingPartitionCount)) this.updatePending = true;
            const limit = stream.nextWindow;
            const snapshot = this.viewportWindow.select(refs,
                withdrawing ? 0 : Math.min(this.partitionLimit, limit.maxPartitions), limit.groupBytes);
            const offer = {id: limit.id, snapshot};
            this.viewportWindow.offered = offer;
            const requests = snapshot.groups.map(group =>
                group.ref.requestJson([...group.outputs.values()].map(output => output.partition)));
            let result;
            try {
                result = await stream.updateRequest(requests, force, this.omitOffsets);
            } catch (error) {
                if (this.viewportWindow.offered !== offer) return;
                if (error instanceof RangeError) {
                    this.rejectWindow({type: "mapget.tiles.status", requestId: offer.id, requests: [], allDone: true,
                        admission: {code: "window_exceeded"}, message: error.message});
                } else {
                    this.viewportWindow.offered = undefined;
                    stream.failInteractiveConnection("Could not send viewport replacement.", error);
                }
                return;
            }
            // The context, a close, or a protocol rejection can arrive before send resolves.
            if (this.viewportWindow.offered !== offer) return;
            if (result === "unchanged") {
                this.viewportWindow.offered = undefined;
                if (this.viewportWindow.applied) this.notifySynchronized(snapshot);
            } else if (result === "failed") {
                this.viewportWindow.offered = undefined;
                if (this.isTileStreamConnected()) stream.failInteractiveConnection("Could not send viewport replacement.");
                else this.scheduleConnectionRetry("Could not connect to the map backend.");
            }
        } finally {
            this.updateInProgress = false;
            this.lastUpdateAt = Date.now();
            if (this.updatePending && (!this.viewportWindow.offered || this.viewportWindow.canWithdrawOffer())) {
                this.scheduleUpdate();
            }
        }
    }

    private notifySynchronized(snapshot: ViewportWindowSnapshot): void {
        for (const [ref, revision] of snapshot.owners) {
            if (this.filterSubscriptionsById.get(ref.filterId) === ref && ref.demandRevision === revision) {
                ref.notifyRequestSynchronized();
            }
        }
    }

    private acknowledgeWindow(id: number | undefined): void {
        const accepted = this.viewportWindow.acknowledge(id);
        if (!accepted) return;
        if (accepted.snapshot.count) this.busyAttempts = 0;
        this.notifySynchronized(accepted.snapshot);
        if (this.updatePending || accepted.snapshot.refillAfterWithdrawal) this.scheduleUpdate();
        else this.scheduleRefill(); // The payload pull can install subsets before this acknowledgement.
    }

    /** Socket-local acknowledgements and retry deadlines expire with their server session. */
    private resetViewportWindow(): void {
        this.clearRefillTimer();
        this.viewportWindow.reset();
        clearTimeout(this.admissionRetry);
        this.admissionRetry = undefined;
        this.busyAttempts = 0;
        this.partitionLimit = Infinity;
        this.omitOffsets = false;
    }

    /** Retry only the most recent viewport. The payload pull continues during backoff. */
    private rejectWindow(status: MapTileStreamStatusPayload): void {
        const rejected = this.viewportWindow.reject(status.requestId);
        if (!rejected) return;
        this.forceNextUpdate = true;
        const code = status.admission?.code;
        const canReduceSize = code === "window_exceeded" || code === undefined;
        if (code === "busy") {
            const backoff = Math.min(5000, 250 * 2 ** Math.min(this.busyAttempts++, 5));
            const hint = status.admission?.retryAfterMs ?? 0;
            const delay = Math.min(30_000, Math.max(backoff, Number.isFinite(hint) ? hint : 0));
            clearTimeout(this.admissionRetry);
            this.admissionRetry = setTimeout(() => {
                this.admissionRetry = undefined;
                this.scheduleUpdate();
            }, delay);
        } else if (canReduceSize && rejected.count > 1) {
            this.partitionLimit = Math.min(this.partitionLimit, Math.floor(rejected.count / 2));
            this.omitOffsets = true;
        } else if (canReduceSize && rejected.count && !this.omitOffsets) {
            this.omitOffsets = true;
        } else {
            // Report only newly refused outputs. Overlaps in the last applied
            // window can still arrive on the parallel pull after this rejection.
            let disposed = false;
            for (const group of rejected.groups) {
                if (group.ref.generation !== group.generation) continue;
                const fresh = [...group.outputs.values()].filter(output => {
                    const key = partitionKey(output.partition);
                    return group.ref.pendingToken(key) === output.token &&
                        !this.viewportWindow.contains(group.ref, key, output.token);
                });
                if (!fresh.length) continue;
                this.viewportWindow.noteTerminalRejection(group.ref);
                group.ref.failPending(fresh, status.message || "The server rejected this partition.");
                disposed = true;
            }
            if (!disposed && !this.updatePending) return;
        }
        if (rejected.count) this.scheduleUpdate();
    }

    private acceptSubset(subsetBlob: Uint8Array): void {
        let metadata: {
            layer: {
                mapName: string;
                layerName: string;
                partition: unknown;
                tileId: number;
                legalInfo?: string;
                error?: string;
                warnings?: string[];
                stringPoolId?: string;
                conversionTimestampMs?: number;
                ttlMs?: number;
                scalarFields?: Record<string, unknown>;
            };
            filterId: string;
            generation: bigint | number;
            dependencies?: TileSubsetDelivery["dependencies"];
            issues?: TileSubsetDelivery["issues"];
            glbAttachmentName?: string;
        };
        try {
            metadata = uint8ArrayToWasmOrThrow(
                data => this.mapInfo.tileLayerParser
                    .readTileSubsetLayerMetadata(data),
                // Metadata is a protocol prefix. Never copy point geometry into the
                // permanent main-thread WASM heap just to route a delivery.
                subsetBlob.subarray(0, 256 * 1024)
            ) as unknown as typeof metadata;
        } catch (error) {
            throw new Error(
                "Failed to read TileSubsetLayer metadata (256 KiB browser metadata limit).",
                { cause: error }
            );
        }
        const filterId = String(metadata.filterId);
        const generation = Number(metadata.generation);
        const subscription = this.filterSubscriptionsById.get(filterId);
        if (!subscription) {
            return;
        }
        if (!Number.isSafeInteger(generation) || generation < 0) {
            throw new Error(
                `Filter '${filterId}' supplied an invalid generation.`
            );
        }
        if (subscription.generation !== generation) {
            return;
        }

        let installing: {partition: PartitionId; token: number} | undefined;
        try {
            const mapId = String(metadata.layer.mapName);
            const layerId = String(metadata.layer.layerName);
            const partition = parsePartition(metadata.layer.partition);
            if (!subscription.matchesLayer(mapId, layerId) || !subscription.covers(partition)) {
                return;
            }
            const key = partitionKey(partition);
            const token = subscription.pendingToken(key);
            if (token === undefined) {
                if (!subscription.hasInstalled(key)) return;
            } else {
                if (!this.viewportWindow.contains(subscription, key, token)) return;
                installing = {partition, token};
            }
            const scalarFields =
                metadata.layer.scalarFields &&
                    typeof metadata.layer.scalarFields === "object"
                    ? metadata.layer.scalarFields as Record<string, unknown>
                    : {};
            const rawEntryCount = Number(
                scalarFields["Filter/Entries/Total#count"] ?? 0
            );
            const rawGeometryVertexCount = Number(
                scalarFields["Filter/Geometry/Vertices#count"] ?? 0
            );
            const rawConversionTimestampMs = Number(
                metadata.layer.conversionTimestampMs
            );
            const rawTtlMs = Number(metadata.layer.ttlMs);
            const delivery: TileSubsetDelivery = {
                blob: subsetBlob,
                filterId,
                generation,
                mapId,
                layerId,
                partition,
                partitionKey: key,
                mapTileKey: coreLib.createMapTileKey(
                    "Features",
                    mapId,
                    layerId,
                    partitionKeySuffix(partition)
                ),
                stringPoolId: String(metadata.layer.stringPoolId ?? ""),
                conversionTimestampMs:
                    Number.isFinite(rawConversionTimestampMs)
                        ? rawConversionTimestampMs
                        : null,
                ttlMs: Number.isFinite(rawTtlMs) && rawTtlMs > 0
                    ? rawTtlMs
                    : null,
                dependencies: Array.isArray(metadata.dependencies)
                    ? metadata.dependencies
                    : [],
                error: metadata.layer.error || null,
                warnings: metadata.layer.warnings ?? [],
                issues: Array.isArray(metadata.issues)
                    ? metadata.issues
                    : [],
                info: scalarFields,
                numEntries: Number.isFinite(rawEntryCount)
                    ? Math.max(0, Math.floor(rawEntryCount))
                    : 0,
                geometryVertexCount:
                    Number.isFinite(rawGeometryVertexCount)
                        ? Math.max(
                            0,
                            Math.floor(rawGeometryVertexCount)
                        )
                        : 0,
                glbAttachmentName: String(
                    metadata.glbAttachmentName ?? ""
                ),
                receivedAt: performance.now()
            };
            const admission = subscription.accept(delivery);
            if (admission === "accepted" && metadata.layer.legalInfo) {
                this.mapInfo.setLegalInfo(
                    mapId,
                    String(metadata.layer.legalInfo)
                );
            }
        } catch (error) {
            const message =
                `Failed to install filter '${filterId}' generation ${generation}: ` +
                (error instanceof Error ? error.message : String(error));
            if (installing) subscription.failPending([installing], message);
            else subscription.reportError(message);
            throw new Error(message, { cause: error });
        }
    }

    private acceptFilterStatus(status: MapTileStreamFilterStatusPayload): void {
        if (!status || status.type !== "mapget.filter.status") {
            return;
        }
        const subscription = this.filterSubscriptionsById.get(status.filterId);
        if (!subscription ||
            subscription.generation !== Number(status.generation)) {
            return;
        }
        subscription.acceptStatus(status, (key, token) => this.viewportWindow.contains(subscription, key, token));
        this.filterStatusReceived.next(status);
    }

    private acceptRequestStatus(status: MapTileStreamStatusPayload): void {
        if (this.destroyed || this.pageHidden || !status || status.type !== "mapget.tiles.status") {
            return;
        }
        const offer = this.viewportWindow.offered;
        if (status.requestId !== undefined && status.requestId !== offer?.id &&
            status.requestId !== this.viewportWindow.applied?.id) return;
        this.clearConnectionFailure();
        if (status.admission || (offer && offer.id === status.requestId && offer.snapshot.count &&
            status.allDone && !status.requests.length && status.message)) {
            this.rejectWindow(status);
            return;
        }
        this.acknowledgeWindow(status.requestId);
        const applied = this.viewportWindow.applied;
        if (!applied || (status.requestId !== undefined && status.requestId !== applied.id)) return;
        for (const request of status.requests) {
            if (request.status === MapTileRequestStatus.Open || request.status === MapTileRequestStatus.Success) continue;
            const group = applied.snapshot.groups[request.index];
            if (!group || group.ref.generation !== group.generation ||
                !group.ref.matchesLayer(request.mapId, request.layerId)) continue;
            // A group-level failure can cover a mixture of queued payloads and genuine failures.
            // Retain every outstanding output and ask for an individual status next time.
            if (group.outputs.size > 1) {
                this.viewportWindow.isolate(group);
                this.scheduleUpdate();
            } else {
                const message = `${request.mapId}/${request.layerId}: ${request.noDataSourceReason || request.statusText}`;
                group.ref.failPending([...group.outputs.values()], message);
            }
        }
        // Even a successful allDone may precede the HTTP pull. Only installation
        // (or terminal disposal above) transfers a slot to the next partition.
    }

    private async fetchTileAttachment(
        request: {
            mapId: string;
            layerId: string;
            partition: PartitionId;
            name: string;
            sourceId?: string;
            incarnation?: number;
            context?: SpatialRequestContext;
        },
        signal: AbortSignal
    ): Promise<TileAttachmentValue | null> {
        if (this.virtualSources?.owns(request.mapId)) return null;
        const context = request.context ?? this.mapInfo.spatialRequestContextForViewId();
        if (request.partition.kind === "tile" && !this.mapInfo.permitsSpatialTile(request.mapId, request.layerId, request.partition.id, context.policy))
            throw new OutsideSpatialExtentError();
        const query = new URLSearchParams({
            mapId: request.mapId,
            layerId: request.layerId,
            partition: JSON.stringify(partitionJson(request.partition)),
            name: request.name
        });
        if (request.sourceId) {
            query.set("sourceId", request.sourceId);
        }
        const response = await fetch(`/attachment?${query}`, {
            method: "GET",
            signal,
            // A new subset incarnation may legitimately reuse the same name
            // for changed bytes. Revalidate instead of serving the browser's
            // prior URL cache entry blindly.
            cache: "no-cache"
        });
        if (!response.ok) {
            throw new Error(
                `Attachment '${request.name}' failed with ` +
                `${response.status} ${response.statusText}.`
            );
        }
        return {
            bytes: new Uint8Array(await response.arrayBuffer()),
            etag: response.headers.get("ETag"),
            mimeType: response.headers.get("Content-Type") ||
                "application/octet-stream"
        };
    }

    private handleSourceCatalogChanged(
        change: MapTileStreamSourceCatalogChangePayload
    ): void {
        const currentRevision = this.mapInfo.sourceCatalogRevision;
        if (currentRevision !== null && change.revision < currentRevision) {
            return;
        }
        if (!this.sourceCatalogChangeRequiresReload(change) && change.source) {
            const needsRefresh =
                this.mapInfo.sourceCatalogChangeNeedsRefresh(change.source);
            if (this.mapInfo.applySourceCatalogChange(
                change.source,
                change.revision
            ) && !needsRefresh) {
                this.scheduleUpdate();
                return;
            }
        }
        this.requestSourceCatalogRefresh(change.revision);
    }

    /** Refreshes `/sources` when request-context frames prove our catalog snapshot is stale. */
    private handleSourcesRevisionChanged(
        revision: number,
        reconnected: boolean
    ): void {
        const currentRevision = this.mapInfo.sourceCatalogRevision;
        if (!reconnected &&
            currentRevision !== null &&
            currentRevision >= revision) {
            return;
        }
        // Catalog revisions are process-local. The first context frame after a
        // reconnect must discard targets from the previous backend incarnation.
        this.requestSourceCatalogRefresh(revision, reconnected);
    }

    private sourceCatalogChangeRequiresReload(
        change: MapTileStreamSourceCatalogChangePayload
    ): boolean {
        const reason = change.reason?.toLowerCase();
        return !change.source ||
            reason === "reload" ||
            reason === "add" ||
            reason === "added" ||
            reason === "remove" ||
            reason === "removed" ||
            reason === "config-error";
    }

    /** Coalesces refresh demand without allowing revision notifications to defeat backoff. */
    private requestSourceCatalogRefresh(
        targetRevision: number | null = null,
        resetRevisionEpoch = false
    ): void {
        if (this.destroyed || this.backendProtocolMismatchActive) return;
        if (resetRevisionEpoch) {
            ++this.catalogEpoch;
            this.catalogRefreshController?.abort();
            this.sourceCatalogRefreshTargetRevision = null;
            this.clearCatalogRetry();
        }
        if (targetRevision !== null && Number.isFinite(targetRevision)) {
            this.sourceCatalogRefreshTargetRevision = Math.max(
                this.sourceCatalogRefreshTargetRevision ?? 0, Math.max(0, Math.floor(targetRevision)));
            // A new revision may repair a terminal catalog failure. Repeated frames cannot.
            if (this.catalogRetryTerminal && targetRevision > (this.catalogFailureRevision ?? -1))
                this.clearCatalogRetry();
        }
        if (this.pageHidden) return;
        if (this.sourceCatalogReloadPromise) {
            this.sourceCatalogReloadAfterCurrent ||= resetRevisionEpoch;
            return;
        }
        if (this.catalogRetry && (this.catalogRetryTerminal || !this.retryPolicy.enabled || this.catalogRetry.at > Date.now()))
            return;
        const epoch = this.catalogEpoch;
        const requestedRevision = this.sourceCatalogRefreshTargetRevision;
        const controller = new AbortController();
        this.catalogRefreshController = controller;
        this.sourceCatalogReloadPromise = this.reloadSourceCatalogUntilCaughtUp(epoch, controller.signal)
            .catch(error => {
                if (!controller.signal.aborted && !this.destroyed && epoch === this.catalogEpoch) {
                    console.error("Failed to refresh datasource catalog.", error);
                    this.scheduleCatalogRetry("Failed to refresh datasource metadata.", false, requestedRevision);
                }
            })
            .finally(() => {
                this.sourceCatalogReloadPromise = null;
                if (this.catalogRefreshController === controller) this.catalogRefreshController = undefined;
                if (this.destroyed || this.pageHidden || this.backendProtocolMismatchActive) return;
                this.scheduleUpdate();
                if (this.sourceCatalogReloadAfterCurrent) {
                    this.sourceCatalogReloadAfterCurrent = false;
                    this.requestSourceCatalogRefresh();
                } else if (!this.catalogRetry && this.sourceCatalogRefreshTargetRevision !== null) {
                    this.requestSourceCatalogRefresh();
                }
            });
    }

    /** At most two catch-up passes; each read may retry one superseded snapshot. */
    private async reloadSourceCatalogUntilCaughtUp(epoch: number, signal: AbortSignal): Promise<void> {
        for (let attempt = 0; attempt < 2; ++attempt) {
            const requestedRevision = this.sourceCatalogRefreshTargetRevision;
            const result = await this.mapInfo.refreshSourceCatalog(signal);
            if (signal.aborted || this.destroyed || epoch !== this.catalogEpoch) return;
            if (result.status === "cancelled") return;
            if (result.status === "failed") {
                this.scheduleCatalogRetry(result.message, result.retryable, requestedRevision);
                return;
            }
            if (result.status === "stale") {
                this.scheduleCatalogRetry("Datasource metadata changed during refresh.", true, requestedRevision);
                return;
            }
            const target = Math.max(this.sourceCatalogRefreshTargetRevision ?? -1,
                this.tileStream?.getSourcesRevision() ?? -1);
            if (target < 0 || (this.mapInfo.sourceCatalogRevision ?? -1) >= target) {
                this.sourceCatalogRefreshTargetRevision = null;
                this.clearCatalogRetry();
                return;
            }
            this.sourceCatalogRefreshTargetRevision = target;
        }
        this.scheduleCatalogRetry("Datasource metadata has not reached the requested revision.", true);
    }

    /** One HTTP retry owner preserves attempts across healthy socket frames and source events. */
    private scheduleCatalogRetry(message: string, retryable: boolean,
                                 requestedRevision: number | null = this.sourceCatalogRefreshTargetRevision): void {
        // An older terminal response must not consume a repair notification
        // that arrived while it was in flight. Repeated demand still stops.
        if (!retryable && (this.sourceCatalogRefreshTargetRevision ?? -1) > (requestedRevision ?? -1)) {
            this.clearCatalogRetry();
            return;
        }
        this.catalogRetry = recordConnectionFailure(this.catalogRetry, message);
        this.catalogRetryTerminal = !retryable;
        this.catalogFailureRevision = requestedRevision;
        this.catalogRetry.at = retryable ? connectionRetryDeadline(this.retryPolicy, this.catalogRetry) : Infinity;
        if (!this.pageHidden && !this.destroyed)
            this.connectionRetryScheduler.schedule(this.catalogRetryOwner, "catalog", 0, this.catalogRetry.at);
    }

    private clearCatalogRetry(): void {
        this.catalogRetry = undefined;
        this.catalogRetryTerminal = false;
        this.catalogFailureRevision = null;
        this.connectionRetryScheduler.cancelOwner(this.catalogRetryOwner);
    }

    private showInfo(message: string): void {
        this.ngZone.run(() => this.messageService.showInfo(message));
    }

    /** Keeps stream failures separate from metadata failures and updates their current explanation. */
    private showBackendConnectionError(message: string): void {
        this.ngZone.run(() => {
            this.connectionNotice?.update({detail: message});
            this.connectionNotice = this.messageService.showError(message, {
                scope: 'backend-stream', dedupeKey: 'connection', summary: 'Backend Error', life: 'sticky'
            });
        });
    }

    /** Presents protocol failure without allowing ordinary connection recovery to clear another owner. */
    private showBackendProtocolError(message: string): void {
        this.ngZone.run(() => {
            this.protocolNotice?.update({detail: message});
            this.protocolNotice = this.messageService.showError(message, {
                scope: 'backend-protocol', dedupeKey: 'protocol', summary: 'Backend Protocol Mismatch', life: 'sticky'
            });
        });
    }

    /** Capture a logical view's policy once for a multi-step spatial action. */
    captureSpatialRequestContext(viewId?: string): SpatialRequestContext {
        return this.mapInfo.spatialRequestContextForViewId(viewId);
    }

    /** Resolves only explicitly requested identities; never guesses between ambiguous backend matches. */
    async resolveFeatureIdentities(features: Array<z.infer<typeof featureIdentitySchema>>, signal?: AbortSignal,
        context = this.mapInfo.spatialRequestContextForViewId()): Promise<TileFeatureId[]> {
        const result: TileFeatureId[] = [];
        for (const feature of features) {
            signal?.throwIfAborted();
            let featureId = feature.featureId;
            const numericEntry = feature.attributeIndex !== undefined || feature.relationIndex !== undefined || feature.validityIndex !== undefined;
            const point = "shapePoint" in feature ? feature.shapePoint : undefined;
            if (point) {
                if (numericEntry || parseFeatureInspectionTarget(featureId).scope !== "feature")
                    rejectAction("Supply shapePoint with the base feature ID and its partition.", "invalid_arguments");
                featureId = formatFeatureInspectionTarget({scope: "shapepoint", baseFeatureId: featureId, ...point});
            } else if (numericEntry) {
                if (feature.attributeIndex !== undefined && feature.relationIndex !== undefined) rejectAction("attributeIndex and relationIndex are mutually exclusive", "invalid_arguments");
                if (feature.attributeIndex === undefined && feature.relationIndex === undefined) rejectAction("validityIndex requires attributeIndex or relationIndex", "invalid_arguments");
                const target = parseFeatureInspectionTarget(featureId);
                if (target.scope !== "feature") rejectAction("Use either a suffixed featureId or numeric inspection selectors, not both", "invalid_arguments");
                featureId = formatFeatureInspectionTarget(feature.attributeIndex !== undefined
                    ? { scope: "attribute", baseFeatureId: target.baseFeatureId, attributeIndex: feature.attributeIndex, validityIndex: feature.validityIndex }
                    : { scope: "relation", baseFeatureId: target.baseFeatureId, relationIndex: feature.relationIndex!, validityIndex: feature.validityIndex });
            }
            if ("mapTileKey" in feature) {
                if (!this.parseMapPartitionKeySafe(feature.mapTileKey) || !feature.mapTileKey.startsWith("Features:")) rejectAction("Invalid feature partition key", "invalid_arguments");
                if (!this.permitsFeatureKey(feature.mapTileKey, context)) throw new OutsideSpatialExtentError();
                result.push({ mapTileKey: feature.mapTileKey, featureId });
            } else {
                if (parseFeatureInspectionTarget(featureId).scope === "shapepoint")
                    rejectAction("A saved vertex requires its original mapTileKey.", "invalid_arguments");
                const matches = await this.locateFeature(feature.mapId, featureId, feature.layerId, signal, context);
                signal?.throwIfAborted();
                if (matches.length !== 1) rejectAction(matches.length ? "Feature identity is ambiguous; supply its partition" :
                    "Feature was not found. For a relation target, use viewer_list_layers to find a layer whose " +
                    "featureTypes includes the target type. " +
                    "Do not bypass this failure by copying the source feature's mapTileKey into a new inspection.");
                const target = parseFeatureInspectionTarget(featureId);
                result.push({ ...matches[0], featureId: formatFeatureInspectionTarget({ ...target, baseFeatureId: matches[0].featureId }) });
            }
        }
        return result.filter((feature, index) => result.findIndex(other => other.mapTileKey === feature.mapTileKey && other.featureId === feature.featureId) === index);
    }

}
