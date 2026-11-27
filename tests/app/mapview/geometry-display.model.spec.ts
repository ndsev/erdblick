import {describe, expect, it} from "vitest";
import {geometryDisplayPlan, geometryPreviewPlan} from "../../../app/mapview/geometry-display.model";

describe("original geometry display", () => {
    const casing = {type: "Road", mask: 2, name: "centerline", filter: "open"};
    const wildcard = {type: "Road", mask: 3, name: "", filter: "paved"};

    it("makes overlapping paints disjoint and requests only the terminal line heading", () => {
        const plan = geometryDisplayPlan([casing, casing, wildcard], true, true);
        const squares = plan.channels.filter(channel => !channel.entryFields.length);
        const arrows = plan.channels.filter(channel => channel.entryFields.length);
        expect(squares).toHaveLength(3);
        expect(arrows).toHaveLength(2);
        const named = squares.find(channel => channel.geometryName === "centerline")!;
        expect(named.featureFilter).toBe("(open) or (paved)");
        expect(named.entryFilter).toBeUndefined();
        expect(squares.find(channel => channel.geometryTypes === 2 && !channel.geometryName)!.entryFilter)
            .toContain('not any($geometry.geometryName == "centerline")');
        for (const channel of arrows) {
            expect(channel.geometryTypes).toBe(2);
            expect(channel.entryFilter).toContain("$pointIndex == $pointCount - 1");
            expect(channel.entryFields).toEqual(["$heading"]);
        }
    });

    it("requests no measurements for vertices and no representations with both switches off", () => {
        expect(geometryDisplayPlan([casing], false, false).channels).toEqual([]);
        expect(geometryDisplayPlan([casing], true, false).channels[0]).toMatchObject({
            scope: "shapepoint", featureFields: [], entryFields: [], geometryName: "centerline"
        });
        const target = {mapTileKey: "tile", baseFeatureId: 'Road.a"b', sourceId: "survey", geometryOrdinal: 0};
        expect(geometryPreviewPlan(target).channels[0]).toMatchObject({
            entryFilter: "$geometryOrdinal == 0", featureFilter: 'id == "Road.a\\"b"', entryFields: []
        });
    });
});
