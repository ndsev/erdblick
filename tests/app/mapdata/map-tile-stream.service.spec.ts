import {spatialPolicyHarness} from "../../support/spatial-policy";
import "@angular/compiler";
import { BehaviorSubject, Subject } from "rxjs";
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi
} from "vitest";
import { MapTileStreamService } from "../../../app/mapdata/map-tile-stream.service";
import type {SourceCatalogRefreshResult} from "../../../app/mapdata/source-catalog.model";
import { TileDeliveryError } from "../../../app/mapdata/tile-diagnostics.model";
import { MapgetLayer } from "../../../app/mapdata/mapget-layer.model";
import { objectPartition, tilePartition } from "../../../app/mapdata/partition.model";
import {
    MapTileStreamClientInteractive,
    MapTileStreamClientTiles
} from "../../../app/mapdata/map-tile-stream.client";
import {
    MapTileRequestStatus,
    type MapTileStreamStatusPayload
} from "../../../app/mapdata/map-tile-stream.protocol";
import { coreLib } from "../../../app/integrations/wasm.adapter";
import { DEFAULT_CONNECTION_RETRY_POLICY } from "../../../app/mapdata/connection-retry-policy.model";

/** Supplies real observable preference values to each transport harness. */
function retryStateHarness() {
    const policy = { ...DEFAULT_CONNECTION_RETRY_POLICY };
    return {
        connectionRetryPolicy: policy,
        connectionRetryPolicyChanges: new BehaviorSubject(policy),
        connectionRetryEnabledState: new BehaviorSubject(policy.enabled),
        connectionRetryInitialDelayMsState: new BehaviorSubject(policy.initialDelayMs),
        connectionRetryBackoffMultiplierState: new BehaviorSubject(policy.backoffMultiplier),
        connectionRetryMaxDelayMsState: new BehaviorSubject(policy.maxDelayMs)
    };
}

function serviceHarness(mapInfo: object = {}): MapTileStreamService {
    return new MapTileStreamService(
        { ...retryStateHarness(), tilePullCompressionEnabledState: new Subject<boolean>() } as any,
        {
            ...spatialPolicyHarness(),
            sourceCatalogLoaded: new Subject<number | null>(),
            dataSourceInfoChanged: new Subject<readonly string[]>(),
            waitForMapLayersReady: vi.fn().mockResolvedValue(undefined),
            ...mapInfo
        } as any,
        {} as any,
        {
            run: (callback: () => unknown) => callback(),
            runOutsideAngular: (callback: () => unknown) => callback()
        } as any, { ...retryStateHarness(), tilePullCompressionEnabledState: new Subject<boolean>() } as any as never
    );
}

