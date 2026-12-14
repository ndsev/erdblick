import {
    afterEach,
    describe,
    expect,
    it,
    vi
} from "vitest";
import {
    FilterSubscriptionRef,
    type FilterSubscriptionOwner,
    type FilterTileInstallResult,
    type TileSubsetDelivery
} from "../../../app/mapdata/filter-subscription.model";
import {FilterTileState} from "../../../app/mapdata/filter-tile-state.model";
import {
    objectPartition,
    partitionKey,
    tilePartition
} from "../../../app/mapdata/partition.model";

const tile = tilePartition;

function definition() {
    return {
        mapId: "Map",
        layerId: "Layer",
        channels: []
    };
}

function delivery(
    tileId: number,
    generation: number,
    overrides: Partial<TileSubsetDelivery> = {}
): TileSubsetDelivery {
    return {
        blob: new Uint8Array([tileId]),
        filterId: "styled",
        generation,
        mapId: "Map",
        layerId: "Layer",
        partition: tile(tileId),
        partitionKey: partitionKey(tile(tileId)),
        mapTileKey: `Features:Map:Layer:${tileId}`,
        stringPoolId: "source",
        conversionTimestampMs: null,
        ttlMs: null,
        dependencies: [],
        issues: [],
        info: {},
        numEntries: 0,
        geometryVertexCount: 0,
        glbAttachmentName: "",
        receivedAt: 0,
        ...overrides
    };
}

function acceptedInstall(valueVersion = 1) {
    return vi.fn(() => ({
        status: "accepted",
        valueVersion
    } as const));
}

