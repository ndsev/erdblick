import {spatialPolicyHarness} from "../../support/spatial-policy";
import {Subject} from "rxjs";
import {
    describe,
    expect,
    it,
    vi
} from "vitest";
import {FilterTileState} from "../../../app/mapdata/filter-tile-state.model";
import {StyledMapgetLayer} from "../../../app/mapdata/styled-mapget-layer.presentation";
import {partitionKey, tilePartition} from "../../../app/mapdata/partition.model";

describe("StyledMapgetLayer presentation refs", () => {
    it.each(["", "survey"])("installs point highlights only for the requested source and partition: %j", sourceId => {
        const key = "Features:map:layer:42";
        const state = {mapTileKey: key, install: vi.fn(() => true), valueVersion: 1};
        const layer = Object.assign(Object.create(StyledMapgetLayer.prototype), {
            pointSourceId: sourceId, filterRef: {generation: 1},
            tileStates: new Map([["tile", state]]), events: new Subject()
        });
        const deliver = (sourceTileKey: string, deliveredSource: string) => layer.acceptTile({
            generation: 1, partitionKey: "tile",
            dependencies: [{sourceTileKey, sourceId: deliveredSource}]
        }, false);
        expect(deliver(key, "other")).toEqual({status: "superseded"});
        expect(deliver("Features:map:layer:43", sourceId)).toEqual({status: "superseded"});
        expect(state.install).not.toHaveBeenCalled();
        expect(deliver(key, sourceId)).toEqual({status: "accepted", valueVersion: 1});
        expect(state.install).toHaveBeenCalledOnce();
    });

    it("publishes one removal event for a complete coverage delta", () => {
        const layer = Object.create(StyledMapgetLayer.prototype) as any;
        const first = new FilterTileState(
            "map", "layer", tilePartition(41), "map/layer/41", 1
        );
        const second = new FilterTileState(
            "map", "layer", tilePartition(42), "map/layer/42", 1
        );
        layer.disposed = false;
        layer.mapInfo = spatialPolicyHarness();
        layer.identity = {viewIndex: 0};
        layer.requestContext = spatialPolicyHarness().spatialRequestContext();
        layer.mapgetLayer = {mapId: "map", layerId: "layer"};
        layer.coverage = {
            partitions: [tilePartition(41), tilePartition(42)]
        };
        layer.coverageVersionValue = 0;
        layer.tileStates = new Map([
            [partitionKey(first.partition), first],
            [partitionKey(second.partition), second]
        ]);
        layer.retiredTileStates = new Map();
        layer.tileStatePresentationRefs = new Map();
        layer.events = new Subject();
        layer.filterRef = {
            generation: 1,
            suspended: false,
            setCoverage: vi.fn()
        };
        const events: unknown[] = [];
        layer.events.subscribe((event: unknown) => events.push(event));

        layer.setCoverage([]);

        expect(events).toEqual([{
            type: "tiles-removed",
            states: [first, second]
        }]);
        expect(layer.retiredTileStates).toEqual(new Map([
            [partitionKey(first.partition), first],
            [partitionKey(second.partition), second]
        ]));
    });

    it("keeps a retired subset until the final presentation ref is released", () => {
        const layer = Object.create(StyledMapgetLayer.prototype) as any;
        layer.disposed = false;
        layer.retiredTileStates = new Map();
        layer.tileStatePresentationRefs = new Map();

        const state = new FilterTileState(
            "map",
            "layer",
            tilePartition(42),
            "map/layer/42",
            1
        );
        state.subsetBlob = new Uint8Array([1, 2, 3]);

        layer.retainTileState(state);
        layer.retainTileState(state);
        layer.retiredTileStates.set(state.partitionKey, state);
        layer.disposeRetiredTileStates();

        expect(state.subsetBlob).not.toBeNull();
        layer.releaseTileState(state);
        expect(state.subsetBlob).not.toBeNull();
        layer.releaseTileState(state);
        expect(state.subsetBlob).toBeNull();
        expect(layer.retiredTileStates.size).toBe(0);
    });

    it("keeps an admitted subset on unrelated catalog changes and removes it when its own output is excluded", () => {
        const context = spatialPolicyHarness().spatialRequestContext();
        const permitsSpatialTile = vi.fn<(_map: string, _layer: string, id: number) => boolean>(() => true);
        const old = new FilterTileState("map", "layer", tilePartition(131073), "Features:map:layer:131073", 1);
        old.subsetBlob = new Uint8Array([1]);
        const layer = Object.assign(Object.create(StyledMapgetLayer.prototype), {
            disposed: false, identity: {viewIndex: 0}, requestContext: context,
            mapInfo: {spatialRequestContext: () => ({...context, revision: "new catalog"}), permitsSpatialTile},
            mapgetLayer: {mapId: "map", layerId: "layer"},
            filterPlan: {channels: []}, options: {}, events: new Subject(),
            coverage: {partitions: [tilePartition(131073)]}, coverageVersionValue: 0,
            tileStates: new Map([[old.partitionKey, old]]), retiredTileStates: new Map(),
            tileStatePresentationRefs: new Map(),
            filterRef: {generation: 2, setCoverage: vi.fn(), isPending: () => false}
        }) as StyledMapgetLayer;
        layer.retainTileState(old);
        layer.setPartitionCoverage([tilePartition(131073)]);
        expect(layer.tileStates.get(old.partitionKey)).toBe(old);
        expect(layer.filterRef.setCoverage).not.toHaveBeenCalled();
        permitsSpatialTile.mockReturnValue(false);
        layer.setPartitionCoverage([tilePartition(131073)]);
        expect(layer.tileStates.has(old.partitionKey)).toBe(false);
        expect(layer.filterRef.setCoverage).toHaveBeenCalledWith({partitions: []});
        // An admitted neighbour cannot substitute for the only requested feature root.
        const neighbour = tilePartition(131074);
        permitsSpatialTile.mockImplementation((_map, _layer, id) => id === neighbour.id);
        layer.setPartitionCoverage([old.partition, neighbour], [neighbour], [
            {partition: old.partition, featureId: "Road.1"}
        ]);
        expect(layer.tileStates.size).toBe(0);
        expect(layer.filterRef.setCoverage).toHaveBeenCalledTimes(1);
        expect(old.subsetBlob).not.toBeNull();
        layer.releaseTileState(old);
        expect(old.subsetBlob).toBeNull();
    });

    it("gives overlapping presentations independently releasable attachment refs", () => {
        const first = {key: "first"};
        const second = {key: "second"};
        const retainTileAttachment = vi.fn()
            .mockReturnValueOnce(first)
            .mockReturnValueOnce(second);
        const layer = Object.create(StyledMapgetLayer.prototype) as any;
        layer.disposed = false;
        layer.mapgetLayer = {
            sourceId: "source",
            mapId: "map",
            layerId: "layer"
        };
        layer.tileStream = {retainTileAttachment};
        const state = new FilterTileState(
            "map",
            "layer",
            tilePartition(42),
            "map/layer/42",
            1
        );

        expect(layer.retainAttachment(state, "mesh.glb")).toBe(first);
        expect(layer.retainAttachment(state, "mesh.glb")).toBe(second);
        expect(retainTileAttachment).toHaveBeenCalledTimes(2);
        expect(retainTileAttachment).toHaveBeenLastCalledWith({
            sourceId: "source",
            mapId: "map",
            layerId: "layer",
            partition: tilePartition(42),
            name: "mesh.glb",
            incarnation: 0
        });
    });
});

describe("StyledMapgetLayer material changes", () => {
    it("changes render identity without a filter refresh and rejects changed channels", () => {
        const layer = Object.create(StyledMapgetLayer.prototype) as any;
        layer.disposed = false;
        layer.filterPlan = {valid: true, channels: [{id: "results", query: "true"}], issues: []};
        layer.filterRef = {generation: 7, refresh: vi.fn()};
        layer.events = new Subject();
        layer.tileStates = new Map([["tile", {}]]);
        const changed = vi.fn();
        layer.events.subscribe(changed);
        const style = {source: "new palette", sourceRef: {sourceHash: "new"}};
        expect(layer.updateStyle(style, structuredClone(layer.filterPlan))).toBe(true);
        expect(layer.renderStyleKey).toBe("new:11");
        expect(layer.filterRef.generation).toBe(7);
        expect(layer.filterRef.refresh).not.toHaveBeenCalled();
        expect(layer.tileStates.size).toBe(1);
        expect(changed).toHaveBeenCalledWith({type: "style-changed"});
        expect(layer.updateStyle({source: "rejected"}, {...layer.filterPlan, channels: []})).toBe(false);
        expect(layer.style).toBe(style);
    });
});
