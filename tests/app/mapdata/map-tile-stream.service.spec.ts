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
import { OutsideSpatialExtentError } from "../../../app/mapdata/spatial-extent.model";
import { objectPartition, tilePartition, type TilePartitionId } from "../../../app/mapdata/partition.model";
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
            expect(JSON.parse(fetchSpy.mock.calls[0][1]!.body as string)).toEqual({ requests: [{ mapId: "Map", layerId: "Layer", featureId: "Road.1" }] });
            controller.abort(new Error("cancelled"));
            await expect(service.locateFeature("Map", "Road.1", undefined, controller.signal)).rejects.toThrow("cancelled");
            expect(fetchSpy).toHaveBeenCalledOnce();
        } finally { fetchSpy.mockRestore(); }
    });

    it("checks each located tile against its destination map and preserves exact object results", async () => {
        const permitsSpatialTile = vi.fn((mapId: string) => mapId === "Inside");
        const service = serviceHarness({permitsSpatialTile});
        const tile = String(coreLib.getTileIdFromPosition(10, 48, 13));
        const outside = coreLib.createMapTileKey("Features", "Outside", "Road", tile);
        const inside = coreLib.createMapTileKey("Features", "Inside", "Road", tile);
        const object = "Features:Outside:Road:object/42";
        const response = (keys: string[]) => new Response(JSON.stringify({
            responses: [keys.map(partitionKey => ({partitionKey, canonicalFeatureId: "Road.1"}))]
        }));
        const fetchSpy = vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(response([outside, inside, object]))
            .mockResolvedValueOnce(response([outside]));
        try {
            const matches = await service.locateFeature("Origin", "Road.1");
            expect(matches.map(target => target.mapTileKey)).toEqual([inside, object]);
            expect(permitsSpatialTile.mock.calls.map(([mapId]) => mapId)).toEqual(["Outside", "Inside"]);
            await expect(service.locateFeature("Origin", "Road.1")).rejects.toBeInstanceOf(OutsideSpatialExtentError);
        } finally {
            fetchSpy.mockRestore();
            service.ngOnDestroy();
        }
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

    it("ignores terminal statuses from withdrawn windows without flooding error toasts", () => {
        const service = serviceHarness();
        const messages = { showError: vi.fn() };
        const internal = service as any;
        internal.messageService = messages;
        const ref = service.createFilterSubscription({mapId: "Map", layerId: "Lane", channels: []},
            {partitions: [tilePartition(1)]}, {onTile: vi.fn()});
        try {
            for (let requestId = 1; requestId <= 30; ++requestId) {
                internal.acceptRequestStatus({type: "mapget.tiles.status", requestId, allDone: true,
                    requests: [{index: 0, mapId: "Map", layerId: "Lane",
                        status: MapTileRequestStatus.Aborted, statusText: "Aborted"}]});
            }
            expect(messages.showError).not.toHaveBeenCalled();
            expect(ref.pendingPartitionCount).toBe(1);
            expect(service.getBackendRequestProgress()).toMatchObject({done: 0, total: 1, allDone: false});
        } finally {
            service.ngOnDestroy();
        }
    });
});

/** Drive the real service with independently controlled WebSocket status and HTTP subset delivery. */
function windowHarness(maxPartitions = 3, {manual = true, groupBytes = 16_384} = {}) {
    let nextId = 1;
    let metadata: unknown;
    const service = serviceHarness({tileLayerParser: {readTileSubsetLayerMetadata: () => metadata}});
    const scheduled = vi.spyOn(service as any, "scheduleUpdate");
    if (manual) {
        scheduled.mockImplementation(() => {});
        vi.spyOn(service as any, "scheduleRefill").mockImplementation(() => {});
    }
    type Group = {filterId: string; partitions: TilePartitionId[]};
    const sent: {id: number; groups: Group[]; omitOffsets: boolean}[] = [];
    const client = {
        get nextWindow() {return {id: nextId, maxPartitions, groupBytes};},
        updateRequest: async (groups: Group[], _force: boolean, omitOffsets: boolean) => {
            sent.push({id: nextId++, groups, omitOffsets});
            return "sent";
        },
        setFrameProcessingPaused: vi.fn(), close: vi.fn(), destroy: vi.fn()
    };
    (service as any).tileStream = client;
    const status = (requestId: number, codes: MapTileRequestStatus[], admission?: MapTileStreamStatusPayload["admission"]) =>
        service["acceptRequestStatus"]({type: "mapget.tiles.status", requestId, allDone: true, admission,
            requests: codes.map((code, index) => ({index, mapId: "M", layerId: "L", status: code, statusText: MapTileRequestStatus[code]}))});
    const add = (name: string, ids: number[], onTile = vi.fn(() => ({status: "accepted" as const, valueVersion: 1}))) => {
        const failed = vi.fn();
        const ref = service.createFilterSubscription({mapId: "M", layerId: "L", channels: []},
            {partitions: ids.map(tilePartition)}, {onTile, onPartitionsFailed: failed}, name);
        return {ref, onTile, failed};
    };
    const deliver = (filterId: string, generation: number, id: number, error?: string) => {
        metadata = {filterId, generation, layer: {mapName: "M", layerName: "L", partition: tilePartition(id), error}};
        service["acceptSubset"](new Uint8Array([0]));
    };
    return {service, scheduled, sent, status, add, deliver, update: () => service["runUpdate"](),
        ack: (id: number) => service["acknowledgeWindow"](id)};
}

