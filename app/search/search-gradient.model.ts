import {paletteSupportsMode, searchPalette} from "./search-palette.model";
import {schemaScalarMeaning} from "../mapdata/schema-type.model";
import type {SchemaScalarType} from "../mapdata/schema-type.model";
import type {FeatureSearchColorMode, FeatureSearchColorStop, SearchGradientRangeMode} from "./search-definition.model";
import type {SearchValueSummary} from "./search.model";
import {fullSearchGradientRange, safeSearchGradientRange, gradientStopsForNumericRange, type SearchStyleFieldOption, type SearchStyleNumericRange} from "./search-style-color.util";

/** Runtime projection shared by the search renderer, editor and ordinary-style exporter. */
export interface SearchGradientProjection {
    mode: SearchGradientRangeMode;
    status: "ready" | "updating" | "unavailable";
    reason: string;
    stops: FeatureSearchColorStop[];
    fullRange?: SearchStyleNumericRange;
    range?: SearchStyleNumericRange;
}

/** Schema and delivered-value facts for one rule's applicable search scope. */
export interface SearchGradientContext {
    signature: string;
    fields: SearchStyleFieldOption[];
    summaries: SearchValueSummary[];
    complete: boolean;
    error?: string;
    schemaError?: string;
}

/** Aggregates ordinary extrema only across equivalent, consistently numeric value streams. */
export function presentSearchGradientRange(summaries: readonly SearchValueSummary[]): SearchStyleNumericRange | undefined {
    const values = summaries.filter(summary => summary.count > summary.missing + summary.nulls);
    if (!values.length) return undefined;
    const meaning = values[0].schemaType ? schemaScalarMeaning(values[0].schemaType) : "untyped";
    if (values.some(summary => summary.ordinaryNumericIncomplete
        || (summary.schemaType ? schemaScalarMeaning(summary.schemaType) : "untyped") !== meaning
        || Object.entries(summary.kinds).some(([kind, count]) => !["integer", "number"].includes(kind) && count > 0))) return undefined;
    const numeric = values.flatMap(summary => summary.numeric?.count ? [summary.numeric] : []);
    if (!numeric.length) return undefined;
    const range = numeric.reduce((range, value) => ({min: Math.min(range.min, value.min), max: Math.max(range.max, value.max)}),
        {min: Infinity, max: -Infinity});
    return safeSearchGradientRange(range) ? range : undefined;
}

/** Keeps only the last successful Present bounds for each current rule context. */
export class SearchGradientResolver {
    private readonly previous = new Map<number, {
        signature: string; range: SearchStyleNumericRange; numeric?: SchemaScalarType["numeric"]; integerValues: boolean
    }>();

    /** A palette/range-mode change projects colors without changing authored manual stops. */
    resolve(index: number, color: FeatureSearchColorMode, context: SearchGradientContext): SearchGradientProjection | undefined {
        if (color.mode !== "gradient") return undefined;
        const mode = color.rangeMode ?? "custom";
        const fullRange = !color.customField ? fullSearchGradientRange(context.fields) : undefined;
        if (mode === "custom") return {mode, status: "ready", reason: "", stops: color.stops, fullRange};
        const palette = searchPalette(color.paletteId);
        if (!palette || !paletteSupportsMode(palette, "gradient")) return {mode, status: "unavailable",
            reason: `Palette '${color.paletteId}' is unavailable for numeric gradients. Choose a numeric palette or Custom.`, stops: [], fullRange};
        let range = fullRange;
        let numeric = context.fields[0]?.schemaType?.numeric ?? context.summaries.find(s => s.numeric)?.schemaType?.numeric;
        let integerValues = context.fields[0]?.valueKind === "integer";
        let status: SearchGradientProjection["status"] = "ready";
        let reason = "";
        if (mode === "present") {
            const previous = this.previous.get(index);
            range = context.complete && !context.error ? presentSearchGradientRange(context.summaries) : undefined;
            if (context.complete && range && !context.error) {
                integerValues = context.summaries.every(summary => !summary.kinds.number);
                this.previous.set(index, {signature: context.signature, range, numeric, integerValues});
            }
            if (!context.complete && !context.error) {
                if (previous?.signature === context.signature) {
                    ({range, numeric, integerValues} = previous);
                }
                status = range ? "updating" : "unavailable";
                reason = "Waiting for a completed, unpaused search. The range uses all applicable search matches.";
            } else if (!range) {
                status = "unavailable";
                reason = context.error || "No compatible finite ordinary numeric values are available in this search.";
            }
        } else if (!range) {
            status = "unavailable";
            reason = context.schemaError ?? "Full range requires one compatible, complete schema type with safe, bounded ordinary values.";
        }
        let id = 0;
        const stops = gradientStopsForNumericRange(range, () => ++id, numeric,
            color.paletteId, color.reverse, integerValues).flatMap(stop => stop.value === null ? [] : [{value: stop.value, color: stop.color}]);
        if (!stops.length) {
            status = "unavailable";
            reason ||= "The numeric range or its unit transform cannot produce safe finite stops.";
        }
        return {mode, status, reason, stops, fullRange, range};
    }

    /** Removes retired rule slots so repeated editor changes cannot grow retained state. */
    retain(count: number): void {
        for (const index of this.previous.keys()) if (index >= count) this.previous.delete(index);
    }
}
