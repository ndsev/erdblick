import {beforeAll, describe, expect, it} from "vitest";
import {initializeLibrary} from "../../../app/integrations/wasm.adapter";
import {resolveDisplayLabels} from "../../../app/mapdata/display-labels.adapter";
import {literalLabelSelector} from "../../../app/mapdata/display-labels.model";

describe("Shared display label resolver", () => {
    beforeAll(() => initializeLibrary());
    it("uses native precedence, escaped literals and full map-qualified layer IDs", () => {
        const targets = [{mapId: "Group/map"}, {mapId: "Group/map", layerId: "05.12"},
            {mapId: "Other/map", layerId: "05.12"}, {mapId: "a*\\b"}];
        const result = resolveDisplayLabels([
            {mapId: "Group/*", layerLabel: "Group checks", layerId: "05.*"},
            {mapId: "Group/map", layerLabel: "Exact", layerId: "05.12"},
            {mapId: "*", layerLabel: "Broad", layerId: "*"},
            {mapId: "Group/*", mapLabel: "Runs"},
            {mapId: literalLabelSelector("a*\\b"), mapLabel: "Literal"}
        ], targets);
        expect(result.error).toBeUndefined();
        expect(result.labels).toEqual(["Runs", "Exact", "Broad", "Literal"]);
        expect(result.matches).toEqual([1, 1, 2, 1, 1]);
    });
    it("validates drafts even with no sources and keeps unmatched selectors", () => {
        expect(resolveDisplayLabels([{mapId: "offline", mapLabel: "Offline"}], []).matches).toEqual([0]);
        expect(resolveDisplayLabels([{mapId: "*", mapLabel: " "}], []).error).toBeTruthy();
        expect(resolveDisplayLabels([{mapId: "*", mapLabel: "A"}, {mapId: "**", mapLabel: "B"}], []).error).toMatch(/Duplicate/);
    });
});
