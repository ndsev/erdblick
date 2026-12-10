import { describe, expect, it } from "vitest";
import { GpuSceneOrder } from "../../../../app/mapview/deck/gpu-scene-order.model";

function order(value: number, tieBreaker = 0, semanticGroup = 0) {
  return { value, tieBreaker, semanticGroup };
}

describe("shared GPU drawing orders", () => {
  it("reranks surviving orders once across hundreds of tiles without rewriting their addresses", () => {
    const scene = new GpuSceneOrder();
    for (let tile = 0; tile < 500; tile++) {
      scene.add(3 * tile, [order(10), order(20), order(20)]);
    }
    const initial = scene.takeUpdates();
    expect(initial.ranks.size).toBe(2);
    for (const { values } of initial.addresses) expect(Array.from(values)).toEqual([0, 1, 1]);

    scene.add(1500, [order(15)]);
    const inserted = scene.takeUpdates();
    expect(inserted.addresses).toHaveLength(1);
    expect([...inserted.ranks.keys()]).toEqual([1, 2]);
    expect(inserted.ranks.get(1)![0]).toBeGreaterThan(inserted.ranks.get(2)![0]);

    for (let tile = 0; tile < 499; tile++) scene.remove(3 * tile);
    expect(scene.takeUpdates()).toEqual({ addresses: [], ranks: new Map() });
    scene.remove(1500);
    const removed = scene.takeUpdates();
    expect(removed.addresses).toHaveLength(0);
    expect([...removed.ranks]).toEqual([[1, initial.ranks.get(1)]]);
  });

  it("keeps drawings above equal map orders without losing shared addresses on removal", () => {
    const scene = new GpuSceneOrder();
    scene.add(0, [order(10), order(20)]);
    const mapOnly = scene.takeUpdates();
    scene.add(2, [order(10), order(20)], "drawing");
    const combined = scene.takeUpdates();
    const drawingSlots = Array.from(combined.addresses[0].values);
    expect(drawingSlots).not.toContain(0);
    expect(drawingSlots).not.toContain(1);
    expect(combined.ranks.get(drawingSlots[0])![0]).toBeGreaterThan(combined.ranks.get(1)![0]);
    scene.add(4, [order(20)], "drawing");
    expect(scene.takeUpdates()).toEqual({addresses: [{firstSlot: 4, values: new Float32Array([drawingSlots[1]])}], ranks: new Map()});
    scene.remove(2);
    scene.takeUpdates();
    scene.remove(4);
    const restored = scene.takeUpdates();
    expect(restored.addresses).toEqual([]);
    expect(restored.ranks.get(1)).toEqual(mapOnly.ranks.get(1));
  });

  it("discards unpublished addresses and reuses a retired slot with its new semantic group", () => {
    const scene = new GpuSceneOrder();
    scene.add(0, [order(15, 0, 10), order(30, 0, 10)]);
    scene.add(2, [order(1, 0, 20)]);
    const initial = scene.takeUpdates();
    expect(Array.from(initial.ranks.get(0)!)).toEqual([expect.any(Number), 1, Math.fround(2 / 3), 0]);
    expect(Array.from(initial.ranks.get(2)!)).toEqual([0, 2, 0.5, 0]);

    // A tile can enter and leave before Deck publishes. A later owner of the
    // same local range must see only its own addresses and semantic ranks.
    scene.remove(2);
    scene.add(2, [order(50, 0, 99)]);
    scene.remove(2);
    scene.add(2, [order(20, 0, 5)]);
    const replaced = scene.takeUpdates();
    expect(replaced.addresses).toHaveLength(1);
    expect(Array.from(replaced.addresses[0].values)).toEqual([2]);
    expect(replaced.ranks.get(2)!.slice(1)).toEqual(new Float32Array([1, 0.5, 0]));
    expect(replaced.ranks.get(0)!.slice(1)).toEqual(new Float32Array([2, 2 / 3, 0]));
    expect(replaced.ranks.get(1)!.slice(1)).toEqual(new Float32Array([2, 1 / 3, 0]));
  });

  it("keeps unauthored depth distinct from authored zero and ignores ties on an unauthored row", () => {
    const scene = new GpuSceneOrder();
    scene.add(0, [order(NaN, 31), order(-Infinity, 17), order(-0, 0), order(0, 1)]);
    const { addresses, ranks } = scene.takeUpdates();
    expect(Array.from(addresses[0].values)).toEqual([0, 0, 1, 2]);
    expect(ranks.get(0)![0]).toBe(0);
    expect(ranks.get(1)![0]).toBe(0);
    expect(ranks.get(2)![0]).toBeGreaterThan(0);
  });
});
