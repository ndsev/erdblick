import {createDeckMapViewport} from "../../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter";
import type { PickingInfo } from "@deck.gl/core";
import { ScatterplotLayer } from "@deck.gl/layers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeckPicking } from "../../../../app/mapview/deck/deck-picking.controller";

/** Supplies a deferred readback so cancellation can be tested without a device. */
function fixture(foreign = false, viewport: ReturnType<typeof createDeckMapViewport> | null = null) {
    let resolvePick!: (info: PickingInfo | null) => void;
    const readback = new Promise<PickingInfo | null>(resolve => { resolvePick = resolve; });
    const layerProps = {id: "features", data: [],
        drillPickEligible: true, navigationAnchorEligible: true,
        subsetPickResolver: () => foreign
            ? [{mapTileKey: "tile", featureReference: {mapId: "Remote", typeId: "Road", id: {id: 7n}}}]
            : [{mapTileKey: "tile", featureId: "feature"}]
    };
    const layer = new ScatterplotLayer(layerProps);
    const deck = {
        isInitialized: true, props: {layers: [layer]},
        pickObjectAsync: vi.fn(() => readback), pickObjectsAsync: vi.fn(async () => []),
        pickObject: vi.fn(), pickMultipleObjects: vi.fn<() => PickingInfo[]>(() => []),
        setProps: vi.fn(), getCanvas: () => document.createElement("canvas"), getViewports: () => []
    };
    const onHover = vi.fn();
    const onNavigation = vi.fn();
    const resolveFeaturePicks = vi.fn(async () => [{mapTileKey: "remote-tile", featureId: "Road.7"}]);
    const picking = new DeckPicking({
        deck: () => deck, scene: () => null, viewport: () => viewport,
        cachedFeaturePicks: () => [], resolveFeaturePicks
    },
        () => ({radius: 2, maxObjects: 5, navigationAnchors: !!viewport}), onHover, onNavigation);
    const hit: PickingInfo = {layer, object: {featureAddress: 1}, index: 0, color: null, picked: true, x: 30, y: 40, pixelRatio: 1};
    return {picking, deck, onHover, onNavigation, resolvePick, resolveFeaturePicks, hit};
}

afterEach(() => vi.useRealTimers());

