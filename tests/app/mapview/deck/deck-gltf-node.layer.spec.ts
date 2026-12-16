import {GroupNode, ModelNode, type Model} from "@luma.gl/engine";
import {Matrix4} from "@math.gl/core";
import {describe, expect, it} from "vitest";
import {collectGltfNodeDraws} from "../../../../app/mapview/deck/deck-gltf-node.layer";

describe("GltfNodeIndex draw selection", () => {
    it("keeps file indices and world transforms when a parent and child instance the same mesh", () => {
        const model = {} as Model;
        const mesh = new GroupNode([new ModelNode({model})]);
        const child = new GroupNode({children: [mesh], matrix: new Matrix4().translate([70, 5, -40]).scale([1, 0.5, 1])});
        const parent = new GroupNode({children: [child, mesh]});
        const group = new GroupNode({children: [parent], matrix: new Matrix4().translate([25, 0, 2100])});
        const north = new GroupNode({children: [mesh], matrix: new Matrix4().translate([-80, 0, -2300])});
        for (const node of [child, parent, north]) node.userData["gltfMesh"] = mesh;
        const graph = {
            scenes: [new GroupNode([group, north])],
            gltfNodeIndexToNodeMap: new Map([new GroupNode([mesh]), group, parent, child, north].map((n, i) => [i, n]))
        };
        const draws = collectGltfNodeDraws(graph, "mesh");
        expect(draws.has(0)).toBe(false);
        expect(draws.get(1)).toEqual([]);
        const roof = (index: number) => draws.get(index)!.map(record => {
            expect(record.model).toBe(model);
            return record.worldMatrix.transformAsPoint([0, 28, 0]);
        });
        expect(roof(2)).toEqual([[25, 28, 2100]]);
        expect(roof(3)).toEqual([[95, 19, 2060]]);
        expect(roof(4)).toEqual([[-80, 28, -2300]]);
        const legacy = collectGltfNodeDraws(graph, "subtree");
        expect(legacy.get(1)).toHaveLength(2);
        expect(legacy.get(2)).toHaveLength(2);
    });
});