describe("MapTileStreamService request failures", () => {
    it("shares attachment bytes only within a provider, partition and incarnation", async () => {
        const service = serviceHarness();
        const fetch = vi.spyOn(service as any, "fetchTileAttachment").mockResolvedValue({
            bytes: new Uint8Array([1]), etag: null, mimeType: "model/gltf-binary"
        });
        const request = {mapId: "Map", layerId: "Display3D", partition: tilePartition(1), name: "tile.glb", incarnation: 2};
        const refs = ["first", "first", "second"].map(sourceId => service.retainTileAttachment({...request, sourceId}));
        try {
            await Promise.all(refs.map(ref => ref.ready));
            expect(refs[0].key).toBe(refs[1].key);
            expect(refs[0].key).not.toBe(refs[2].key);
            expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
            refs.forEach(ref => ref.release());
            service.ngOnDestroy();
        }
    });

    it("accepts a structured vertex selector only in its observed feature partition", async () => {
        const service = serviceHarness();
        const locate = vi.spyOn(service, "locateFeature");
        const shapePoint = {geometryOrdinal: 1, pointIndex: 0, sourceId: "provider"};
        const mapTileKey = coreLib.createMapTileKey("Features", "Map", "Lane", "545555028");
        const featureId = "Lane.2:shapepoint#1.0@provider";
        try {
            expect(await service.resolveFeatureIdentities([{featureId: "Lane.2", mapTileKey, shapePoint}]))
                .toEqual([{mapTileKey, featureId}]);
            await expect(service.resolveFeatureIdentities([{featureId, mapId: "Map"}])).rejects.toThrow("original mapTileKey");
            await expect(service.resolveFeatureIdentities([{featureId: "Lane.2", mapTileKey, shapePoint, attributeIndex: 0}]))
                .rejects.toThrow("base feature ID");
            expect(locate).not.toHaveBeenCalled();
        } finally {
            service.ngOnDestroy();
        }
    });

    it("requests the picked source and original host only, and keeps a missing vertex out of locate", async () => {
        const service = serviceHarness();
        const send = vi.spyOn(MapTileStreamClientTiles.prototype, "request").mockResolvedValue(undefined);
        const locate = vi.spyOn(service as any, "locateCanonicalFeatures");
        try {
            const mapTileKey = coreLib.createMapTileKey("Features", "Map", "Lane", "545555028");
            const rows = await service.loadFeatures([{mapTileKey, featureId: "Lane.2:shapepoint#1.0@provider"}]);
            expect(rows).toEqual([]);
            expect(send.mock.calls[0][0]).toMatchObject([{sourceId: "provider", mapId: "Map", layerId: "Lane",
                featureIds: [{ids: ["Lane.2"]}]}]);
            expect(locate).not.toHaveBeenCalled();
        } finally {
            send.mockRestore();
            service.ngOnDestroy();
        }
    });

    it("uses the current host in the selected source even when another source delivers first", async () => {
        const mapTileKey = coreLib.createMapTileKey("Features", "Map", "Lane", "545555028");
        const sources = ["other", "", "provider"];
        let received = 0;
        const geometryName = vi.fn((ordinal: number) => ordinal === 1 ? "ADAS" : "");
        const service = serviceHarness({tileLayerParser: {
            readTileLayerMetadata: () => ({
                id: mapTileKey, partition: tilePartition(545555028), numFeatures: 1, sourceId: sources[received++]
            }),
            readTileFeatureLayer: () => ({
                find: (id: string) => ({isNull: () => id !== "Lane.2", shapePointGeometryName: geometryName, delete: vi.fn()}),
                delete: vi.fn()
            }),
        }});
        const send = vi.spyOn(MapTileStreamClientTiles.prototype, "request")
            .mockImplementation(async function (this: MapTileStreamClientTiles) {
                sources.forEach(() => this.onFeatures?.(Uint8Array.of(0)));
            });
        try {
            const featureIds = ["Lane.2", "Lane.2:shapepoint#1.0@provider", "Lane.2:shapepoint#1.0@",
                "Lane.9:shapepoint#1.0@provider", "Lane.2:shapepoint#1.0@missing"];
            const features = await service.loadFeatures(featureIds.map(featureId => ({mapTileKey, featureId})));
            expect(features.map(feature => feature.featureId)).toEqual(featureIds.slice(0, 3));
            expect(features.map(feature => feature.featureTile.sourceId)).toEqual(["other", "provider", ""]);
            expect(features.map(feature => feature.pointGeometryName)).toEqual([undefined, "ADAS", "ADAS"]);
            expect(geometryName.mock.calls).toEqual([[1], [1]]);
        } finally {
            send.mockRestore();
            service.ngOnDestroy();
        }
    });

    it("cancels an inspection synchronously only when its datasource retires", async () => {
        const changes = new Subject<readonly string[]>();
        const service = serviceHarness({dataSourceInfoChanged: changes});
        vi.spyOn(service as any, "scheduleUpdate").mockImplementation(() => {});
        const request = vi.spyOn(MapTileStreamClientTiles.prototype, "request")
            .mockImplementation(() => new Promise(() => {}));
        const destroy = vi.spyOn(MapTileStreamClientTiles.prototype, "destroy");
        try {
            const mapTileKey = coreLib.createMapTileKey("Features", "Map", "Layer",
                String(coreLib.getTileIdFromPosition(10, 48, 13)));
            const loading = service.loadFeatures([{mapTileKey, featureId: "Road.1"}]);
            const cancelled = expect(loading).rejects.toMatchObject({name: "AbortError"});
            await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
            changes.next(["Sibling"]);
            expect(destroy).not.toHaveBeenCalled();
            changes.next(["Map"]);
            expect(destroy).toHaveBeenCalledOnce();
            await cancelled;
        } finally {request.mockRestore(); destroy.mockRestore();}
    });

    it("aborts a one-shot inspection and destroys its transport without starting locate fallback", async () => {
        const service = serviceHarness();
        const request = vi.spyOn(MapTileStreamClientTiles.prototype, "request").mockImplementation(() => new Promise(() => { }));
        const destroy = vi.spyOn(MapTileStreamClientTiles.prototype, "destroy");
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const controller = new AbortController();
        try {
            const mapTileKey = coreLib.createMapTileKey("Features", "Map", "Layer",
                String(coreLib.getTileIdFromPosition(10, 48, 13)));
            const loading = service.loadFeatures([{mapTileKey, featureId: "Road.1"}], controller.signal);
            await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
            controller.abort(new Error("cancelled by caller"));
            await expect(loading).rejects.toThrow("cancelled by caller");
            expect(destroy).toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            request.mockRestore(); destroy.mockRestore(); fetchSpy.mockRestore();
        }
    });

    it("does not request restored inspection tiles until their schemas are ready", async () => {
        let ready!: () => void;
        const waitForMapLayersReady = vi.fn(() => new Promise<void>(resolve => {ready = resolve;}));
        const service = serviceHarness({waitForMapLayersReady});
        const request = vi.spyOn(MapTileStreamClientTiles.prototype, "request")
            .mockImplementation(() => new Promise(() => {}));
        const controller = new AbortController();
        try {
            const mapTileKey = coreLib.createMapTileKey("Features", "Map", "Layer",
                String(coreLib.getTileIdFromPosition(10, 48, 13)));
            const loading = service.loadFeatures([
                {mapTileKey, featureId: "Road.1"}
            ], controller.signal);
            expect(waitForMapLayersReady).toHaveBeenCalledWith([
                expect.objectContaining({mapId: "Map", layerId: "Layer"})
            ], controller.signal);
            expect(request).not.toHaveBeenCalled();
            ready();
            await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
            controller.abort();
            await expect(loading).rejects.toMatchObject({name: "AbortError"});
        } finally {
            request.mockRestore();
        }
    });

    it("locates canonical identities without narrowing object partitions or swallowing cancellation", async () => {
        const service = serviceHarness();
        const tileKey = coreLib.createMapTileKey("Features", "Map", "Other", String(coreLib.getTileIdFromPosition(10, 48, 13)));
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
            responses: [[
                { partitionKey: "Features:Map:Layer:object/18446744073709551615", canonicalFeatureId: "Road.9" },
                { partitionKey: tileKey, canonicalFeatureId: "Road.9" }
            ]]
        })));
        try {
            const controller = new AbortController();
            const matches = await service.locateFeature("Map", "Road.1:attribute#2", "Layer", controller.signal);
            expect(matches).toHaveLength(2);
            expect(matches[0]).toEqual({ mapTileKey: "Features:Map:Layer:object/18446744073709551615", featureId: "Road.9" });
            expect(JSON.parse(fetchSpy.mock.calls[0][1]!.body as string)).toEqual({ requests: [{ mapId: "Map", layerId: "Layer", featureId: "Road.1", spatialExtentPolicy: {defaultLimit: true, maps: {}} }] });
            controller.abort(new Error("cancelled"));
            await expect(service.locateFeature("Map", "Road.1", undefined, controller.signal)).rejects.toThrow("cancelled");
            expect(fetchSpy).toHaveBeenCalledOnce();
        } finally { fetchSpy.mockRestore(); }
    });

    it("keeps the original inspection target when an invalid partition is omitted from a locate batch", async () => {
        const service = serviceHarness();
        const key = "Features:Map:Road:object/42";
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
            responses: [[{partitionKey: key, canonicalFeatureId: "Road.9"}]]
        })));
        try {
            const result = await service["locateCanonicalFeatures"]([
                {mapTileKey: "", featureId: "Lane.1"},
                {mapTileKey: key, featureId: "Road.2:attribute#2:validity#0"}
            ], undefined, spatialPolicyHarness().spatialRequestContext());
            expect(result).toEqual([null, {mapTileKey: key, featureId: "Road.9:attribute#2:validity#0"}]);
            expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)).requests).toHaveLength(1);
        } finally {
            fetchSpy.mockRestore();
            service.ngOnDestroy();
        }
    });

    it("locates named foreign picks losslessly and caches only the matching target generation", async () => {
        let generation = "first";
        const service = serviceHarness({schemaScopeSignature: () => generation});
        const partitionKey = "Features:Target:Road:object/18446744073709551615";
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
            responses: [[{partitionKey, canonicalFeatureId: "Road.9223372036854775807"}]]
        })));
        const reference = {mapId: "Target", typeId: "Road", id: {id: 9223372036854775807n, text: "42"}};
        const pick = {mapTileKey: "Features:Source:Layer:object/1", featureReference: reference, attributeIndex: 2, validityIndex: 0};
        try {
            const result = await service.resolveFeaturePicks([pick]);
            expect(result).toEqual([{mapTileKey: partitionKey, featureId: "Road.9223372036854775807:attribute#2:validity#0"}]);
            expect(fetchSpy.mock.calls[0][1]?.body).toContain('"id":9223372036854775807');
            expect(fetchSpy.mock.calls[0][1]?.body).toContain('"text":"42"');
            expect(service.cachedFeaturePicks([pick])).toEqual(result);
            await service.resolveFeaturePicks([pick]);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            generation = "replacement";
            expect(service.cachedFeaturePicks([pick])).toEqual([]);
            await service.resolveFeaturePicks([pick]);
            expect(fetchSpy).toHaveBeenCalledTimes(2);
        } finally {fetchSpy.mockRestore(); service.ngOnDestroy();}
    });

    it.each(["Source", "Target"])("rejects a locate overtaken by replacement of %s", async replacedMap => {
        const generations: Record<string, string> = {Source: "original", Target: "original"};
        const service = serviceHarness({schemaScopeSignature: (maps: string[]) => maps.map(map => generations[map]).join(",")});
        let finish!: (response: Response) => void;
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        try {
            const pending = service.resolveFeaturePicks([{
                mapTileKey: "Features:Source:Layer:object/1",
                featureReference: {mapId: "Target", typeId: "Road", id: {id: 7}}
            }]);
            generations[replacedMap] = "replaced";
            finish(new Response(JSON.stringify({responses: [[{
                partitionKey: "Features:Target:Road:object/1", canonicalFeatureId: "Road.7"
            }]]})));
            await expect(pending).rejects.toThrow("datasource changed");
        } finally { fetchSpy.mockRestore(); service.ngOnDestroy(); }
    });

    it("keeps an unavailable foreign target unresolved instead of persisting display text as an ID", async () => {
        const service = serviceHarness({schemaScopeSignature: () => "ready"});
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response('{"responses":[[]]}'));
        const pick = {mapTileKey: "Source/Layer/1", featureReference: {mapId: "Missing", typeId: "Road", id: {id: 42}}};
        try {
            await expect(service.resolveFeaturePicks([pick])).rejects.toThrow("unavailable in Missing");
            expect(service.cachedFeaturePicks([pick])).toEqual([]);
            await expect(service.resolveFeaturePicks([pick])).rejects.toThrow("unavailable in Missing");
            expect(fetchSpy).toHaveBeenCalledTimes(2);
        } finally {fetchSpy.mockRestore(); service.ngOnDestroy();}
    });

    it("logs bulk viewport failures without flooding error toasts", () => {
        const service = serviceHarness();
        const messages = { showError: vi.fn() };
        const internal = service as any;
        internal.messageService = messages;
        const log = vi.spyOn(console, "error").mockImplementation(() => { });
        try {
            for (let requestId = 1; requestId <= 30; ++requestId) {
                const status: MapTileStreamStatusPayload = {
                    type: "mapget.tiles.status",
                    requestId,
                    allDone: true,
                    requests: [{
                        index: 0,
                        mapId: "Map",
                        layerId: "Lanes",
                        status: MapTileRequestStatus.Aborted,
                        statusText: "SmartLayerService: HTTP 429 Too Many Requests"
                    }]
                };
                internal.acceptRequestStatus(status);
            }

            expect(messages.showError).not.toHaveBeenCalled();
            expect(log).toHaveBeenCalledTimes(30);
            expect(log).toHaveBeenLastCalledWith(
                "Filter request failed: Map/Lanes: SmartLayerService: HTTP 429 Too Many Requests"
            );
            expect(service.getBackendRequestProgress()).toEqual({
                done: 1, total: 1, allDone: true, requestId: 30
            });
        } finally {
            log.mockRestore();
        }
    });
});