describe("interactive viewport admission", () => {
    it.each(["pan", "suspend"])("withdraws a stale handoff before re-admitting the same tile after %s", async mode => {
        const h = windowHarness(2);
        const {ref, onTile} = h.add("roads", [1, 2]);
        try {
            await h.update();
            h.ack(1);
            // The server dequeues tile 1 while the browser cannot accept it.
            if (mode === "pan") ref.setCoverage({partitions: [tilePartition(2)]});
            else ref.suspend();
            h.deliver("roads", ref.generation, 1);
            if (mode === "pan") ref.setCoverage({partitions: [tilePartition(1), tilePartition(2)]});
            else ref.resume();
            await h.update();

            // Repeating the same wire key here would preserve mapget's old
            // handoff indefinitely. Uninterrupted tile 2 retains its slot.
            expect(h.sent[1].groups.flatMap(g => g.partitions)).toEqual(mode === "pan" ? [tilePartition(2)] : []);
            h.deliver("roads", ref.generation, 1);
            expect(onTile).not.toHaveBeenCalled();
            h.scheduled.mockClear();
            h.ack(2);
            expect(h.scheduled).toHaveBeenCalledOnce();
            await h.update();
            expect(h.sent[2].groups[0].partitions.map(p => p.id).sort()).toEqual([1, 2]);
            h.ack(3);
            h.deliver("roads", ref.generation, 2);
            h.deliver("roads", ref.generation, 1);
            expect(onTile).toHaveBeenCalledTimes(2);
            expect(h.service.getBackendRequestProgress()).toMatchObject({done: 2, total: 2, allDone: true});
        } finally {
            h.service.ngOnDestroy();
        }
    });

    it("releases only the current admitted demand when spatial coverage excludes an output", async () => {
        const h = windowHarness(1);
        const {ref, onTile} = h.add("roads", [1, 2]);
        const exclude = (ids: number[], generation = ref.generation) =>
            h.service["acceptFilterStatus"]({type: "mapget.filter.status", mapId: "M", layerId: "L",
                filterId: "roads", generation, state: "Success", outputTilesEmitted: 0,
                excludedPartitions: ids.map(tilePartition)});
        try {
            await h.update();
            h.ack(1);
            exclude([2]);
            exclude([1], ref.generation - 1);
            expect(ref.pendingPartitionCount).toBe(2);

            ref.setCoverage({partitions: [tilePartition(2)]});
            ref.setCoverage({partitions: [tilePartition(1), tilePartition(2)]});
            exclude([1]); // The previous window still owns the withdrawn token.
            expect(ref.pendingPartitionCount).toBe(2);
            await h.update();
            h.ack(2);
            const first = h.sent[1].groups[0].partitions[0];
            exclude([first.id, first.id]);
            expect(h.service.getBackendRequestProgress()).toMatchObject({done: 1, total: 2, allDone: false});

            await h.update();
            const last = h.sent[2].groups[0].partitions[0];
            expect(last).not.toEqual(first);
            exclude([last.id]); // A status can arrive before the window acknowledgment.
            expect([...ref.pendingOutputs()]).toEqual([]);
            expect(h.service.getBackendRequestProgress()).toMatchObject({done: 2, total: 2, allDone: true});
            expect(onTile).not.toHaveBeenCalled();
        } finally {
            h.service.ngOnDestroy();
        }
    });

    it("holds the slot through server allDone and advances on an actual installed subset, including an empty one", async () => {
        const h = windowHarness(2);
        const a = h.add("roads", [1, 2, 3, 4]);
        const b = h.add("lanes", [8, 9]);
        await h.update();
        expect(h.sent[0].groups.map(g => g.partitions)).toEqual([[tilePartition(1)], [tilePartition(8)]]);
        h.status(1, [MapTileRequestStatus.Success, MapTileRequestStatus.Success]);
        expect(h.service.getBackendRequestProgress()).toMatchObject({done: 0, total: 6, allDone: false});
        h.deliver("roads", a.ref.generation, 3);
        expect(a.onTile).not.toHaveBeenCalled();
        h.deliver("roads", a.ref.generation, 1);
        await h.update();
        expect(h.sent[1].groups.map(g => g.partitions)).toEqual([[tilePartition(8)], [tilePartition(2)]]);
        h.deliver("roads", a.ref.generation, 2); // Pull overtakes the request context.
        h.ack(2);
        expect(h.service.getBackendRequestProgress()).toMatchObject({done: 2, total: 6, allDone: false});
        expect(b.onTile).not.toHaveBeenCalled();
        h.service.ngOnDestroy();
    });

    it("drains thousands of outputs in bounded windows beside a paused consumer and a small active viewport", async () => {
        const slow = windowHarness(128);
        const large = windowHarness(128);
        const small = windowHarness(128);
        const ids = Array.from({length: 4096}, (_, i) =>
            coreLib.getTileIdFromPosition(-179.95 + i * 360 / 4096, 48, 13));
        const paused = slow.add("slow", ids);
        const active = large.add("large", ids);
        const nearby = small.add("small", [7, 8]);
        try {
            await Promise.all([slow.update(), large.update(), small.update()]);
            for (const h of [slow, large, small]) h.status(1, [MapTileRequestStatus.Success]);
            for (const id of [7, 8]) small.deliver("small", nearby.ref.generation, id);
            await small.update();
            expect(small.sent[1].groups).toEqual([]);
            expect(slow.sent).toHaveLength(1);
            expect(paused.ref.pendingPartitionCount).toBe(4096);
            const installed = new Set<number>();
            let highWater = 0;
            while (installed.size < ids.length) {
                const window = large.sent.at(-1)!;
                const visible = window.groups.flatMap(group => group.partitions);
                highWater = Math.max(highWater, visible.length);
                expect(visible.length).toBeGreaterThan(0);
                expect(visible.length).toBeLessThanOrEqual(128);
                large.status(window.id, [MapTileRequestStatus.Success]);
                // Slow, out-of-order downstream drain leaves most of the window in flight.
                for (const partition of visible.slice(-32).reverse()) {
                    if (installed.has(partition.id)) throw new Error("Installed output was readmitted");
                    installed.add(partition.id);
                    large.deliver("large", active.ref.generation, partition.id);
                }
                await large.update();
            }
            expect(highWater).toBe(128);
            expect(large.sent.at(-1)!.groups).toEqual([]);
            expect(large.service.getBackendRequestProgress()).toMatchObject({done: 4096, total: 4096, allDone: true});
            expect(slow.sent[0].groups[0].partitions).toHaveLength(128);
            paused.ref.release();
            await slow.update();
            expect(slow.sent[1].groups).toEqual([]);
        } finally {
            for (const h of [slow, large, small]) h.service.ngOnDestroy();
        }
    });

    it("keeps draining accepted work on busy, coalesces pans, and withdraws obsolete work during backoff", async () => {
        vi.useFakeTimers();
        const h = windowHarness(2);
        try {
            const a = h.add("roads", [1, 2, 3, 4]);
            await h.update();
            h.ack(1);
            h.deliver("roads", a.ref.generation, 1);
            await h.update();
            h.status(2, [], {code: "busy", retryAfterMs: 1200});
            a.ref.setCoverage({partitions: [2, 8, 9].map(tilePartition)});
            await h.update();
            expect(h.sent).toHaveLength(2);
            h.deliver("roads", a.ref.generation, 3); // Never admitted by mapget.
            h.deliver("roads", a.ref.generation, 2);
            expect(a.onTile).toHaveBeenCalledTimes(2);
            a.ref.setCoverage({partitions: [9, 10, 11].map(tilePartition)});
            await h.update();
            expect(h.sent[2].groups).toEqual([]);
            h.ack(3);
            await vi.advanceTimersByTimeAsync(1199);
            await h.update();
            expect(h.sent).toHaveLength(3);
            await vi.advanceTimersByTimeAsync(1);
            await h.update();
            expect(h.sent[3].groups[0].partitions).toEqual([tilePartition(9), tilePartition(10)]);
            h.status(2, [], {code: "window_exceeded"});
            expect(h.service["viewportWindow"].offered?.id).toBe(4);
        } finally {
            h.service.ngOnDestroy();
            vi.useRealTimers();
        }
    });

    it("retains accepted overlaps when the server reports a non-retryable framing error", async () => {
        const h = windowHarness(2);
        const {ref, failed, onTile} = h.add("roads", [1, 2, 3, 4]);
        await h.update();
        h.ack(1);
        h.deliver("roads", ref.generation, 1);
        await h.update();
        h.status(2, [], {code: "unsupported_chunk"});
        expect(failed).toHaveBeenCalledWith([tilePartition(3)], ref.generation, expect.any(String));
        h.deliver("roads", ref.generation, 2);
        expect(onTile).toHaveBeenCalledTimes(2);
        await h.update();
        expect(h.sent[2].groups[0].partitions).toEqual([tilePartition(4)]);
        h.service.ngOnDestroy();
    });

    it("shrinks a rejected offer, disposes indivisible failures once and serves a different ref", async () => {
        const h = windowHarness(3);
        const a = h.add("roads", [1, 2, 3]);
        const b = h.add("lanes", [4]);
        await h.update();
        h.status(1, [], {code: "window_exceeded"});
        await h.update();
        expect(h.sent[1]).toMatchObject({omitOffsets: true, groups: [{filterId: "roads", partitions: [tilePartition(1)]}]});
        h.status(2, [], {code: "window_exceeded"});
        h.status(2, [], {code: "window_exceeded"});
        expect(a.failed).toHaveBeenCalledExactlyOnceWith([tilePartition(1)], a.ref.generation, expect.any(String));
        // A second oversized output cannot starve the other subscription.
        await h.update();
        expect(h.sent[2].groups[0].filterId).toBe("lanes");
        expect(b.ref.pendingPartitionCount).toBe(1);
        h.service.ngOnDestroy();
    });

    it("preserves successful siblings of a mixed group and disposes only its identified failed output", async () => {
        const h = windowHarness(3);
        const a = h.add("roads", [1, 2, 3, 4]);
        await h.update();
        h.status(1, [MapTileRequestStatus.Aborted]);
        expect(a.failed).not.toHaveBeenCalled();
        await h.update();
        expect(h.sent[1].groups.map(group => group.partitions)).toEqual([1, 2, 3].map(n => [tilePartition(n)]));
        h.status(2, [MapTileRequestStatus.Success, MapTileRequestStatus.Aborted, MapTileRequestStatus.Success]);
        expect(a.failed).toHaveBeenCalledExactlyOnceWith([tilePartition(2)], a.ref.generation, "M/L: Aborted");
        h.deliver("roads", a.ref.generation, 2);
        expect(a.onTile).not.toHaveBeenCalled();
        h.deliver("roads", a.ref.generation, 1);
        await h.update();
        expect(h.sent[2].groups.map(group => group.partitions)).toEqual([[tilePartition(3)], [tilePartition(4)]]);
        h.service.ngOnDestroy();
    });

    it("withdraws a suspended outstanding offer immediately and ignores its delayed acknowledgement", async () => {
        const h = windowHarness(2);
        const a = h.add("roads", [1, 2, 3]);
        await h.update();
        a.ref.suspend();
        await h.update();
        expect(h.sent[1].groups).toEqual([]);
        a.ref.resume();
        h.ack(1);
        h.deliver("roads", a.ref.generation, 1);
        expect(a.onTile).not.toHaveBeenCalled();
        await h.update();
        expect(h.sent).toHaveLength(2);
        h.ack(2);
        await h.update();
        expect(h.sent[2].groups[0].partitions).toEqual([tilePartition(1), tilePartition(2)]);
        h.service.ngOnDestroy();
    });

    it("ignores late responses after release, filter-ID reuse and reconnection", async () => {
        const h = windowHarness(1);
        const old = h.add("same", [3]);
        await h.update();
        old.ref.release();
        const current = h.add("same", [3]);
        expect(current.ref.generation).toBeGreaterThan(old.ref.generation);
        h.service["resetViewportWindow"]();
        await h.update();
        h.ack(1);
        h.status(1, [MapTileRequestStatus.NoDataSource]);
        h.deliver("same", old.ref.generation, 3);
        expect(current.onTile).not.toHaveBeenCalled();
        expect(current.failed).not.toHaveBeenCalled();
        h.ack(2);
        h.deliver("same", current.ref.generation, 3);
        expect(current.onTile).toHaveBeenCalledOnce();
        expect(h.service.getBackendRequestProgress()).toMatchObject({done: 1, allDone: true});
        await h.update();
        expect(h.sent[2].groups).toEqual([]);
        h.service.ngOnDestroy();
    });

    it("records a poisoned install before disconnect so reconnect can admit another output", async () => {
        const h = windowHarness(1);
        const a = h.add("roads", [1, 2], vi.fn(() => {throw new Error("broken payload");}));
        await h.update();
        h.ack(1);
        expect(() => h.deliver("roads", a.ref.generation, 1)).toThrow("broken payload");
        expect(a.failed).toHaveBeenCalledOnce();
        h.service["resetViewportWindow"]();
        await h.update();
        expect(h.sent[1].groups[0].partitions).toEqual([tilePartition(2)]);
        h.service.ngOnDestroy();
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
        service['scheduleRefill']();

        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));

        expect(client.close).toHaveBeenCalledWith(1000, 'page hidden');
        expect(client.setFrameProcessingPaused).toHaveBeenLastCalledWith(true);
        expect(vi.getTimerCount()).toBe(0);
        client.onClose?.(new CloseEvent('close', { code: 1006 }));
        client.onError?.(new Event('error'));
        service['scheduleUpdate']();
        service['scheduleRefill']();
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
        expect(client.updateRequest).toHaveBeenCalledExactlyOnceWith([], true, false);
        expect(client.setFrameProcessingPaused).toHaveBeenLastCalledWith(false);
    });

    it("cancels unload recovery on pagehide and restores a fresh pending snapshot once", async () => {
        window.dispatchEvent(new Event('beforeunload'));
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        await vi.advanceTimersByTimeAsync(100);
        expect(client.updateRequest).not.toHaveBeenCalled();

        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await vi.advanceTimersByTimeAsync(100);
        expect(client.updateRequest).toHaveBeenCalledExactlyOnceWith([], true, false);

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

describe("viewport replacement cadence", () => {
    let h: ReturnType<typeof windowHarness>;
    let ids: number[];
    const partitions = (offer: number) => h.sent[offer].groups.flatMap(group => group.partitions.map(p => p.id));
    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    beforeEach(() => {
        vi.useFakeTimers();
        ids = Array.from({length: 256}, (_, index) => coreLib.getTileIdFromPosition(-100 + index * 0.1, 48, 13));
        h = windowHarness(128, {manual: false});
    });
    afterEach(() => {
        h.service.ngOnDestroy();
        vi.useRealTimers();
    });

    it("keeps a slow window intact until one eighth settles, then refills after a quiet interval", async () => {
        const {ref} = h.add("roads", ids);
        await advance(1);
        h.status(1, [MapTileRequestStatus.Success]); // The HTTP pull still has all 128.
        for (const id of ids.slice(0, 15)) h.deliver("roads", ref.generation, id);
        await advance(1200);
        expect(h.sent).toHaveLength(1);
        h.deliver("roads", ref.generation, ids[15]);
        await advance(75);
        h.deliver("roads", ref.generation, ids[16]);
        await advance(99);
        expect(h.sent).toHaveLength(1);
        await advance(2);
        expect(partitions(1)).toEqual(ids.slice(17, 145));
    });

    it("caps continuous qualified installations at 500 ms from the first qualifying batch", async () => {
        const {ref} = h.add("roads", ids);
        await advance(1);
        h.ack(1);
        for (const id of ids.slice(0, 16)) h.deliver("roads", ref.generation, id);
        for (const id of ids.slice(16, 22)) {
            await advance(80);
            h.deliver("roads", ref.generation, id);
        }
        await advance(19);
        expect(h.sent).toHaveLength(1);
        await advance(2);
        expect(partitions(1)).toEqual(ids.slice(22, 150));
    });

    it("refills a half-empty window on the next send tick, including installations before its acknowledgement", async () => {
        const {ref} = h.add("roads", ids);
        await advance(1);
        for (const id of ids.slice(0, 64)) h.deliver("roads", ref.generation, id);
        await advance(10);
        expect(h.sent).toHaveLength(1);
        h.ack(1);
        await advance(14);
        expect(partitions(1)).toEqual(ids.slice(64, 192));
    });

    it("accepts a whole fast burst and sends one withdrawal when the final window drains", async () => {
        const {ref} = h.add("roads", ids.slice(0, 238));
        await advance(1);
        h.ack(1);
        for (const id of ids.slice(0, 128)) h.deliver("roads", ref.generation, id);
        await advance(25);
        expect(partitions(1)).toEqual(ids.slice(128, 238));
        h.ack(2);
        for (const id of ids.slice(128, 237)) h.deliver("roads", ref.generation, id);
        await advance(1000);
        expect(h.sent).toHaveLength(2);
        h.deliver("roads", ref.generation, ids[237]);
        await advance(1);
        expect(partitions(2)).toEqual([]);
        h.ack(3);
        await advance(1000);
        expect(h.sent).toHaveLength(3);
    });

    it("replaces a pending quiet refill with the latest pan and keeps the remaining overlap", async () => {
        const {ref} = h.add("roads", ids);
        await advance(1);
        h.ack(1);
        for (const id of ids.slice(0, 16)) h.deliver("roads", ref.generation, id);
        ref.setCoverage({partitions: ids.slice(48).map(tilePartition)});
        await advance(10);
        ref.setCoverage({partitions: ids.slice(96).map(tilePartition)});
        await advance(14);
        expect(partitions(1)).toEqual(ids.slice(96, 224));
        h.ack(2);
        await advance(1000);
        expect(h.sent).toHaveLength(2);
    });

    it("uses the window that fits the byte budget to set the refill threshold", async () => {
        h.service.ngOnDestroy();
        h = windowHarness(128, {manual: false, groupBytes: 1000});
        const {ref} = h.add("roads", ids);
        await advance(1);
        h.ack(1);
        const first = partitions(0);
        expect(first.length).toBeGreaterThan(2);
        expect(first.length).toBeLessThan(32);
        const half = Math.ceil(first.length / 2);
        for (const id of first.slice(0, half)) h.deliver("roads", ref.generation, id);
        await advance(25);
        expect(partitions(1).slice(0, first.length - half)).toEqual(first.slice(half));
        expect(partitions(1).at(-1)).toBeGreaterThan(first.at(-1)!);
    });
});

describe("MapTileStreamService TTL expiry scheduling", () => {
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

    it("confirms cleanup only after the backend accepts the replacement", async () => {
        const service = serviceHarness();
        const internal = service as any;
        internal.scheduleUpdate = vi.fn();
        const synchronized = vi.fn();
        const callbacks = {onTile: vi.fn(), onRequestSynchronized: synchronized};
        service.createFilterSubscription({mapId: "Map", layerId: "Layer", channels: []},
            {partitions: [tilePartition(7)]}, callbacks, "first");
        service.createFilterSubscription({mapId: "Map", layerId: "Layer", channels: []},
            {partitions: []}, callbacks, "empty");
        const send = vi.fn().mockResolvedValue("sent");
        internal.tileStream = {nextWindow: {id: 1, maxPartitions: 1, groupBytes: 1024}, updateRequest: send};
        await internal.runUpdate();
        expect(send.mock.calls[0][0]).toMatchObject([{filterId: "first", partitions: [tilePartition(7)]}]);
        expect(synchronized).not.toHaveBeenCalled();
        internal.acknowledgeWindow(1);
        expect(synchronized).toHaveBeenCalledTimes(2);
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
        let nextId = 1;
        internal.tileStream = {get nextWindow() {return {id: nextId++, maxPartitions: 128, groupBytes: 4096};},
            updateRequest: updates};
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
        internal.acknowledgeWindow(1);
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
        await expect(service.loadFeatures([{mapTileKey: "Features:Map:Layer:1:0", featureId: "Feature.1"}], new AbortController().signal)).rejects.toBe(error);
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
