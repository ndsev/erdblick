import { afterEach, describe, expect, it, vi } from "vitest";
import { DeckLayerRegistry } from "../../../../app/mapview/deck/deck-layer-registry.util";
import { rectangleOverlayData } from "../../../../app/mapview/deck/deck-rectangle-overlay.layer";
import { DeckSearchOverlay } from "../../../../app/mapview/deck/deck-search-overlay.presentation";
import { coreLib } from "../../../../app/integrations/wasm.adapter";
import { DeckTileOverlay, type DeckTileOverlayFrame } from "../../../../app/mapview/deck/deck-tile-overlay.presentation";

/** Capture frame ownership explicitly so cancellation is observable. */
function frames() {
    let next = 0;
    const queued = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { queued.set(++next, callback); return next; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => queued.delete(id));
    return {queued, flush() { const callbacks = [...queued.values()]; queued.clear(); callbacks.forEach(callback => callback(0)); }};
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Deck overlay schedules", () => {
    it("keeps the grid lines and allocates a state raster only while a cell has a color", () => {
        const frame = frames();
        const registry = new DeckLayerRegistry(null, () => 1, () => {});
        const images: Uint8ClampedArray[] = [];
        vi.stubGlobal("ImageData", class {
            constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {
                images.push(data);
            }
        });
        let occupancy = "non-empty";
        let enabled = true;
        const scene: DeckTileOverlayFrame = {
            viewport: {
                west: 11.6, south: 48.2, width: 0.001, height: 0.001,
                camPosLon: 11.6, camPosLat: 48.2, orientation: 0
            },
            mode: "nds", level: 13, autoLevel: false,
            lineColor: [255, 255, 255, 255], symbolScale: 1, altitude: 1000, tileLimit: 512,
            layers: [{mapId: "Munich", layerId: "Road", level: 13}]
        };
        const publish = vi.spyOn(registry, "upsert");
        const overlay = new DeckTileOverlay(registry, () => enabled ? scene : null, () => occupancy);

        const redraw = () => {
            overlay.scheduleUpdate();
            frame.flush();
        };
        redraw();
        expect(images).toHaveLength(0);
        expect(registry.size).toBe(1);
        publish.mockClear();
        scene.viewport.west += 1e-7;
        redraw();
        expect(publish).not.toHaveBeenCalled();

        const fills = {empty: [122, 126, 133, 64], error: [225, 45, 45, 105]};
        for (const [state, color] of Object.entries(fills)) {
            occupancy = state;
            redraw();
            const pixels = images.at(-1)!;
            const alpha = pixels.findIndex((value, index) => index % 4 === 3 && value !== 0);
            expect(alpha).toBeGreaterThanOrEqual(3);
            expect(Array.from(pixels.slice(alpha - 3, alpha + 1))).toEqual(color);
            expect(registry.size).toBe(2);
            publish.mockClear();
            redraw();
            expect(publish).not.toHaveBeenCalled();
            expect(images.at(-1)).toBe(pixels);
        }

        scene.lineColor[0] = 20;
        redraw();
        expect(publish.mock.calls.map(([key]) => key)).toEqual(["builtin/tile-grid/13"]);
        publish.mockClear();
        scene.viewport.west += 0.05;
        redraw();
        expect(publish.mock.calls.map(([key]) => key).sort()).toEqual(["builtin/tile-grid/13", "builtin/tile-state/13"]);
        expect(images).toHaveLength(3);

        enabled = false;
        redraw();
        expect(registry.size).toBe(0);
        enabled = true;
        redraw();
        expect(registry.size).toBe(2);
        expect(images).toHaveLength(4);
        occupancy = "unknown";
        redraw();
        expect(images).toHaveLength(4);
        expect(registry.size).toBe(1);
        overlay.destroy();
    });

    it("preserves the last source color when two tiles project into the same grid cell", () => {
        const frame = frames();
        const registry = new DeckLayerRegistry(null, () => 1, () => {});
        const pixels: Uint8ClampedArray[] = [];
        vi.stubGlobal("ImageData", class {
            constructor(data: Uint8ClampedArray) { pixels.push(data); }
        });
        const tileIds = [17, 23];
        vi.spyOn(coreLib, "getTileIds").mockImplementation(() => tileIds);
        vi.spyOn(coreLib, "getTileBox").mockReturnValue([11.6, 48.19, 11.61, 48.2]);
        const overlay = new DeckTileOverlay(registry, () => ({
            viewport: {west: 11.6, south: 48.2, width: 0.01, height: 0.01,
                camPosLon: 11.6, camPosLat: 48.2, orientation: 0},
            mode: "xyz", level: 13, autoLevel: false, lineColor: [255, 255, 255, 255], symbolScale: 1,
            altitude: 1000, tileLimit: 512, layers: [{mapId: "Munich", layerId: "Road", level: 13}]
        }), tile => tile === 17 ? "empty" : "error");

        overlay.scheduleUpdate();
        frame.flush();
        expect(pixels[0]).toContain(105);
        tileIds.reverse();
        overlay.scheduleUpdate();
        frame.flush();
        expect(pixels).toHaveLength(2);
        expect(pixels[1]).toContain(64);
        expect(pixels[1]).not.toContain(105);
        overlay.destroy();
    });

    it("coalesces search refreshes and cancels both frame and debounce work on retirement", () => {
        vi.useFakeTimers();
        const frame = frames();
        const registry = new DeckLayerRegistry(null, () => 1, () => {});
        registry.upsert("other", {id: "other"});
        const snapshot = vi.fn(() => null);
        const overlay = new DeckSearchOverlay(registry, snapshot);
        overlay.scheduleUpdate(); overlay.scheduleUpdate();
        expect(frame.queued.size).toBe(1);
        frame.flush();
        expect(snapshot).toHaveBeenCalledOnce();
        overlay.scheduleDataRefresh(); overlay.scheduleUpdate();
        overlay.destroy();
        vi.runAllTimers(); frame.flush();
        expect(snapshot).toHaveBeenCalledOnce();
        expect(registry.size).toBe(1);
        overlay.scheduleUpdate();
        expect(frame.queued.size).toBe(0);
    });

    it("retires tile outlines and pending refreshes without removing another owner's layer", () => {
        vi.useFakeTimers();
        const frame = frames();
        const registry = new DeckLayerRegistry(null, () => 1, () => {});
        registry.upsert("other", {id: "other"});
        const snapshot = vi.fn(() => null);
        const overlay = new DeckTileOverlay(registry, snapshot, () => null);
        overlay.setOutline(rectangleOverlayData(8, 47, 9, 48, [0, 0, 0, 50], [255, 0, 0, 255], 1));
        expect(registry.size).toBe(2);
        overlay.scheduleUpdate(); overlay.scheduleDataRefresh(true);
        overlay.destroy();
        vi.runAllTimers(); frame.flush();
        expect(snapshot).not.toHaveBeenCalled();
        expect(registry.size).toBe(1);
    });
});