describe("MapTileStreamService page lifecycle", () => {
    let service: MapTileStreamService;
    let client: MapTileStreamClientInteractive;
    const connectionError = vi.fn();

    beforeEach(async () => {
        vi.useFakeTimers();
        connectionError.mockClear();
        service = new MapTileStreamService(
            {
                ...retryStateHarness(),
                tilePullCompressionEnabled: false,
                tilePullCompressionEnabledState: new Subject<boolean>()
            } as any,
            {
                sourceCatalogLoaded: new Subject<number | null>(),
                dataSourceInfoChanged: new Subject<readonly string[]>(),
                refreshSourceCatalog: vi.fn().mockResolvedValue({status: "applied"})
            } as any,
            { showError: connectionError } as any,
            {
                run: (callback: () => unknown) => callback(),
                runOutsideAngular: (callback: () => unknown) => callback()
            } as any, {
                ...retryStateHarness(),
                tilePullCompressionEnabled: false,
                tilePullCompressionEnabledState: new Subject<boolean>()
            } as any as never
        );
        await service.initialize();
        client = service['tileStream']!;
        vi.spyOn(client, 'updateRequest').mockResolvedValue('sent');
        vi.spyOn(client, 'close');
        vi.spyOn(client, 'setFrameProcessingPaused');
        await vi.advanceTimersByTimeAsync(100);
        vi.mocked(client.updateRequest).mockClear();
    });

    afterEach(() => {
        service.ngOnDestroy();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("aborts catalog recovery on a protocol mismatch", async () => {
        const internal = service as any;
        let requestedSignal: AbortSignal | undefined;
        internal.mapInfo.refreshSourceCatalog = vi.fn((signal: AbortSignal) => new Promise<SourceCatalogRefreshResult>(resolve => {
            requestedSignal = signal;
            signal.addEventListener('abort', () => resolve({status: "cancelled"}), {once: true});
        }));
        internal.requestSourceCatalogRefresh(7);
        client.onProtocolMismatch?.({actual: {major: 0, minor: 0, patch: 0}, expected: {major: 1, minor: 0}});
        await vi.advanceTimersByTimeAsync(60000);
        expect(requestedSignal?.aborted).toBe(true);
        expect(internal.catalogRetry).toBeUndefined();
        expect(internal.mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(1);
        expect(internal.connectionRetryScheduler.size).toBe(0);
    });

    it("stops scheduled work and ignores late socket callbacks after pagehide", async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => { });
        service['scheduleUpdate']();
        service['scheduleAcknowledgementUpdate']();

        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));

        expect(client.close).toHaveBeenCalledWith(1000, 'page hidden');
        expect(client.setFrameProcessingPaused).toHaveBeenLastCalledWith(true);
        expect(vi.getTimerCount()).toBe(0);
        client.onClose?.(new CloseEvent('close', { code: 1006 }));
        client.onError?.(new Event('error'));
        service['scheduleUpdate']();
        service['scheduleAcknowledgementUpdate']();
        await service['runUpdate']();
        await vi.advanceTimersByTimeAsync(100);

        expect(client.updateRequest).not.toHaveBeenCalled();
        expect(connectionError).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
    });

    it("cancels before WebKit unload rejection and resumes a page that stays active", async () => {
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

        expect(client.close).toHaveBeenCalledWith(1000, 'page hidden');
        expect(service['pageHidden']).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(client.updateRequest).not.toHaveBeenCalled();
        expect(service['pageHidden']).toBe(true);
        vi.advanceTimersToNextFrame();
        await vi.advanceTimersByTimeAsync(100);

        expect(service['pageHidden']).toBe(false);
        expect(client.updateRequest).toHaveBeenCalledExactlyOnceWith([], true);
        expect(client.setFrameProcessingPaused).toHaveBeenLastCalledWith(false);
    });

    it("cancels unload recovery on pagehide and restores a fresh pending snapshot once", async () => {
        window.dispatchEvent(new Event('beforeunload'));
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        await vi.advanceTimersByTimeAsync(100);
        expect(client.updateRequest).not.toHaveBeenCalled();

        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await vi.advanceTimersByTimeAsync(100);
        expect(client.updateRequest).toHaveBeenCalledExactlyOnceWith([], true);

        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await vi.advanceTimersByTimeAsync(100);
        expect(client.updateRequest).toHaveBeenCalledOnce();
    });

    it("preserves the user's diagnostic pause across page restoration", async () => {
        service.tilePipelinePaused$.next(true);
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await vi.advanceTimersByTimeAsync(100);

        expect(service.tilePipelinePaused).toBe(true);
        expect(client.setFrameProcessingPaused).toHaveBeenLastCalledWith(true);
        expect(client.updateRequest).not.toHaveBeenCalled();
    });

    it("does not reconnect a protocol-incompatible transport on restoration", async () => {
        service['backendProtocolMismatchActive'] = true;
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pageshow'));
        await vi.advanceTimersByTimeAsync(100);

        expect(client.updateRequest).not.toHaveBeenCalled();
        expect(service['backendProtocolMismatchActive']).toBe(true);
    });

    it("removes listeners and unload recovery when the service is destroyed", async () => {
        window.dispatchEvent(new Event('beforeunload'));
        service.ngOnDestroy();
        vi.mocked(client.close).mockClear();

        window.dispatchEvent(new Event('beforeunload'));
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pageshow'));
        await vi.advanceTimersByTimeAsync(100);

        expect(service['tileStream']).toBeNull();
        expect(client.close).not.toHaveBeenCalled();
        expect(client.updateRequest).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("still reports unexpected disconnects while the page is active", async () => {
        client.onClose?.(new CloseEvent('close', { code: 1006, reason: 'connection lost' }));
        await vi.advanceTimersByTimeAsync(100);

        expect(connectionError).toHaveBeenCalledWith('The map backend connection was closed (connection lost).',
            {scope: 'backend-stream', dedupeKey: 'connection', summary: 'Backend Error', life: 'sticky'});
        expect(client.updateRequest).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5000);
        expect(client.updateRequest).toHaveBeenCalledOnce();
    });
});

