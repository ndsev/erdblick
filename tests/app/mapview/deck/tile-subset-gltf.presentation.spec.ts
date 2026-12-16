import "@angular/compiler";
import {
    beforeEach,
    describe,
    expect,
    it,
    vi
} from "vitest";

import {coreLib} from "../../../../app/integrations/wasm.adapter";
import {TileSubsetGltfPresentation} from
    "../../../../app/mapview/deck/tile-subset-gltf.presentation";

function fixture() {
    const attachmentRef: any = {
        key: "provider/mesh.glb/1",
        state: "pending",
        ready: Promise.resolve({
            bytes: new Uint8Array([1, 2, 3]),
            etag: null,
            mimeType: "model/gltf-binary"
        }),
        release: vi.fn(() => {
            attachmentRef.state = "released";
        })
    };
    const owner = {
        ownerId: "owner",
        styleOrder: 7,
        highlightMode: coreLib.HighlightMode.NO_HIGHLIGHT,
        retainAttachment: vi.fn(() => attachmentRef)
    };
    const state = {
        tileId: 545666604,
        mapTileKey: "Features:Island-3D:Display3D:545666604"
    };
    const result = {
        gltfPlacement: {origin: [13, 52, 7], nodeSelection: "subtree", metersPerUnit: null},
        glbAttachmentName: "display3d-545666604.glb",
        gltfNodes: {
            nodeIndices: new Uint32Array([4]),
            featureAddresses: new Uint32Array([9]),
            colors: new Uint8Array([10, 20, 30, 255]),
            depthTests: new Uint8Array([1])
        },
        gltfPickProxies: {
            nodeIndices: new Uint32Array([4]),
            featureAddresses: new Uint32Array([9]),
            startIndices: new Uint32Array([0, 3]),
            positions: new Float32Array(9)
        }
    };
    const asset = {
        cacheKey: `${state.mapTileKey}:${result.glbAttachmentName}`,
        attachmentName: result.glbAttachmentName,
        byteLength: 3,
        sceneCount: 1,
        modelNodeCount: 1,
        nodeRootCount: 1,
        processedGltf: {},
        destroy: vi.fn()
    };
    const assetRef: any = {
        source: null,
        ready: Promise.resolve(asset),
        released: false,
        release: vi.fn(() => {
            assetRef.released = true;
        })
    };
    const assetStore = {
        retain: vi.fn((source) => {
            assetRef.source = source;
            return assetRef;
        })
    };
    const presentation = new TileSubsetGltfPresentation(
        owner as any,
        state as any,
        assetStore as any
    );
    return {
        attachmentRef,
        owner,
        state,
        result,
        asset,
        assetRef,
        assetStore,
        presentation
    };
}