describe("DeckPicking lifetime", () => {
    it("keeps the same elevated wheel pivot across camera updates, readback gaps and reversals", async () => {
        vi.useFakeTimers();
        const viewport = createDeckMapViewport({
            longitude: 11, latitude: 48, zoom: 16, pitch: 45, bearing: 25
        }, 1000, 700, false);
        const {picking, deck, onNavigation} = fixture(false, viewport);
        const screenPosition: [number, number] = [320, 280];
        const target = {position: viewport.unproject(screenPosition, {targetZ: 120}) as [number, number, number],
            origin: "feature" as const};
        const pick = vi.spyOn(picking, "pickControllerNavigationTarget")
            .mockReturnValueOnce(target).mockReturnValue(null);
        const context = {source: "wheel", operation: "zoom", viewId: "view", viewport, screenPosition} as const;
        deck.pickObjectAsync.mockResolvedValue(null);
        picking.pointerEnter();
        picking.pointerMove({x: 320.4, y: 280.5}, 0);
        expect(picking.controllerTarget(context, screenPosition)).toBe(target);
        picking.setCameraInteracting(true);
        picking.cameraChanged();
        picking.sceneChanged();
        picking.setCameraInteracting(false);
        await vi.advanceTimersByTimeAsync(200);
        expect(onNavigation).not.toHaveBeenCalledWith(null);
        expect(picking.controllerTarget(context, screenPosition)).toBe(target);
        expect(pick).toHaveBeenCalledOnce();
        picking.pointerMove({x: 360, y: 280}, 0);
        expect(picking.controllerTarget(context, [360, 280])).not.toBe(target);
        expect(pick).toHaveBeenCalledTimes(2);
        picking.pointerLeave(false);
        expect(onNavigation).toHaveBeenLastCalledWith(null);
        picking.destroy();
    });


    it('refreshes a stationary hover after accepted geometry arrives without polling active tools', async () => {
        vi.useFakeTimers(); const h = fixture();
        h.deck.pickObjectAsync.mockResolvedValueOnce(null);
        h.picking.pointerEnter(); h.picking.pointerMove({x:30,y:40},0);
        await vi.advanceTimersByTimeAsync(200);
        expect(h.picking.cursor({isDragging:false})).toBe('grab');
        h.resolvePick(h.hit); h.picking.sceneChanged();
        await vi.advanceTimersByTimeAsync(200);
        expect(h.picking.cursor({isDragging:false})).toBe('pointer');
        expect(h.deck.pickObjectAsync).toHaveBeenCalledTimes(2);
        h.picking.setToolCursor('crosshair');
        h.picking.sceneChanged(); await vi.advanceTimersByTimeAsync(200);
        expect(h.deck.pickObjectAsync).toHaveBeenCalledTimes(2);
        h.picking.destroy();
    });

    it('gives tools cursor and hover ownership, rejects late picks and resumes inspection at the stationary pointer', async () => {
        vi.useFakeTimers(); const h = fixture();
        h.picking.pointerEnter(); h.picking.pointerMove({x:30,y:40},0);
        await vi.advanceTimersByTimeAsync(20);
        h.picking.setToolCursor('crosshair');
        expect(h.picking.cursor({isDragging:false})).toBe('crosshair');
        h.onHover.mockClear(); h.resolvePick(h.hit);
        h.picking.pointerMove({x:50,y:60},0);
        await vi.advanceTimersByTimeAsync(200);
        expect(h.onHover).not.toHaveBeenCalled(); expect(h.deck.pickObjectAsync).toHaveBeenCalledOnce();
        expect(h.picking.hoveredFeatureIds.value).toEqual([]);
        h.picking.setToolCursor('text'); expect(h.picking.cursor({isDragging:false})).toBe('text');
        h.picking.setToolCursor(undefined);
        await vi.advanceTimersByTimeAsync(200);
        expect(h.deck.pickObjectAsync).toHaveBeenLastCalledWith(expect.objectContaining({x:50,y:60}));
        expect(h.picking.hoveredFeatureIds.value).toEqual([{mapTileKey:'tile',featureId:'feature'}]);
        expect(h.picking.cursor({isDragging:false})).toBe('pointer');
        h.picking.destroy();
    });

    it("resolves foreign references through the application boundary before returning drill results", async () => {
        const h = fixture(true);
        h.deck.pickMultipleObjects.mockReturnValue([h.hit]);
        const result = await h.picking.drillPickFeatures({x: 30, y: 40}, 2, 5);
        expect(h.resolveFeaturePicks).toHaveBeenCalledExactlyOnceWith([{
            mapTileKey: "tile", featureReference: {mapId: "Remote", typeId: "Road", id: {id: 7n}}
        }]);
        expect(result).toEqual({
            topFeatureIds: [{mapTileKey: "remote-tile", featureId: "Road.7"}],
            featureIds: [{mapTileKey: "remote-tile", featureId: "Road.7"}]
        });
        h.picking.destroy();
    });

    it.each(["leave", "destroy"])("ignores a foreign locate finishing after %s", async action => {
        vi.useFakeTimers();
        const h = fixture(true);
        let finishLocate!: (ids: {mapTileKey: string; featureId: string}[]) => void;
        h.resolveFeaturePicks.mockReturnValue(new Promise(resolve => {finishLocate = resolve;}));
        h.picking.pointerEnter();
        h.picking.pointerMove({x: 30, y: 40}, 0);
        await vi.advanceTimersByTimeAsync(20);
        h.resolvePick(h.hit);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.resolveFeaturePicks).toHaveBeenCalledOnce();
        if (action === "leave") h.picking.pointerLeave(true);
        else h.picking.destroy();
        h.onHover.mockClear();
        finishLocate([{mapTileKey: "remote-tile", featureId: "Road.7"}]);
        await vi.advanceTimersByTimeAsync(200);
        expect(h.onHover).not.toHaveBeenCalled();
        expect(h.deck.pickObjectsAsync).not.toHaveBeenCalled();
    });

    it.each(["leave", "destroy"])("ignores an in-flight readback after %s and cancels deeper picking", async action => {
        vi.useFakeTimers();
        const h = fixture();
        h.picking.pointerEnter();
        h.picking.pointerMove({x: 10, y: 20}, 0);
        await vi.advanceTimersByTimeAsync(20);
        expect(h.deck.pickObjectAsync).toHaveBeenCalledOnce();
        if (action === "leave") h.picking.pointerLeave(true);
        else h.picking.destroy();
        h.onHover.mockClear();
        h.resolvePick(h.hit);
        await vi.advanceTimersByTimeAsync(200);
        expect(h.onHover).not.toHaveBeenCalled();
        expect(h.deck.pickObjectsAsync).not.toHaveBeenCalled();
        expect(h.picking.hoveredFeatureIds.getValue()).toEqual([]);
    });

    it("coalesces pointer moves and preserves inspection-owned hover on leaving the canvas", async () => {
        vi.useFakeTimers();
        const h = fixture();
        h.picking.pointerEnter();
        h.picking.pointerMove({x: 10, y: 20}, 0);
        h.picking.pointerMove({x: 30, y: 40}, 0);
        await vi.advanceTimersByTimeAsync(20);
        expect(h.deck.pickObjectAsync).toHaveBeenCalledOnce();
        expect(h.deck.pickObjectAsync).toHaveBeenCalledWith(expect.objectContaining({x: 30, y: 40}));
        h.resolvePick(h.hit);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.picking.hoveredFeatureIds.getValue()).toEqual([{mapTileKey: "tile", featureId: "feature"}]);
        h.picking.pointerLeave(true);
        expect(h.onHover).toHaveBeenLastCalledWith({featureIds: [], updateInspection: false});
        h.picking.destroy();
    });
});
