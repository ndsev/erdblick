import {
    describe,
    expect,
    it,
    vi
} from "vitest";

import {readGltfPlacement} from "../../../../app/mapview/deck/gltf-asset-frame.model";
import {
    DeckTileGltfAssetStore,
    type DeckTileGltfAsset,
    type DeckTileGltfAttachmentSource,
    type DeckTileGltfProcessed
} from "../../../../app/mapview/deck/deck-tile-gltf-asset.adapter";

function fixture() {
    const source: DeckTileGltfAttachmentSource = {
        cacheKey: "map/layer/42:mesh.glb",
        attachmentName: "mesh.glb",
        readBytes: vi.fn()
    };
    const asset: DeckTileGltfAsset = {
        cacheKey: source.cacheKey,
        attachmentName: source.attachmentName,
        byteLength: 3,
        sceneCount: 1,
        modelNodeCount: 1,
        nodeRootCount: 1,
        processedGltf: {} as DeckTileGltfProcessed,
        destroy: vi.fn()
    };
    return {source, asset};
}

describe("DeckTileGltfAssetStore", () => {
    it("distinguishes selection from placement and validates a declared frame", () => {
        const origin: [number, number, number] = [14, 53, 0];
        const frame = {anchor: [13, 52, -12.5], axes: "east-up-south", metersPerUnit: 0.01};
        expect(readGltfPlacement({}, origin)).toEqual({origin, metersPerUnit: null, nodeSelection: "subtree"});
        expect(readGltfPlacement({"GLTF/nodeSelection": "mesh"}, origin)).toEqual({origin, metersPerUnit: null, nodeSelection: "mesh"});
        expect(readGltfPlacement({"GLTF/assetFrame": frame}, origin)).toEqual({
            origin: frame.anchor, metersPerUnit: 0.01, nodeSelection: "subtree"
        });
        for (const invalid of [{axes: "unknown"}, {anchor: [0, 92, 0]}, {anchor: [0, 0, NaN]}, {metersPerUnit: 0}]) {
            expect(readGltfPlacement({"GLTF/assetFrame": {...frame, ...invalid}}, origin)).toBeNull();
        }
    });

    it("coalesces parsing and releases the shared CPU asset at the last ref", async () => {
        const {source, asset} = fixture();
        const loader = vi.fn().mockResolvedValue(asset);
        const store = new DeckTileGltfAssetStore(loader);

        const first = store.retain(source);
        const second = store.retain(source);

        expect(first).not.toBe(second);
        expect(first.ready).toBe(second.ready);
        expect(await first.ready).toBe(asset);
        expect(loader).toHaveBeenCalledOnce();

        first.release();
        first.release();
        expect(asset.destroy).not.toHaveBeenCalled();
        second.release();
        expect(asset.destroy).toHaveBeenCalledOnce();
    });

    it("destroys a late parse result after its only ref was released", async () => {
        const {source, asset} = fixture();
        let finish!: (value: DeckTileGltfAsset) => void;
        const loader = vi.fn().mockReturnValue(new Promise(resolve => {
            finish = resolve;
        }));
        const store = new DeckTileGltfAssetStore(loader);

        const ref = store.retain(source);
        ref.release();
        expect(ref.released).toBe(true);

        finish(asset);
        expect(await ref.ready).toBe(asset);
        expect(asset.destroy).toHaveBeenCalledOnce();

        const replacement = store.retain(source);
        expect(loader).toHaveBeenCalledTimes(2);
        replacement.release();
    });

    it("keeps null parse results scoped to their active refs", async () => {
        const {source} = fixture();
        const loader = vi.fn().mockResolvedValue(null);
        const store = new DeckTileGltfAssetStore(loader);

        const first = store.retain(source);
        expect(await first.ready).toBeNull();
        first.release();

        const second = store.retain(source);
        expect(await second.ready).toBeNull();
        expect(loader).toHaveBeenCalledTimes(2);
        second.release();
    });
});