describe("TileSubsetGltfPresentation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("does not retain an attachment before a Deck device exists", async () => {
        const {owner, result, presentation} = fixture();

        expect(await presentation.prepare(
            result as any,
            null
        )).toBeNull();
        expect(owner.retainAttachment).not.toHaveBeenCalled();
    });

    it("owns and discards the attachment ref together with its parsed asset", async () => {
        const {
            attachmentRef,
            owner,
            result,
            assetRef,
            assetStore,
            presentation
        } = fixture();
        const device = {};

        const prepared = await presentation.prepare(
            result as any,
            device as any
        );

        expect(owner.retainAttachment).toHaveBeenCalledWith(
            expect.objectContaining({tileId: 545666604}),
            "display3d-545666604.glb"
        );
        expect(prepared?.attachmentRef).toBe(attachmentRef);
        expect(assetStore.retain).toHaveBeenCalledWith(expect.objectContaining({cacheKey: attachmentRef.key}));
        expect(prepared?.placement.origin).toEqual([13, 52, 7]);
        presentation.discard(prepared);
        expect(assetRef.release).toHaveBeenCalledOnce();
        expect(attachmentRef.release).toHaveBeenCalledOnce();
    });

    it("releases an in-flight attachment when its presentation is destroyed", async () => {
        const {
            attachmentRef,
            result,
            asset,
            assetRef,
            presentation
        } = fixture();
        let finish!: (value: typeof asset) => void;
        assetRef.ready = new Promise(resolve => {
            finish = resolve;
        });

        const preparing = presentation.prepare(
            result as any,
            {} as any
        );
        presentation.destroy(null);

        expect(attachmentRef.release).toHaveBeenCalledOnce();
        finish(asset);
        expect(await preparing).toBeNull();
        expect(assetRef.release).toHaveBeenCalledOnce();
    });

    it("publishes and tears down base nodes, proxies and the exact ref", async () => {
        const {
            attachmentRef,
            result,
            assetRef,
            presentation
        } = fixture();
        const device = {};
        const prepared = await presentation.prepare(
            result as any,
            device as any
        );
        const registry = {
            upsertShared: vi.fn(),
            removeShared: vi.fn()
        };

        const source = presentation.install(
            registry as any,
            result as any,
            [13, 52, 0],
            null,
            vi.fn(),
            {pickable: true, drillPickEligible: true},
            prepared
        );

        expect(source?.data).toEqual([expect.objectContaining({
            nodeIndex: 4,
            featureAddress: 9,
            depthTest: true,
            flatTint: false
        })]);
        expect(registry.upsertShared).toHaveBeenCalledTimes(2);
        const [mesh, proxy] = registry.upsertShared.mock.calls.map(([key, ownerId, contribution, create]) =>
            create(key, new Map([[ownerId, contribution]])).layer.props);
        expect(mesh).toMatchObject({
            pickable: true, navigationAnchorEligible: true, markerAnchorEligible: true, hoverIdentityEligible: false
        });
        expect(proxy).toMatchObject({pickable: true, drillPickEligible: true, hoverIdentityEligible: true});
        expect(proxy.navigationAnchorEligible).toBeFalsy();
        expect(proxy.markerAnchorEligible).toBeFalsy();

        presentation.destroy(registry as any);

        expect(registry.removeShared).toHaveBeenCalledTimes(2);
        expect(assetRef.release).toHaveBeenCalledOnce();
        expect(attachmentRef.release).toHaveBeenCalledOnce();
    });

    it("separates placed meshes across revisions while preserving each proxy's map origin", async () => {
        const {presentation, result, assetStore} = fixture();
        const registry = {upsertShared: vi.fn(), removeShared: vi.fn()};
        const proxyOrigin: [number, number, number] = [10, 51, 0];
        const install = async (longitude: number, unit: number) => {
            const bridge = {...result, gltfPlacement: {
                origin: [longitude, 52, -12.5], nodeSelection: "mesh", metersPerUnit: unit
            }};
            const prepared = await presentation.prepare(bridge as any, {} as any);
            return presentation.install(registry as any, bridge as any, proxyOrigin, null, vi.fn(),
                {pickable: true, drillPickEligible: true}, prepared)!;
        };
        const first = await install(13, 1);
        const token = presentation.installInteraction(registry as any, first,
            {id: "selection", effect: {tint: [220, 140, 40, 128], opacity: 0.5, tintMix: 0.25, edgeWidth: 0, haloRadius: 0, haloOpacity: 0,
                stripeSpacing: 0, stripeWidth: 0, stripeOpacity: 0, stripeAngle: 0, stripeOffset: 0, stripeSoftness: 0},
            order: 2}, () => true)!;
        expect(registry.upsertShared.mock.calls.at(-1)![0]).toBe(first.key);
        expect(registry.upsertShared.mock.calls.at(-1)![2].placement).toEqual(first.placement);
        expect(registry.upsertShared.mock.calls.at(-1)![2].data).toEqual([expect.objectContaining({
            color: [220, 140, 40, 64], tintMix: 0.25, flatTint: true, depthTest: false
        })]);
        expect(first.data[0].color).toEqual([10, 20, 30, 255]);
        const next = await install(14, 0.01);
        expect(assetStore.retain.mock.calls[0][0].cacheKey).toBe(assetStore.retain.mock.calls[1][0].cacheKey);
        expect(next.key).not.toBe(first.key);
        expect(registry.removeShared).toHaveBeenCalledWith(first.key, "owner");
        expect(registry.upsertShared.mock.calls.at(-1)![2].coordinateOrigin).toEqual(proxyOrigin);
        presentation.reconcileInteractions(registry as any, new Set());
        expect(registry.removeShared).toHaveBeenCalledWith(first.key, "owner/interaction/selection");
        expect(token).toBeTruthy();
    });
});
