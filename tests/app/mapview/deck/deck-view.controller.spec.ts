import "@angular/compiler";
import { describe, expect, it, vi } from "vitest";
import { DeckMapView } from "../../../../app/mapview/deck/deck-view.controller";

import {altitudeToZoom, zoomToAltitude} from "../../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter";

describe("DeckMapView", () => {
    it("delivers a captured handle release while idle without sampling idle pointer moves", async () => {
        const deck = {isInitialized: true, getViewports: vi.fn(() => [{viewProjectionMatrix: [1]}])};
        const view = Object.assign(Object.create(DeckMapView.prototype), {
            deck, mapViewState: {drawingInput: {configuration: () => ({active: false, capturing: true, epoch: 1})}},
            drawingAcquisition: {request: (read: () => Promise<unknown>) => read()}
        });
        const apply = vi.fn();
        await view.drawingPosition(2, 3, false, undefined, apply);
        expect(deck.getViewports).not.toHaveBeenCalled();
        await view.drawingPosition(2, 3, true, undefined, apply);
        expect(apply).toHaveBeenCalledExactlyOnceWith(undefined);
    });

    it("never queries a missing view manager and drops a drawing sample if Deck finalizes", async () => {
        const deck = {isInitialized: false, getViewports: vi.fn(() => {
            if (!deck.isInitialized) throw new Error("Deck has no view manager");
            return [{viewProjectionMatrix: [1, 0, 0, 1]}];
        })};
        const view = Object.assign(Object.create(DeckMapView.prototype), {
            deck, mapViewState: {drawingInput: {configuration: () => ({active: true, epoch: 1})}},
            drawingAcquisition: {request: (read: () => Promise<unknown>) => read()},
            acquireDrawingPosition: async () => { deck.isInitialized = false; return [1, 2, 3]; }
        });
        expect(await view.drawingPosition(2, 3)).toBeUndefined();
        expect(view.drawingHandle(1, 1)).toBeUndefined();
        expect(deck.getViewports).not.toHaveBeenCalled();
        deck.isInitialized = true;
        const apply = vi.fn();
        expect(await view.drawingPosition(2, 3, false, undefined, apply)).toBeUndefined();
        expect(apply).not.toHaveBeenCalled();
    });


    it("roundtrips negative location zoom through persisted altitude", () => {
        for (const zoom of [-8, -2, -0.541, 0, 12]) {
            expect(altitudeToZoom(zoomToAltitude(zoom, 48, 600), 48, 600)).toBeCloseTo(zoom, 8);
        }
    });

    it("captures immediately after the forced frame, without preserving the drawing buffer", () => {
        const calls: string[] = [];
        const canvas = {width: 800, height: 600, getContext: () => ({isContextLost: () => false})};
        const copy = {width: 0, height: 0, getContext: () => ({drawImage: vi.fn(() => calls.push("copy"))}),
            toDataURL: vi.fn(() => {calls.push("encode"); return "data:image/png;base64,AAAA";})};
        const view: DeckMapView = Object.assign(Object.create(DeckMapView.prototype), {
            deck: {isInitialized: true, getCanvas: () => canvas, redraw: () => calls.push("draw-with-overlays")}
        });
        const create = vi.spyOn(document, "createElement").mockReturnValue(copy as unknown as HTMLCanvasElement);
        try {
            expect(view.captureCanvas(0.5)).toEqual({canvas, dataUrl: "data:image/png;base64,AAAA"});
            expect(calls).toEqual(["draw-with-overlays", "copy", "encode"]);
            expect([copy.width, copy.height]).toEqual([400, 300]);
        } finally { create.mockRestore(); }
    });

    it("rejects capture before renderer initialization", () => {
        const view: DeckMapView = Object.assign(Object.create(DeckMapView.prototype), {deck: null});
        expect(() => view.captureCanvas(1)).toThrow("unavailable");
    });

    it("explicitly releases a retired WebGL device", () => {
        const calls: string[] = [];
        const view = Object.create(DeckMapView.prototype) as any;
        view.deckDevice = {
            destroy: vi.fn(() => calls.push("destroy")),
            loseDevice: vi.fn(() => {
                calls.push("lose");
                return true;
            })
        };

        view.releaseDeckDevice();

        expect(calls).toEqual(["destroy", "lose"]);
        expect(view.deckDevice).toBeNull();

        view.releaseDeckDevice();
        expect(calls).toEqual(["destroy", "lose"]);
    });
});
