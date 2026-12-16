import {project, WebMercatorViewport, type ProjectUniforms} from "@deck.gl/core";
import {describe, expect, it} from "vitest";

import {MapSymbolProjection} from "../../../../app/mapview/deck/map-symbol-scale.visualization";

describe("screen-space map symbols", () => {
    it("scales clip and map-space pixels while preserving camera, physical dimensions and framebuffer addresses", () => {
        const viewport = new WebMercatorViewport({width: 2560, height: 1440, zoom: 16,
            longitude: 6.15, latitude: 49.60, pitch: 55, bearing: 25});
        const projection = new MapSymbolProjection();
        const original = {viewport, devicePixelRatio: 1.5};
        const before = project.getUniforms(original) as ProjectUniforms;
        expect(projection.scaled(original)).toBeUndefined();
        projection.setScale(2);
        const scaled = projection.scaled(original)!;
        const after = project.getUniforms(scaled) as ProjectUniforms;
        expect(after.viewportSize).toEqual(before.viewportSize);
        expect(after.viewProjectionMatrix).toEqual(before.viewProjectionMatrix);
        expect(after.commonUnitsPerMeter).toEqual(before.commonUnitsPerMeter);
        expect(after.devicePixelRatio).toBe(2 * before.devicePixelRatio!);
        expect(after.scale).toBe(before.scale! / 2);
        expect(scaled.viewport).toBe(projection.scaled(original)?.viewport);
        projection.setScale(1);
        expect(projection.scaled(original)).toBeUndefined();
    });
});
