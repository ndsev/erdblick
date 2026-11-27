import {describe, expect, it} from "vitest";
import {geometryDisplayPlan, geometryPreviewPlan} from "../../../app/mapview/geometry-display.model";

describe("original geometry display", () => {
    const casing = {type: "Road", mask: 2, name: "centerline", filter: "open"};
    const wildcard = {type: "Road", mask: 3, name: "", filter: "paved"};

    it("requests original vertices once for overlapping paints without projecting a heading", () => {
        const {channels: squares} = geometryDisplayPlan([casing, casing, wildcard]);
        expect(squares).toHaveLength(3);
        expect(squares.every(channel => channel.entryFields.length === 0)).toBe(true);
        const named = squares.find(channel => channel.geometryName === "centerline")!;
        expect(named.featureFilter).toBe("(open) or (paved)");
        expect(named.entryFilter).toBeUndefined();
        expect(squares.find(channel => channel.geometryTypes === 2 && !channel.geometryName)!.entryFilter)
            .toContain('not any($geometry.geometryName == "centerline")');
    });

    it("limits a geometry preview to the requested host and geometry", () => {
        const target = {mapTileKey: "tile", baseFeatureId: 'Road.a"b', sourceId: "survey", geometryOrdinal: 0};
        expect(geometryPreviewPlan(target).channels[0]).toMatchObject({
            entryFilter: "$geometryOrdinal == 0", featureFilter: 'id == "Road.a\\"b"', entryFields: []
        });
    });
});