describe("MapTileStreamService source catalog refresh", () => {
    it("reloads again when a backend reconnect races an in-flight catalog fetch", async () => {
        let finishFirstReload!: () => void;
        const firstReload = new Promise<SourceCatalogRefreshResult>(resolve => {
            finishFirstReload = () => resolve({status: "applied"});
        });
        const mapInfo = {
            sourceCatalogLoaded: new Subject<number | null>(),
            dataSourceInfoChanged: new Subject<readonly string[]>(),
            sourceCatalogRevision: 49,
            refreshSourceCatalog: vi.fn()
                .mockReturnValueOnce(firstReload)
                .mockResolvedValue({status: "applied"})
        };
        const service = new MapTileStreamService(
            { ...retryStateHarness(), tilePullCompressionEnabledState: new Subject<boolean>() } as any,
            mapInfo as any,
            {} as any,
            {
                run: (callback: () => unknown) => callback(),
                runOutsideAngular: (callback: () => unknown) => callback()
            } as any, { ...retryStateHarness(), tilePullCompressionEnabledState: new Subject<boolean>() } as any as never
        );
        const internals = service as any;
        internals.tileStream = { getSourcesRevision: () => 1 };
        internals.scheduleUpdate = vi.fn();

        internals.requestSourceCatalogRefresh(49);
        expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(1);

        // The new backend may reuse or lower the process-local revision while
        // the request started against its predecessor is still unresolved.
        internals.handleSourcesRevisionChanged(1, true);
        finishFirstReload();

        await vi.waitFor(() => expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2));
    });
});

