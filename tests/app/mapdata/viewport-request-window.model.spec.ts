import {describe, expect, it, vi} from "vitest";
import {FilterSubscriptionRef, type FilterSubscriptionCoverage} from "../../../app/mapdata/filter-subscription.model";
import {ViewportRequestWindow, type ViewportWindowSnapshot} from "../../../app/mapdata/viewport-request-window.model";
import {objectPartition, tilePartition as tile} from "../../../app/mapdata/partition.model";
import {jsonBytes, outputIdentityBytes} from "../../../app/mapdata/map-tile-stream.protocol";

function subscription(filterId: string, coverage: FilterSubscriptionCoverage, mapId = "Map") {
    return new FilterSubscriptionRef({updateFilterSubscription: vi.fn(), releaseFilterSubscription: vi.fn()},
        filterId, {mapId, layerId: "Lane", channels: []}, coverage,
        {onTile: vi.fn(), onPartitionsFailed: vi.fn()});
}

function projected(window: ViewportWindowSnapshot) {
    return window.groups.map(group => group.ref.requestJson([...group.outputs.values()].map(item => item.partition)));
}

function installWindow(planner: ViewportRequestWindow, snapshot: ViewportWindowSnapshot, id: number) {
    planner.offered = {id, snapshot};
    planner.acknowledge(id);
}

describe("ViewportRequestWindow", () => {
    it("keeps the large backlog local, retaining overlaps while rotating newly free slots", () => {
        const planner = new ViewportRequestWindow();
        const large = subscription("large", {partitions: Array.from({length: 50_000}, (_, i) => tile(i))});
        const small = subscription("small", {partitions: [tile(4), tile(5)]});
        const late = subscription("late", {partitions: [tile(7)]});
        const projection = vi.spyOn(large, "requestJson");
        const first = planner.select([large, small], 3, 4096);
        expect(projected(first)).toMatchObject([
            {filterId: "large", partitions: [tile(0), tile(1)]}, {filterId: "small", partitions: [tile(4)]}]);
        expect(projection.mock.calls.every(([outputs]) => !!outputs && outputs.length <= 3)).toBe(true);
        installWindow(planner, first, 1);
        large.failPending([first.groups[0].outputs.get("tile:0")!], "terminal");
        const second = planner.select([large, small, late], 3, 4096);
        expect(projected(second)).toMatchObject([
            {filterId: "large", partitions: [tile(1)]}, {filterId: "small", partitions: [tile(4), tile(5)]}]);
        installWindow(planner, second, 2);
        small.setCoverage({partitions: [tile(5), tile(6)]});
        const third = planner.select([large, small, late], 3, 4096);
        expect(projected(third)).toMatchObject([
            {filterId: "large", partitions: [tile(1)]}, {filterId: "small", partitions: [tile(5)]},
            {filterId: "late", partitions: [tile(7)]}]);
        late.suspend();
        large.release();
        expect(projected(planner.select([small], 3, 4096))).toMatchObject([
            {filterId: "small", partitions: [tile(5), tile(6)]}]);
    });

    it("obeys exact UTF-8 bytes, priorities, repeated roots and distinct uint64 object identities", () => {
        const p = objectPartition("18446744073709551615");
        const q = objectPartition("9007199254740993");
        const roots = [{partition: p, featureId: "山"}, {partition: q, featureId: ["Lane", 42]},
            {partition: p, typeId: "路", featureId: "二"}];
        const ref = subscription("🗺", {partitions: [q, p, tile(-1)], priorityPartitions: [p, q], roots});
        const planner = new ViewportRequestWindow();
        const first = projected(planner.select([ref], 1, 2000))[0];
        expect(first).toMatchObject({partitions: [p], roots: [roots[0], roots[2]], priorityPartitions: [p]});
        const expected = ref.requestJson([q, p]);
        const exact = jsonBytes(expected) + outputIdentityBytes(expected);
        expect(projected(planner.select([ref], 3, exact))).toEqual([expected]);
        expect(projected(planner.select([ref], 3, exact - 1))).toEqual([first]);
        const failed = vi.spyOn(ref, "failPending");
        const oversizedRoots = [{partition: p, featureId: "山".repeat(2000)}];
        ref.setCoverage({partitions: [p, q], priorityPartitions: [p], roots: oversizedRoots});
        expect(projected(planner.select([ref], 2, 1024))).toMatchObject([{partitions: [q]}]);
        expect(failed).toHaveBeenCalledOnce();
        planner.select([ref], 2, 1024);
        expect(failed).toHaveBeenCalledOnce();
    });

    it("keeps a byte-heavy group eligible until its predecessors drain", () => {
        const planner = new ViewportRequestWindow();
        const a = subscription("a", {partitions: [tile(1), tile(2), tile(3)]});
        const b = subscription("b", {partitions: [tile(1)]}, "長".repeat(100));
        const first = planner.select([a, b], 4, jsonBytes(b.requestJson([tile(1)])) + 3);
        expect(projected(first)).toMatchObject([{filterId: "a", partitions: [tile(1)]}]);
        installWindow(planner, first, 1);
        a.failPending([...first.groups[0].outputs.values()], "terminal");
        expect(projected(planner.select([a, b], 4, jsonBytes(b.requestJson([tile(1)])) + 3)))
            .toMatchObject([{filterId: "b", partitions: [tile(1)]}]);
    });

    it("expires oversize definitions once, keeps the rejected snapshot active and ignores superseded tokens", () => {
        const planner = new ViewportRequestWindow();
        const bad = subscription("wide", {partitions: [tile(1), tile(2)]}, "x".repeat(1500));
        const ref = subscription("good", {partitions: [tile(1), tile(2)]});
        const failed = vi.spyOn(bad, "failAllPending");
        const first = planner.select([bad, ref], 1, 500);
        expect(failed).toHaveBeenCalledOnce();
        expect(bad.pendingPartitionCount).toBe(0);
        installWindow(planner, first, 1);
        const old = first.groups[0].outputs.get("tile:1")!;
        planner.offered = {id: 2, snapshot: planner.select([ref], 2, 500)};
        expect(planner.reject(1)).toBeUndefined();
        expect(planner.reject(2)?.count).toBe(2);
        expect(planner.applied?.id).toBe(1);
        expect(planner.contains(ref, "tile:1", old.token)).toBe(true);
        ref.setCoverage({partitions: [tile(2)]});
        ref.setCoverage({partitions: [tile(2), tile(1)]});
        ref.failPending([old], "late");
        expect(ref.pendingPartitionCount).toBe(2);
        expect(planner.contains(ref, "tile:1", ref.pendingToken("tile:1")!)).toBe(false);
    });
});
