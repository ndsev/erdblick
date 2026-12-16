import {describe, expect, it} from "vitest";
import type {FeatureLayerStyle, HighlightMode} from
    "../../../../build/libs/core/erdblick-core";
import {
    resolveDeckInteractionEffect
} from "../../../../app/mapview/deck/deck-interaction-effect.util";

describe("Deck interaction effects", () => {
    it("resolves the constrained WASM material", () => {
        const style = {
            supportsInteractionEffect: () => true,
            interactionEffect: () => ({
                tint: [255, 128, 0, 255],
                tintMix: 0.5,
                opacity: 0.75,
                edgeWidth: 3,
                haloColor: [0, 0, 0, 255],
                haloRadius: 5,
                haloOpacity: 0.4,
                stripeSpacing: 10,
                stripeWidth: 1,
                stripeOpacity: 0.08,
                stripeAngle: 30,
                stripeOffset: 2,
                stripeSoftness: 0.5
            })
        } as unknown as FeatureLayerStyle;
        const effect = resolveDeckInteractionEffect(
            style,
            {} as HighlightMode,
            {});
        expect(effect).toEqual({
            tint: [255, 128, 0, 255],
            tintMix: 0.5,
            opacity: 0.75,
            edgeWidth: 3,
            haloColor: [0, 0, 0, 255],
            haloRadius: 5,
            haloOpacity: 0.4,
            interiorHalo: true,
            stripeColor: undefined,
            stripeSpacing: 10,
            stripeWidth: 1,
            stripeOpacity: 0.08,
            stripeAngle: 30,
            stripeOffset: 2,
            stripeSoftness: 0.5
        });
    });
});