describe("MapTileStreamService viewport timing", () => {
    it("freezes the end-to-end timer only once presentation reports completion", () => {
        const service = Object.create(
            MapTileStreamService.prototype
        ) as MapTileStreamService;
        const internal = service as any;
        internal.viewportLoadStartedAtMs = 100;
        internal.viewportCompletedAtMs = null;
        const now = vi.spyOn(performance, "now")
            .mockReturnValueOnce(250)
            .mockReturnValue(400);

        expect(service.currentViewportRenderSeconds()).toBeCloseTo(0.15);
        service.markCurrentViewportRendered();
        expect(service.currentViewportRenderSeconds()).toBeCloseTo(0.3);

        service.markCurrentViewportRendered();
        expect(service.currentViewportRenderSeconds()).toBeCloseTo(0.3);
        now.mockRestore();
    });
});

describe("MapTileStreamService TTL expiry scheduling", () => {
    it("coalesces acceptance-only omission snapshots behind a bounded delay", () => {
        vi.useFakeTimers();
        try {
            const service = new MapTileStreamService(
                { ...retryStateHarness(), tilePullCompressionEnabledState: new Subject<boolean>() } as any,
                { sourceCatalogLoaded: new Subject<number | null>(),
                dataSourceInfoChanged: new Subject<readonly string[]>() } as any,
                {} as any,
                {
                    run: (callback: () => unknown) => callback(),
                    runOutsideAngular: (callback: () => unknown) => callback()
                } as any, { ...retryStateHarness(), tilePullCompressionEnabledState: new Subject<boolean>() } as any as never
            );
            const internal = service as any;
            const ref = { filterId: "filter", released: false };
            internal.filterSubscriptionsById.set(ref.filterId, ref);
            internal.scheduleUpdate = vi.fn();

            service.updateFilterSubscription(ref as any, false);
            vi.advanceTimersByTime(75);
            service.updateFilterSubscription(ref as any, false);
            vi.advanceTimersByTime(75);
            service.updateFilterSubscription(ref as any, false);

            expect(internal.scheduleUpdate).not.toHaveBeenCalled();
            vi.advanceTimersByTime(100);
            expect(internal.scheduleUpdate).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not immediately reschedule expired retained values", () => {
        const service = Object.create(
            MapTileStreamService.prototype
        ) as MapTileStreamService;
        const internal = service as any;
        const owner = { expireTiles: vi.fn() };
        internal.tileExpiryScheduler = {
            cancel: vi.fn(),
            schedule: vi.fn()
        };
        const now = vi.spyOn(Date, "now").mockReturnValue(2_000);

        service.updateRetainedTileExpiry(owner, 7, 3, 1_999);

        expect(internal.tileExpiryScheduler.cancel).toHaveBeenCalledWith(owner, 7);
        expect(internal.tileExpiryScheduler.schedule).not.toHaveBeenCalled();
        now.mockRestore();
    });

    it("keeps immediate expiry enabled for filter subscriptions", () => {
        const service = Object.create(
            MapTileStreamService.prototype
        ) as MapTileStreamService;
        const internal = service as any;
        const ref = { filterId: "filter", released: false };
        internal.filterSubscriptionsById = new Map([["filter", ref]]);
        internal.tileExpiryScheduler = {
            cancel: vi.fn(),
            schedule: vi.fn()
        };

        service.updateFilterPartitionExpiry(
            ref as any,
            tilePartition(7),
            3,
            1_999
        );

        expect(internal.tileExpiryScheduler.schedule).toHaveBeenCalledWith(
            ref,
            "tile:7",
            3,
            1_999
        );
    });

    it("passes a forced complete pending snapshot to the transport", async () => {
        const service = Object.create(
            MapTileStreamService.prototype
        ) as MapTileStreamService;
        const internal = service as any;
        const request = {
            mapId: "Map",
            layerId: "Layer",
            filterId: "first",
            generation: 1,
            partitions: [tilePartition(7)]
        };
        const firstRef = {
            filterId: "first",
            released: false,
            suspended: false,
            requestJson: vi.fn(() => request),
            notifyRequestSynchronized: vi.fn()
        };
        const emptyRef = {
            filterId: "empty",
            released: false,
            suspended: false,
            requestJson: vi.fn(() => ({
                mapId: "Map",
                layerId: "Layer",
                filterId: "empty",
                generation: 1,
                partitions: []
            })),
            notifyRequestSynchronized: vi.fn()
        };
        const updateRequest = vi.fn().mockResolvedValue("sent");
        internal.tilePipelinePaused$ = new BehaviorSubject(false);
        internal.updateInProgress = false;
        internal.updatePending = false;
        internal.forceNextUpdate = true;
        internal.filterSubscriptionsById = new Map([
            [firstRef.filterId, firstRef],
            [emptyRef.filterId, emptyRef]
        ]);
        internal.tileStream = { updateRequest };
        internal.lastUpdateAt = 0;
        internal.backendRequestProgress = { done: 0, total: 0, allDone: true };
        internal.viewportLoadStartedAtMs = null;
        internal.viewportCompletedAtMs = null;
        internal.scheduleUpdate = vi.fn();

        await internal.runUpdate();

        expect(updateRequest).toHaveBeenCalledWith([request], true);
        expect(internal.forceNextUpdate).toBe(false);
        expect(firstRef.notifyRequestSynchronized).toHaveBeenCalledOnce();
        expect(emptyRef.notifyRequestSynchronized).toHaveBeenCalledOnce();
    });
});

describe("MapTileStreamService object discovery", () => {
    it("bounds cached discovery tiles without evicting current or pending work", () => {
        const service = serviceHarness() as any;
        const cache = new Map<number, unknown>();
        cache.set(0, { pending: Promise.resolve({ objects: [], expiresAtMs: null }) });
        for (let tileId = 1; tileId <= 4_100; ++tileId) {
            cache.set(tileId, {
                value: { objects: [], expiresAtMs: null }
            });
        }

        service.trimObjectDiscoveryCache(cache, new Set([1]));

        expect(cache.size).toBe(4_096);
        expect(cache.has(0)).toBe(true);
        expect(cache.has(1)).toBe(true);
    });

    it("preserves uint64 identities and deduplicates by discovery priority", async () => {
        const service = serviceHarness();
        const layer = new MapgetLayer(
            "smart-source",
            "pool",
            "SmartMap",
            "Road",
            {
                partitionKind: "object",
                tileAssociationLevel: 13
            } as never
        );
        const firstId = "9007199254740993";
        const lastId = "18446744073709551615";
        const response = {
            ok: true,
            status: 200,
            statusText: "OK",
            json: vi.fn(async () => ({
                responses: [{
                    mapId: "SmartMap",
                    layerId: "Road",
                    sourceId: "smart-source",
                    tileId: 102,
                    status: "success",
                    timestamp: 1_000,
                    ttlMs: 800,
                    objects: [{
                        id: firstId,
                        bounds: [11, 48, 12, 49]
                    }]
                }, {
                    mapId: "SmartMap",
                    layerId: "Road",
                    sourceId: "smart-source",
                    tileId: 101,
                    status: "success",
                    timestamp: 1_000,
                    ttlMs: 500,
                    objects: [
                        { id: firstId, bounds: [10, 47, 11, 48] },
                        { id: lastId }
                    ]
                }]
            }))
        };
        const fetchMock = vi.fn(async (
            _input: RequestInfo | URL,
            _init?: RequestInit
        ) => response);
        const now = vi.spyOn(Date, "now").mockReturnValue(1_100);
        vi.stubGlobal("fetch", fetchMock);
        try {
            const first = await service.discoverObjectPartitions(
                layer,
                [101, 102, 101]
            );

            expect(first).toEqual({
                associations: [{
                    partition: objectPartition(firstId),
                    bounds: [10, 47, 11, 48],
                    discoveryTileId: 101
                }, {
                    partition: objectPartition(lastId),
                    discoveryTileId: 101
                }],
                expiresAtMs: 1_500
            });
            expect(fetchMock).toHaveBeenCalledOnce();
            expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)))
                .toEqual({
                    requests: [{
                        mapId: "SmartMap",
                        layerId: "Road",
                        sourceId: "smart-source",
                        tileIds: [101, 102]
                    }]
                });

            const reprioritized = await service.discoverObjectPartitions(
                layer,
                [102, 101]
            );
            expect(reprioritized.associations[0]).toEqual({
                partition: objectPartition(firstId),
                bounds: [11, 48, 12, 49],
                discoveryTileId: 102
            });
            expect(fetchMock).toHaveBeenCalledOnce();
        } finally {
            now.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it("rejects malformed discovery bounds instead of poisoning coverage", async () => {
        const service = serviceHarness();
        const layer = new MapgetLayer("", "pool", "Map", "Road", {
            partitionKind: "object",
            tileAssociationLevel: 13
        } as never);
        vi.stubGlobal("fetch", vi.fn(async () => ({
            ok: true,
            json: async () => ({
                responses: [{
                    mapId: "Map",
                    layerId: "Road",
                    tileId: 7,
                    status: "success",
                    timestamp: 1_000,
                    ttlMs: 0,
                    objects: [{ id: "1", bounds: [0, -91, 1, 0] }]
                }]
            })
        })));
        try {
            await expect(service.discoverObjectPartitions(layer, [7]))
                .rejects.toThrow(/invalid bounds/);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("failed tile expiry", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("does not suppress new viewport coverage while a failed tile waits for expiry", async () => {
        const service = serviceHarness();
        const internal = service as any;
        const updates = vi.fn().mockResolvedValue("sent");
        internal.tileStream = { updateRequest: updates };
        const ref = service.createFilterSubscription({ mapId: "Map", layerId: "Layer", channels: [] },
            { partitions: [tilePartition(1), tilePartition(2)] },
            { onTile: () => ({ status: "accepted", valueVersion: 1 }) });
        const generation = ref.generation;
        for (const id of [1, 2]) {
            ref.accept({
                blob: new Uint8Array(), filterId: ref.filterId, generation,
                mapId: "Map", layerId: "Layer", partition: tilePartition(id), partitionKey: `tile:${id}`,
                mapTileKey: `Features:Map:Layer:${id}`, stringPoolId: "source",
                conversionTimestampMs: Date.now(), ttlMs: id === 2 ? 5000 : null,
                error: id === 2 ? "503" : null, dependencies: [], issues: [], info: {}, numEntries: 0,
                geometryVertexCount: 0, glbAttachmentName: "", receivedAt: 0
            });
        }
        expect(internal.tileExpiryScheduler.size).toBe(1);
        ref.setCoverage({ partitions: [tilePartition(1), tilePartition(2), tilePartition(3)] });
        await vi.advanceTimersByTimeAsync(100);
        expect(updates.mock.calls.at(-1)![0][0].partitions).toEqual([{ kind: "tile", id: 3 }]);
        // Turning off connection retries does not disable value freshness.
        internal.stateService.connectionRetryPolicy = { ...DEFAULT_CONNECTION_RETRY_POLICY, enabled: false };
        internal.applyRetryPolicy();
        await vi.advanceTimersByTimeAsync(5000);
        expect(updates.mock.calls.at(-1)![0][0].partitions).toEqual([
            { kind: "tile", id: 2 }, { kind: "tile", id: 3 }]);
        expect(ref.generation).toBe(generation);
        ref.release();
    });

    it("cancels expiry when the failed output is no longer retained", async () => {
        const service = serviceHarness();
        const owner = { expireTiles: vi.fn() };
        service.updateRetainedTileExpiry(owner, "tile", 3, Date.now() + 5000);
        service.cancelRetainedTileExpiries(owner);
        await vi.advanceTimersByTimeAsync(6000);
        expect(owner.expireTiles).not.toHaveBeenCalled();
    });

    it("returns initial inspection failures promptly instead of hiding them in a retry loop", async () => {
        const service = serviceHarness();
        const internal = service as any;
        const error = new TileDeliveryError("outage", Date.now() + 5000);
        const load = vi.spyOn(internal, "loadFeaturesOnce").mockRejectedValue(error);
        await expect(service.loadFeatures([], new AbortController().signal)).rejects.toBe(error);
        await vi.advanceTimersByTimeAsync(6000);
        expect(load).toHaveBeenCalledOnce();
        expect(internal.activeInspectionLoads).toBe(0);
    });
});

describe("catalog retry ownership", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("clears terminal recovery after an independent fresh catalog, but preserves stale-response backoff", async () => {
        const loaded = new Subject<number | null>();
        const mapInfo = {
            sourceCatalogLoaded: loaded, sourceCatalogRevision: 4,
            refreshSourceCatalog: vi.fn(async () => {loaded.next(4); return {status: "applied"};})
        };
        const service = serviceHarness(mapInfo);
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        try {
            internal.requestSourceCatalogRefresh(8);
            await vi.advanceTimersByTimeAsync(0);
            expect(internal.catalogRetry.attempt).toBe(0);
            await vi.advanceTimersByTimeAsync(5001);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(4);
            expect(internal.catalogRetry.attempt).toBe(1);
            internal.catalogRetryTerminal = true;
            loaded.next(8);
            expect(internal.catalogRetry).toBeUndefined();
            expect(internal.sourceCatalogRefreshTargetRevision).toBeNull();
            expect(vi.getTimerCount()).toBe(0);
        } finally {service.ngOnDestroy();}
    });

    it("does not lose a repair revision arriving during an older terminal failure", async () => {
        let finish!: (result: SourceCatalogRefreshResult) => void;
        const mapInfo = {
            sourceCatalogRevision: 0,
            refreshSourceCatalog: vi.fn().mockImplementationOnce(() => new Promise<SourceCatalogRefreshResult>(resolve => {finish = resolve;}))
                .mockResolvedValue({status: "failed", message: "Invalid catalog", retryable: false})
        };
        const service = serviceHarness(mapInfo);
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        try {
            internal.requestSourceCatalogRefresh(7);
            internal.requestSourceCatalogRefresh(8);
            finish({status: "failed", message: "Invalid catalog", retryable: false});
            await vi.advanceTimersByTimeAsync(0);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
            internal.requestSourceCatalogRefresh(8);
            await vi.advanceTimersByTimeAsync(60000);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
        } finally {service.ngOnDestroy();}
    });

    it("backs off failed HTTP reads despite newer revisions and a healthy socket", async () => {
        const mapInfo = {sourceCatalogRevision: 0, refreshSourceCatalog: vi.fn().mockResolvedValue({status: "failed", message: "HTTP unavailable", retryable: true})};
        const service = serviceHarness(mapInfo);
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        try {
            internal.requestSourceCatalogRefresh(7);
            await vi.advanceTimersByTimeAsync(0);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(1);
            for (const revision of [7, 8, 9]) internal.requestSourceCatalogRefresh(revision);
            internal.clearConnectionFailure();
            await vi.advanceTimersByTimeAsync(4999);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(2);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(9998);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
            internal.mapInfo.sourceCatalogRevision = 9;
            mapInfo.refreshSourceCatalog.mockResolvedValue({status: "applied"});
            await vi.advanceTimersByTimeAsync(3);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(3);
            expect(internal.catalogRetry).toBeUndefined();
            expect(internal.sourceCatalogRefreshTargetRevision).toBeNull();
        } finally {service.ngOnDestroy();}
        expect(vi.getTimerCount()).toBe(0);
    });

    it("bounds stale successful responses and cancels catalog work on destruction", async () => {
        const mapInfo = {sourceCatalogRevision: 0, refreshSourceCatalog: vi.fn().mockResolvedValue({status: "applied"})};
        const service = serviceHarness(mapInfo);
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        internal.requestSourceCatalogRefresh(7);
        await vi.advanceTimersByTimeAsync(0);
        expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(4000);
        expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
        service.ngOnDestroy();
        await vi.advanceTimersByTimeAsync(60000);
        internal.requestSourceCatalogRefresh(8);
        expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("stops automatic retries for malformed catalogs until a new revision arrives", async () => {
        const mapInfo = {
            sourceCatalogRevision: 0,
            refreshSourceCatalog: vi.fn().mockResolvedValue({status: "failed", message: "Invalid catalog", retryable: false})
        };
        const service = serviceHarness(mapInfo);
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        try {
            internal.requestSourceCatalogRefresh(7);
            await vi.advanceTimersByTimeAsync(0);
            internal.requestSourceCatalogRefresh(7);
            await vi.advanceTimersByTimeAsync(60000);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(1);
            internal.requestSourceCatalogRefresh(8);
            await vi.advanceTimersByTimeAsync(0);
            expect(mapInfo.refreshSourceCatalog).toHaveBeenCalledTimes(2);
        } finally {service.ngOnDestroy();}
    });

    it("aborts a pending catalog request without starting another one on teardown", async () => {
        let requestedSignal: AbortSignal | undefined;
        const refreshSourceCatalog = vi.fn((signal: AbortSignal) => new Promise<SourceCatalogRefreshResult>(resolve => {
            requestedSignal = signal;
            signal.addEventListener('abort', () => resolve({status: "cancelled"}), {once: true});
        }));
        const service = serviceHarness({sourceCatalogRevision: 0, refreshSourceCatalog});
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        internal.requestSourceCatalogRefresh(7);
        service.ngOnDestroy();
        await vi.advanceTimersByTimeAsync(60000);
        expect(requestedSignal?.aborted).toBe(true);
        expect(refreshSourceCatalog).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});
