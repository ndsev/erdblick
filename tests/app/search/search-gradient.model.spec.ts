import {describe, expect, it} from "vitest";
import {SearchGradientResolver, presentSearchGradientRange} from "../../../app/search/search-gradient.model";
import {fullSearchGradientRange, type SearchStyleFieldOption} from "../../../app/search/search-style-color.util";
import {SEARCH_PALETTES, paletteCategoryColor} from "../../../app/search/search-palette.model";
import type {FeatureSearchColorMode} from "../../../app/search/search-definition.model";
import type {SearchValueSummary} from "../../../app/search/search.model";

/** A bounded raw speed domain excludes the exceptional code 255. */
function field(): SearchStyleFieldOption {
    return {label: "Speed", value: "speed", valueKind: "integer", numericRange: {min: 0, max: 253},
        schemaType: {schemaId: "schema-a", typeId: 1, typeName: "Speed", namedValues: [],
            numeric: {encoding: "integer", unit: "km/h", minimum: 0, maximum: 255,
                ordinaryRanges: [{min: 0, max: 253}], scale: 1, offset: 0, complete: true}}};
}

/** Delivered numeric summaries already exclude specials, missing and null values natively. */
function values(min: number, max: number): SearchValueSummary {
    return {count: 2, missing: 0, nulls: 0, specials: 0, schemaType: field().schemaType,
        numeric: {count: 2, min, max, sum: min + max, average: (min + max) / 2},
        kinds: {integer: 2, number: 0, boolean: 0, string: 0, object: 0, list: 0, blob: 0, bitmask: 0, unknown: 0},
        histogram: [], otherCount: 0, distinctLimitReached: false};
}

describe("Automatic gradient projection", () => {
    it("switches Full/Present/Custom without mutating manual stops or exceptions", () => {
        const resolver = new SearchGradientResolver();
        const color: FeatureSearchColorMode = {mode: "gradient", field: "speed", rangeMode: "full", paletteId: "viridis",
            stops: [{value: 12, color: "#123456"}], specials: [], fallbackColor: "#abcdef"};
        const before = structuredClone(color);
        const context = {signature: "speed", fields: [field()], summaries: [values(30, 90)], complete: true};
        const full = resolver.resolve(0, color, context)!;
        expect(full.range).toEqual({min: 0, max: 253});
        expect(full.stops.length).toBe(7);
        const present = resolver.resolve(0, {...color, rangeMode: "present"}, context)!;
        expect(present.range).toEqual({min: 30, max: 90});
        expect(resolver.resolve(0, {...color, rangeMode: "custom"}, context)?.stops).toEqual(color.stops);
        const reversed = resolver.resolve(0, {...color, reverse: true}, context)!;
        expect(reversed.stops[0].color).toBe(full.stops.at(-1)?.color);
        expect(color).toEqual(before);
    });

    it("retains the last successful range while updating only the same expression context", () => {
        const resolver = new SearchGradientResolver();
        const color: FeatureSearchColorMode = {mode: "gradient", rangeMode: "present", field: "speed", stops: []};
        const context = {signature: "query-A:speed", fields: [field()], summaries: [values(40, 50)], complete: true};
        resolver.resolve(0, color, context);
        expect(resolver.resolve(0, color, {...context, complete: false})?.status).toBe("updating");
        expect(resolver.resolve(0, color, {...context, complete: false, signature: "query-B:speed"})?.stops).toEqual([]);
        expect(resolver.resolve(0, color, {...context, error: "partial failure"})?.status).toBe("unavailable");
        expect(resolver.resolve(0, color, {...context, summaries: []})?.stops).toEqual([]);
    });

    it("merges equivalent versions but rejects different units, mixed kinds and unsafe bounds", () => {
        const a = values(10, 30), b = values(20, 40);
        b.schemaType = {...b.schemaType!, schemaId: "schema-b", typeId: 19};
        expect(presentSearchGradientRange([a, b])).toEqual({min: 10, max: 40});
        b.schemaType.numeric!.unit = "mph";
        expect(presentSearchGradientRange([a, b])).toBeUndefined();
        expect(presentSearchGradientRange([{...a, kinds: {...a.kinds, string: 1}}])).toBeUndefined();
        expect(presentSearchGradientRange([values(0, Number.MAX_SAFE_INTEGER + 1)])).toBeUndefined();
        const partial = {...values(42, 42), ordinaryNumericIncomplete: true};
        expect(presentSearchGradientRange([a, partial])).toBeUndefined();
        expect(presentSearchGradientRange([{...values(42, 42), specials: 1}])).toEqual({min: 42, max: 42});
        const incomplete = field(); incomplete.schemaType!.numeric!.complete = false;
        expect(fullSearchGradientRange([incomplete])).toBeUndefined();
        expect(fullSearchGradientRange([{...field(), numericRange: undefined}])).toBeUndefined();
        expect(fullSearchGradientRange([{...field(), incompatibleTypes: true}])).toBeUndefined();
    });

    it("retains unknown preset intent without silently exporting default colors", () => {
        const color: FeatureSearchColorMode = {mode: "gradient", rangeMode: "full", field: "speed",
            paletteId: "unavailable-preset", stops: [{value: 12, color: "#123456"}]};
        const projection = new SearchGradientResolver().resolve(0, color,
            {signature: "speed", fields: [field()], summaries: [], complete: true})!;
        expect(projection.status).toBe("unavailable");
        expect(projection.reason).toContain("unavailable-preset");
        expect(projection.stops).toEqual([]);
        expect(color.stops).toEqual([{value: 12, color: "#123456"}]);
    });

    it("maps constant data to one finite midpoint color", () => {
        const projection = new SearchGradientResolver().resolve(0,
            {mode: "gradient", rangeMode: "present", field: "speed", stops: [], paletteId: "viridis"},
            {signature: "speed", fields: [field()], summaries: [values(42, 42)], complete: true})!;
        expect(projection.stops).toEqual([{value: 42, color: "#21918c"}]);
    });

    it("bundles distinct non-gray presets and assigns categories independently of order", () => {
        expect(new Set(SEARCH_PALETTES.map(palette => palette.id)).size).toBe(SEARCH_PALETTES.length);
        expect(SEARCH_PALETTES.some(palette => /^(gray|grey|Greys|Grays|binary|bone|gist_gr[ae]y|gist_y[ae]rg)/.test(palette.id))).toBe(false);
        for (const palette of SEARCH_PALETTES) {
            expect(palette.colors.length).toBeLessThanOrEqual(256);
            expect(palette.colors.every(color => /^#[0-9a-f]{6}$/.test(color))).toBe(true);
        }
        const forward = ["OPEN", "CLOSED", 1, "1"].map(value => paletteCategoryColor(value, "tab10"));
        const backward = ["1", 1, "CLOSED", "OPEN"].map(value => paletteCategoryColor(value, "tab10")).reverse();
        expect(forward).toEqual(backward);
    });
});