describe("FilterSubscriptionRef", () => {
    afterEach(() => vi.restoreAllMocks());

    it("refreshes viewport-dependent local decorations without changing object coverage", () => {
        const owner={updateFilterSubscription:vi.fn(),releaseFilterSubscription:vi.fn()};
        const partitions=[objectPartition('0')];
        const drawingViewport={west:0,south:0,width:1,height:1,camPosLon:0,camPosLat:0,metersPerPixel:10,measurementBasis:'ground' as const};
        const ref=new FilterSubscriptionRef(owner,'local',definition(),{partitions,drawingViewport},{onTile:acceptedInstall()});
        ref.setCoverage({partitions,drawingViewport:{...drawingViewport}});
        expect(ref.generation).toBe(1);expect(owner.updateFilterSubscription).not.toHaveBeenCalled();
        ref.setCoverage({partitions,drawingViewport:{...drawingViewport,west:40,metersPerPixel:1}});
        expect(ref.generation).toBe(2);
        expect(ref.requestJson()).toMatchObject({partitions,drawingViewport:{west:40,metersPerPixel:1}});
        expect(owner.updateFilterSubscription).toHaveBeenCalledWith(ref,true);
    });

    it("projects only pending outputs while keeping priorities and roots aligned", () => {
        const updateFilterSubscription = vi.fn();
        const onTile = acceptedInstall();
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription,
                releaseFilterSubscription: vi.fn()
            },
            "styled",
            definition(),
            {
                partitions: [tile(1), tile(2), tile(3)],
                priorityPartitions: [tile(3), tile(2), tile(1)],
                roots: [
                    {partition: tile(2), featureId: "two"},
                    {partition: tile(1), featureId: "one"}
                ]
            },
            {onTile}
        );

        expect(ref.accept(delivery(2, ref.generation))).toBe("accepted");

        expect(ref.requestJson()).toMatchObject({
            generation: 1,
            partitions: [tile(1), tile(3)],
            priorityPartitions: [tile(3), tile(1)],
            roots: [{partition: tile(1), featureId: "one"}]
        });
        expect(updateFilterSubscription).toHaveBeenCalledWith(ref, false);
    });

    it("keeps generation while transmitting tile and priority reordering", () => {
        const owner: FilterSubscriptionOwner = {
            updateFilterSubscription: vi.fn(),
            releaseFilterSubscription: vi.fn()
        };
        const ref = new FilterSubscriptionRef(
            owner,
            "styled",
            definition(),
            {partitions: [tile(1), tile(2)], priorityPartitions: [tile(1)]},
            {onTile: acceptedInstall()}
        );

        ref.setCoverage({partitions: [tile(2), tile(1)], priorityPartitions: [tile(2)]});

        expect(ref.generation).toBe(1);
        expect(owner.updateFilterSubscription).toHaveBeenCalledWith(ref, true);
        expect(ref.requestJson()).toMatchObject({
            generation: 1,
            partitions: [tile(2), tile(1)],
            priorityPartitions: [tile(2)]
        });
    });

    it("does not resubmit structurally equal ordered coverage", () => {
        const owner: FilterSubscriptionOwner = {
            updateFilterSubscription: vi.fn(),
            releaseFilterSubscription: vi.fn()
        };
        const coverage = {
            partitions: [tile(1), tile(2)],
            priorityPartitions: [tile(2)],
            roots: [{
                partition: tile(1),
                typeId: "Lane",
                featureId: ["Lane", 1, 42]
            }]
        };
        const ref = new FilterSubscriptionRef(
            owner,
            "styled",
            definition(),
            coverage,
            {onTile: acceptedInstall()}
        );

        ref.setCoverage(structuredClone(coverage));

        expect(owner.updateFilterSubscription).not.toHaveBeenCalled();
        expect(ref.generation).toBe(1);
    });

    it("advances generation when exact relation roots change", () => {
        const owner: FilterSubscriptionOwner = {
            updateFilterSubscription: vi.fn(),
            releaseFilterSubscription: vi.fn()
        };
        const ref = new FilterSubscriptionRef(
            owner,
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile: acceptedInstall()}
        );

        ref.setCoverage({
            partitions: [tile(1)],
            roots: [{
                partition: tile(1),
                typeId: "Lane",
                featureId: "Lane.1.42"
            }]
        });

        expect(ref.generation).toBe(2);
        expect(owner.updateFilterSubscription).toHaveBeenCalledWith(ref, true);
    });

    it("refreshes unchanged demand and benignly rejects the old generation", () => {
        const onTile = acceptedInstall();
        const owner: FilterSubscriptionOwner = {
            updateFilterSubscription: vi.fn(),
            releaseFilterSubscription: vi.fn()
        };
        const ref = new FilterSubscriptionRef(
            owner,
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile}
        );
        const oldDelivery = delivery(1, ref.generation);

        ref.refresh();

        expect(ref.generation).toBe(2);
        expect(ref.accept(oldDelivery)).toBe("benign-rejection");
        expect(ref.accept(delivery(1, ref.generation))).toBe("accepted");
        expect(onTile).toHaveBeenCalledOnce();
    });

    it("rejects withdrawn work without invoking installation", () => {
        const onTile = acceptedInstall();
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription: vi.fn(),
                releaseFilterSubscription: vi.fn()
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile}
        );

        expect(ref.accept(delivery(2, ref.generation))).toBe(
            "benign-rejection"
        );
        expect(onTile).not.toHaveBeenCalled();
    });

    it("does not acknowledge a semantically superseded value", () => {
        const updateFilterSubscription = vi.fn();
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription,
                releaseFilterSubscription: vi.fn()
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile: vi.fn(() => ({status: "superseded"} as const))}
        );

        expect(ref.accept(delivery(1, ref.generation))).toBe(
            "benign-rejection"
        );
        expect(ref.requestJson()).toMatchObject({partitions: [tile(1)]});
        expect(updateFilterSubscription).not.toHaveBeenCalled();
    });

    it("propagates current installation failures and leaves the output pending", () => {
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription: vi.fn(),
                releaseFilterSubscription: vi.fn()
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile: () => {
                throw new Error("immutable bytes rejected");
            }}
        );

        expect(() => ref.accept(delivery(1, ref.generation))).toThrow(
            "immutable bytes rejected"
        );
        expect(ref.requestJson()).toMatchObject({partitions: [tile(1)]});
    });

    it("expires only the accepted value incarnation and re-adds ordinary pending work", () => {
        vi.spyOn(Date, "now").mockReturnValue(1_000);
        const updateFilterSubscription = vi.fn();
        const updateFilterPartitionExpiry = vi.fn();
        const onPartitionsPending = vi.fn();
        const onTile = acceptedInstall(7);
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription,
                releaseFilterSubscription: vi.fn(),
                updateFilterPartitionExpiry
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile, onPartitionsPending}
        );

        expect(ref.accept(delivery(1, ref.generation, {
            conversionTimestampMs: 1_000,
            ttlMs: 100
        }))).toBe("accepted");
        expect(ref.requestJson()).toMatchObject({partitions: []});
        expect(updateFilterPartitionExpiry).toHaveBeenCalledWith(
            ref,
            tile(1),
            7,
            1_100
        );

        updateFilterSubscription.mockClear();
        ref.expirePartitions([{partitionKey: "tile:1", valueVersion: 6}]);
        expect(updateFilterSubscription).not.toHaveBeenCalled();

        ref.expirePartitions([{partitionKey: "tile:1", valueVersion: 7}]);
        expect(ref.requestJson()).toMatchObject({partitions: [tile(1)]});
        expect(onPartitionsPending).toHaveBeenCalledWith([tile(1)], ref.generation);
        expect(updateFilterSubscription).toHaveBeenCalledWith(ref, true);
    });

    it("keeps new-generation demand when an install observer synchronously refreshes the filter", () => {
        const owner = {updateFilterSubscription: vi.fn(), releaseFilterSubscription: vi.fn(), updateFilterPartitionExpiry: vi.fn()};
        const ref = new FilterSubscriptionRef(owner, "styled", definition(), {partitions: [tile(1)]}, {
            onTile: () => {
                ref.refresh();
                return {status: "accepted", valueVersion: 1};
            }
        });
        expect(ref.accept(delivery(1, 1))).toBe("benign-rejection");
        expect(ref.generation).toBe(2);
        expect(ref.pendingPartitionCount).toBe(1);
        expect(owner.updateFilterPartitionExpiry).not.toHaveBeenCalled();
    });

    it("gives other pending work a turn ahead of a priority partition that arrived already expired", () => {
        const owner = {updateFilterSubscription: vi.fn(), releaseFilterSubscription: vi.fn()};
        const ref = new FilterSubscriptionRef(owner, "styled", definition(),
            {partitions: [tile(1), tile(2)], priorityPartitions: [tile(1)]}, {onTile: acceptedInstall()});
        expect([...ref.pendingOutputs()]).toEqual([tile(1), tile(2)]);
        const original = ref.pendingToken("tile:1");
        ref.accept(delivery(1, 1, {conversionTimestampMs: 1, ttlMs: 1}));
        expect(ref.pendingToken("tile:1")).not.toBe(original);
        expect([...ref.pendingOutputs()]).toEqual([tile(2), tile(1)]);
    });

    it("keeps an already-expired accepted value pending and forces reconciliation", () => {
        vi.spyOn(Date, "now").mockReturnValue(2_000);
        const updateFilterSubscription = vi.fn();
        const updateFilterPartitionExpiry = vi.fn();
        const cancelFilterPartitionExpiries = vi.fn();
        const onTile = acceptedInstall(3);
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription,
                releaseFilterSubscription: vi.fn(),
                updateFilterPartitionExpiry,
                cancelFilterPartitionExpiries
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile}
        );

        expect(ref.accept(delivery(1, ref.generation, {
            conversionTimestampMs: 1_000,
            ttlMs: 100
        }))).toBe("accepted");

        expect(onTile).toHaveBeenCalledWith(expect.anything(), true);
        expect(ref.requestJson()).toMatchObject({partitions: [tile(1)]});
        expect(cancelFilterPartitionExpiries).toHaveBeenCalledWith(
            ref,
            [tile(1)]
        );
        expect(updateFilterPartitionExpiry).not.toHaveBeenCalled();
        expect(updateFilterSubscription).toHaveBeenCalledWith(ref, true);
    });

    it("defers expiry while suspended and restores it as pending on resume", () => {
        vi.spyOn(Date, "now").mockReturnValue(1_000);
        const updateFilterSubscription = vi.fn();
        const onPartitionsPending = vi.fn();
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription,
                releaseFilterSubscription: vi.fn(),
                updateFilterPartitionExpiry: vi.fn()
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {onTile: acceptedInstall(4), onPartitionsPending}
        );
        ref.accept(delivery(1, ref.generation, {
            conversionTimestampMs: 1_000,
            ttlMs: 100
        }));
        ref.suspend();
        updateFilterSubscription.mockClear();

        ref.expirePartitions([{partitionKey: "tile:1", valueVersion: 4}]);
        expect(onPartitionsPending).not.toHaveBeenCalled();
        expect(updateFilterSubscription).not.toHaveBeenCalled();

        ref.resume();
        expect(ref.requestJson()).toMatchObject({partitions: [tile(1)]});
        expect(onPartitionsPending).toHaveBeenCalledWith([tile(1)], ref.generation);
        expect(updateFilterSubscription).toHaveBeenCalledWith(ref, true);
    });

    it("settles a returning tile when the renderer still holds its unexpired value", () => {
        const state = new FilterTileState("Map", "Layer", tile(1), "Features:Map:Layer:1", 1);
        const ref = new FilterSubscriptionRef(
            {updateFilterSubscription: vi.fn(), releaseFilterSubscription: vi.fn()},
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {
                onTile: (value, remainsPending): FilterTileInstallResult =>
                    state.install(value, remainsPending)
                        ? {status: "accepted", valueVersion: state.valueVersion}
                        : {status: "superseded"}
            }
        );
        const first = delivery(1, 1);
        expect(ref.accept(first)).toBe("accepted");
        ref.setCoverage({partitions: []});
        ref.setCoverage({partitions: [tile(1)]});
        state.markPending(ref.generation);
        expect(ref.pendingPartitionCount).toBe(1);

        expect(ref.accept(delivery(1, 1))).toBe("accepted");
        expect(ref.pendingPartitionCount).toBe(0);
        expect(state.backendPending).toBe(false);
        expect(state.subsetBlob).toBe(first.blob);
        expect(state.valueVersion).toBe(1);
        expect(ref.accept(delivery(1, 1))).toBe("benign-rejection");
    });

    it("retains the freshest concurrent refresh value in either arrival order", () => {
        vi.spyOn(Date, "now").mockReturnValue(1_000);

        const runOrder = (deadlines: number[]) => {
            const state = new FilterTileState(
                "Map",
                "Layer",
                tile(1),
                "Features:Map:Layer:1",
                1
            );
            state.install(delivery(1, 1, {
                conversionTimestampMs: 0,
                ttlMs: 800
            }));
            state.markPending(1);
            const ref = new FilterSubscriptionRef(
                {
                    updateFilterSubscription: vi.fn(),
                    releaseFilterSubscription: vi.fn(),
                    updateFilterPartitionExpiry: vi.fn(),
                    cancelFilterPartitionExpiries: vi.fn()
                },
                "styled",
                definition(),
                {partitions: [tile(1)]},
                {
                    onTile: (value, remainsPending): FilterTileInstallResult =>
                        state.install(value, remainsPending)
                            ? {
                                status: "accepted",
                                valueVersion: state.valueVersion
                            }
                            : {status: "superseded"}
                }
            );
            const admissions = deadlines.map(deadline => ref.accept(
                delivery(1, 1, {
                    conversionTimestampMs: 0,
                    ttlMs: deadline
                })
            ));
            return {state, ref, admissions};
        };

        const freshFirst = runOrder([1_200, 900]);
        expect(freshFirst.state.expiresAtMs).toBe(1_200);
        expect(freshFirst.admissions).toEqual([
            "accepted",
            "benign-rejection"
        ]);
        expect(freshFirst.ref.requestJson()).toMatchObject({partitions: []});

        const staleFirst = runOrder([900, 1_200]);
        expect(staleFirst.state.expiresAtMs).toBe(1_200);
        expect(staleFirst.admissions).toEqual(["accepted", "accepted"]);
        expect(staleFirst.ref.requestJson()).toMatchObject({partitions: []});
    });

    it("notifies its consumer only while active transport state is synchronized", () => {
        const onRequestSynchronized = vi.fn();
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription: vi.fn(),
                releaseFilterSubscription: vi.fn()
            },
            "styled",
            definition(),
            {partitions: [tile(1)]},
            {
                onTile: acceptedInstall(),
                onRequestSynchronized
            }
        );

        ref.notifyRequestSynchronized();
        ref.suspend();
        ref.notifyRequestSynchronized();

        expect(onRequestSynchronized).toHaveBeenCalledOnce();
    });

    it("serializes and admits lossless object partitions", () => {
        const partition = objectPartition("18446744073709551615");
        const ref = new FilterSubscriptionRef(
            {
                updateFilterSubscription: vi.fn(),
                releaseFilterSubscription: vi.fn()
            },
            "objects",
            definition(),
            {partitions: [partition]},
            {onTile: acceptedInstall()}
        );

        expect(ref.requestJson()).toMatchObject({
            partitions: [{
                kind: "object",
                id: "18446744073709551615"
            }]
        });
        expect(ref.accept({
            ...delivery(1, ref.generation),
            partition,
            partitionKey: partitionKey(partition),
            mapTileKey:
                "Features:Map:Layer:object/18446744073709551615"
        })).toBe("accepted");
        expect(ref.pendingPartitionCount).toBe(0);
    });
});

describe("spatial exclusion status", () => {
    it("settles exclusions without a payload or TTL and ignores predecessor generations", () => {
        const cancelFilterPartitionExpiries = vi.fn();
        const ref = new FilterSubscriptionRef({updateFilterSubscription: vi.fn(), releaseFilterSubscription: vi.fn(),
            cancelFilterPartitionExpiries}, "extent", definition(),
            {partitions: [tile(1), tile(2)]}, {onTile: acceptedInstall()});
        ref.acceptStatus({type:"mapget.filter.status",mapId:"Map",layerId:"Layer",filterId:"extent",generation:0,state:"Success",excludedPartitions:[{kind:"tile",id:1}]});
        expect(ref.isPending(tile(1))).toBe(true);
        ref.acceptStatus({type:"mapget.filter.status",mapId:"Map",layerId:"Layer",filterId:"extent",generation:1,state:"Success",excludedPartitions:[{kind:"tile",id:1}]});
        expect(ref.isPending(tile(1))).toBe(false); expect(ref.isPending(tile(2))).toBe(true);
        expect(cancelFilterPartitionExpiries).toHaveBeenCalled();
        ref.release();
    });
});
