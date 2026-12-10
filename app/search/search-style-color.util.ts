import {schemaScalarMeaning} from "../mapdata/schema-type.model";
import {DEFAULT_SEARCH_PALETTE, paletteCategoryColor, paletteColorAt, searchPalette, stableColorHash} from "./search-palette.model";
import type {SearchGradientRangeMode} from "./search-definition.model";
import type {SchemaTypeIdentity, SchemaScalarType} from "../mapdata/schema-type.model";
import type {
    FeatureSearchColorMode,
    FeatureSearchColorStop
} from "./search-definition.model";

export type SearchStyleColorMode = "solid" | "gradient" | "categories";
export type SearchStyleFieldValueKind = "number" | "integer" | "string" | "boolean" | "enum" | "bitmask" | "object" | "array" | "unknown";

export interface SearchStyleNumericRange {
    min: number;
    max: number;
}

/** One selectable expression with schema facts used to offer safe color modes. */
export interface SearchStyleFieldOption {
    label: string;
    value: string;
    valueKind?: SearchStyleFieldValueKind;
    enumValues?: string[];
    numericRange?: SearchStyleNumericRange;
    schemaType?: SchemaScalarType;

    /** All verified equivalent types behind a shared field-picker entry. */
    schemaTypes?: SchemaTypeIdentity[];

    /** One expression spans different meanings; auto-coloring requires a narrower source scope. */
    incompatibleTypes?: boolean;
}

/** Editable raw-value threshold; null represents an incomplete numeric input. */
export interface SearchStyleGradientStopDraft {
    id: number;
    value: number | null;
    color: string;
}

/** Editable textual category key; pending marks a row the user has not filled yet. */
export interface SearchStyleCategoryStopDraft {
    id: number;
    valueText: string;
    color: string;
    pending?: boolean;
}

/**
 * Editor-owned color configuration that can retain incomplete inputs before
 * conversion into executable style properties.
 */
export interface SearchStyleColorDraft {
    mode: SearchStyleColorMode;
    rangeMode?: SearchGradientRangeMode;
    paletteId?: string;
    reverse?: boolean;
    field: string;
    customField?: boolean;

    /** Scalar type learned from observed values when no schema field supplies it. */
    categoryValueKind?: SearchStyleFieldValueKind;
    solidColor: string;
    gradientStops: SearchStyleGradientStopDraft[];
    categoryStops: SearchStyleCategoryStopDraft[];

    /** These are explicit saved rules; loading new metadata must not regenerate them. */
    specialStops?: SearchStyleGradientStopDraft[];
    fallbackColor: string;

    /** False omits the scale fallback: unmatched values are not rendered. */
    fallbackEnabled?: boolean;
}

export interface SearchStyleGradientValueTag {
    id: number;
    label: string;
    offsetPercent: number;
    edge: "start" | "middle" | "end";
}

export interface SearchStyleAutoInitializationResult {
    draft: SearchStyleColorDraft;
    message: string;
    success: boolean;
}

export const DEFAULT_SEARCH_STYLE_SOLID_COLOR = "#ff1726";
export const EMPTY_GRADIENT_PREVIEW_COLOR = "#8f8f8f";

/**
 * Converts persisted search color state into one always-loadable style fragment.
 *
 * The editor deliberately persists intermediate states (for example a newly
 * selected category mode before its stops arrive). Such a state must not tear
 * down the currently running search presentation. Invalid or empty scales use
 * their fallback color until a later editor update completes them.
 */
export function searchStyleColorProperties(
    color: FeatureSearchColorMode
): Record<string, unknown> {
    if (color.mode === "solid") {
        return {"color": usableStyleColor(color.color)};
    }

    const expression = color.field?.trim();
    const fallback = usableStyleColor(color.fallbackColor);
    if (!expression) {
        return {"color": fallback};
    }

    const stops = color.mode === "gradient"
        ? normalizedLinearStyleStops(color.stops, fallback)
        : normalizedCategoricalStyleStops(color.stops, fallback);
    if (stops.length === 0) {
        if (color.mode !== "gradient" || !color.rangeMode || color.rangeMode === "custom") {
            return {"color": fallback};
        }
        // Keep the expression projected while automatic bounds are pending.
        // Replacing this single paint stop later reuses the delivered rows.
        stops.push([0, fallback]);
    }
    return {
        "color-scale": {
            mode: color.mode === "gradient" ? "linear" : "categorical",
            expression,
            stops,
            // An empty override list still keeps named exceptions out of the
            // ordinary scale after the user deletes their explicit colors.
            ...(color.specials !== undefined ? {specials: normalizedCategoricalStyleStops(color.specials, fallback)} : {}),
            ...(color.fallbackColor === undefined ? {} : {fallback})
        }
    };
}

function usableStyleColor(
    value: string | null | undefined,
    fallback = DEFAULT_SEARCH_STYLE_SOLID_COLOR
): string {
    return value?.trim() || fallback;
}

/**
 * Keep finite numeric thresholds, let the last duplicate value win, and sort
 * ascending so the native linear scale receives a valid ordered sequence.
 */
function normalizedLinearStyleStops(
    stops: readonly FeatureSearchColorStop[],
    fallback: string
): Array<[number, string]> {
    const byValue = new Map<number, string>();
    for (const stop of stops) {
        const value = Number(stop.value);
        if (Number.isFinite(value)) {
            byValue.set(value, usableStyleColor(stop.color, fallback));
        }
    }
    return [...byValue].sort(([left], [right]) => left - right);
}

/**
 * Keep the first occurrence of each typed key; numeric 1 and string "1" remain
 * distinct categories because the native scale matches their value types.
 */
function normalizedCategoricalStyleStops(
    stops: readonly FeatureSearchColorStop[],
    fallback: string
): Array<[unknown, string]> {
    const result: Array<[unknown, string]> = [];
    const seen = new Set<string>();
    for (const stop of stops) {
        const key = `${typeof stop.value}:${JSON.stringify(stop.value)}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push([
            stop.value,
            usableStyleColor(stop.color, fallback)
        ]);
    }
    return result;
}

/** Normalize three/six-digit hex literals to lowercase #rrggbb; reject other forms. */
function normalizeHexString(value: string | null | undefined): string | undefined {
    const trimmed = (value ?? "").trim();
    const longHex = /^#([0-9a-f]{6})$/i.exec(trimmed);
    if (longHex) {
        return `#${longHex[1].toLowerCase()}`;
    }
    const shortHex = /^#([0-9a-f]{3})$/i.exec(trimmed);
    if (shortHex) {
        const [r, g, b] = shortHex[1].split("");
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return undefined;
}

/** Choose the first valid hex value from the input, caller fallback and default. */
export function normalizeHexColor(
    value: string | null | undefined,
    fallback = DEFAULT_SEARCH_STYLE_SOLID_COLOR
): string {
    return normalizeHexString(value)
        ?? normalizeHexString(fallback)
        ?? DEFAULT_SEARCH_STYLE_SOLID_COLOR;
}

/**
 * Start a gradient draft for one expression; stops are populated by schema/data
 * initialization or by the editor after construction.
 */
export function defaultSearchStyleColorDraft(field: string): SearchStyleColorDraft {
    return {
        mode: "gradient",
        field,
        customField: false,
        fallbackEnabled: true,
        solidColor: DEFAULT_SEARCH_STYLE_SOLID_COLOR,
        gradientStops: [],
        categoryStops: [],
        fallbackColor: DEFAULT_SEARCH_STYLE_SOLID_COLOR
    };
}

/**
 * Copy mutable stops and normalize editor colors/numbers without generating
 * new stops or replacing the user's exceptional-value overrides.
 */
export function cloneSearchStyleColorDraft(draft: SearchStyleColorDraft): SearchStyleColorDraft {
    return {
        mode: draft.mode,
        ...(draft.rangeMode ? {rangeMode: draft.rangeMode} : {}),
        ...(draft.paletteId ? {paletteId: draft.paletteId} : {}),
        ...(draft.reverse ? {reverse: true} : {}),
        field: draft.field,
        customField: !!draft.customField,
        categoryValueKind: draft.categoryValueKind,
        ...(draft.specialStops ? {specialStops: draft.specialStops.map(stop => ({...stop}))} : {}),
        fallbackEnabled: draft.fallbackEnabled !== false,
        solidColor: normalizeHexColor(draft.solidColor),
        gradientStops: draft.gradientStops.map(stop => ({
            id: stop.id,
            value: stop.value === null || !Number.isFinite(Number(stop.value)) ? null : Number(stop.value),
            color: normalizeHexColor(stop.color)
        })),
        categoryStops: draft.categoryStops.map(stop => ({
            id: stop.id,
            valueText: stop.valueText,
            color: normalizeHexColor(stop.color),
            pending: stop.pending
        })),
        fallbackColor: normalizeHexColor(draft.fallbackColor, draft.solidColor)
    };
}

/** Assign editor-local IDs to stored stops, retaining invalid numeric input as null. */
export function gradientStopsToDraft(
    stops: Array<{value: unknown; color: string}>,
    nextId: () => number
): SearchStyleGradientStopDraft[] {
    return stops.map(stop => {
        const value = Number(stop.value);
        return {
            id: nextId(),
            value: Number.isFinite(value) ? value : null,
            color: normalizeHexColor(stop.color)
        };
    });
}

/**
 * Build a left-to-right preview. Missing offsets are evenly spaced, explicit
 * offsets are clamped to [0, 1], and empty/single-stop inputs use solid colors.
 */
export function gradientCss(stops: Array<{color: string; offset?: number}>): string {
    if (stops.length === 0) {
        return EMPTY_GRADIENT_PREVIEW_COLOR;
    }
    if (stops.length === 1) {
        return normalizeHexColor(stops[0].color);
    }
    const denominator = Math.max(stops.length - 1, 1);
    const cssStops = stops
        .map((stop, index) => {
            const offset = stop.offset ?? index / denominator;
            const clampedOffset = Number.isFinite(offset) ? Math.min(1, Math.max(0, offset)) : 0;
            return `${normalizeHexColor(stop.color)} ${Math.round(clampedOffset * 10000) / 100}%`;
        })
        .join(", ");
    return `linear-gradient(90deg, ${cssStops})`;
}

/**
 * Read finite numeric thresholds in their authored order. Return null if any
 * stop is incomplete; ordering and duplicate normalization happen separately.
 */
export function serializableGradientStops(
    draft: SearchStyleColorDraft
): Array<{value: number; color: string}> | null {
    const stops: Array<{value: number; color: string}> = [];
    for (const stop of draft.gradientStops) {
        if (stop.value === null) {
            return null;
        }
        const value = Number(stop.value);
        if (!Number.isFinite(value)) {
            return null;
        }
        stops.push({
            value,
            color: normalizeHexColor(stop.color, draft.fallbackColor || draft.solidColor)
        });
    }
    return stops;
}

function gradientStopNumberValue(stop: SearchStyleGradientStopDraft): number | null {
    if (stop.value === null || stop.value === undefined) {
        return null;
    }
    const value = Number(stop.value);
    return Number.isFinite(value) ? value : null;
}

/** Offer sorting only for a complete numeric sequence containing a descending pair. */
export function gradientStopsNeedSorting(draft: SearchStyleColorDraft): boolean {
    let previous: number | null = null;
    for (const stop of draft.gradientStops) {
        const value = gradientStopNumberValue(stop);
        if (value === null) {
            return false;
        }
        if (previous !== null && previous > value) {
            return true;
        }
        previous = value;
    }
    return false;
}

/** Sort a copy by numeric value, moving incomplete stops behind finite values. */
export function sortedGradientStopDrafts(
    stops: SearchStyleGradientStopDraft[]
): SearchStyleGradientStopDraft[] {
    return [...stops].sort((lhs, rhs) =>
        (gradientStopNumberValue(lhs) ?? Number.POSITIVE_INFINITY)
        - (gradientStopNumberValue(rhs) ?? Number.POSITIVE_INFINITY)
    );
}

/**
 * Preview complete thresholds at their proportional numeric offsets. During
 * incomplete editing, distribute colors evenly so the preview remains usable.
 */
export function gradientPreviewCss(draft: SearchStyleColorDraft): string {
    if (!draft.gradientStops.length) {
        return EMPTY_GRADIENT_PREVIEW_COLOR;
    }
    if (draft.gradientStops.length === 1) {
        return normalizeHexColor(draft.gradientStops[0].color, draft.fallbackColor || draft.solidColor);
    }
    const finiteStops = serializableGradientStops(draft);
    if (!finiteStops) {
        return gradientCss(draft.gradientStops.map(stop => ({color: stop.color})));
    }
    const sortedStops = [...finiteStops].sort((lhs, rhs) => lhs.value - rhs.value);
    const min = sortedStops[0].value;
    const max = sortedStops[sortedStops.length - 1].value;
    const span = max - min;
    return gradientCss(sortedStops.map((stop, index) => ({
        color: stop.color,
        offset: span === 0 ? index / Math.max(sortedStops.length - 1, 1) : (stop.value - min) / span
    })));
}

/**
 * Place finite raw-value labels along the preview, centered for a single stop.
 * Equal-valued stops are spaced evenly to keep their labels addressable.
 */
export function gradientValueTags(draft: SearchStyleColorDraft): SearchStyleGradientValueTag[] {
    const stops = draft.gradientStops
        .flatMap(stop => {
            if (stop.value === null || stop.value === undefined) {
                return [];
            }
            const value = Number(stop.value);
            return Number.isFinite(value)
                ? [{id: stop.id, value}]
                : [];
        })
        .sort((lhs, rhs) => lhs.value - rhs.value);
    if (stops.length === 0) {
        return [];
    }
    if (stops.length === 1) {
        return [{
            id: stops[0].id,
            label: String(stops[0].value),
            offsetPercent: 50,
            edge: "middle"
        }];
    }
    const min = stops[0].value;
    const max = stops[stops.length - 1].value;
    const span = max - min;
    return stops.map((stop, index) => {
        const offset = span === 0
            ? index / Math.max(stops.length - 1, 1)
            : (stop.value - min) / span;
        return {
            id: stop.id,
            label: String(stop.value),
            offsetPercent: Math.round(offset * 10000) / 100,
            edge: offset <= 0 ? "start" : offset >= 1 ? "end" : "middle"
        };
    });
}

export function isNumericStyleValueKind(kind: SearchStyleFieldValueKind | undefined): boolean {
    return kind === "number" || kind === "integer";
}

/**
 * Derive a category color from its logical label alone. Resolving collisions
 * against the current catalog would recolor existing labels when another
 * schema version adds or reorders entries. Users can edit similar colors.
 */
export function categoryColorForEnumValue(value: string): string {
    const hash = stableColorHash(value);
    const hue = hash % 360;
    const saturation = 58 + ((hash >>> 8) % 18);
    const lightness = 44 + ((hash >>> 16) % 14);
    return hslToHex(hue, saturation, lightness);
}

/** Creates one category stop for each schema enum value. */
export function categoryStopsForEnumValues(
    enumValues: string[],
    nextId: () => number
): SearchStyleCategoryStopDraft[] {
    return enumValues.map(value => ({
        id: nextId(),
        valueText: value,
        color: categoryColorForEnumValue(value),
        pending: false
    }));
}

/** Creates category stops from observed values, using heat colors for sorted scalar buckets. */
export function categoryStopsForObservedValues(
    values: string[],
    valueKind: SearchStyleFieldValueKind | undefined,
    nextId: () => number
): SearchStyleCategoryStopDraft[] {
    const numeric = isNumericStyleValueKind(valueKind)
        && values.every(value => Number.isFinite(Number(value)));
    const sortedValues = [...values].sort((lhs, rhs) => {
        if (numeric) {
            return Number(lhs) - Number(rhs);
        }
        return lhs.localeCompare(rhs);
    });
    return sortedValues.map((value, index) => ({
        id: nextId(),
        valueText: value,
        color: gradientColorAt(index / Math.max(sortedValues.length - 1, 1)),
        pending: false
    }));
}

/** Accepts only one verified schema meaning and native-projected safe ordinary bounds. */
export function fullSearchGradientRange(fields: readonly SearchStyleFieldOption[]): SearchStyleNumericRange | undefined {
    if (!fields.length || fields.some(field => field.incompatibleTypes || !field.numericRange ||
        !field.schemaType?.numeric?.complete || !["number", "integer"].includes(field.valueKind ?? ""))) return undefined;
    const meaning = schemaScalarMeaning(fields[0].schemaType!);
    if (fields.some(field => schemaScalarMeaning(field.schemaType!) !== meaning)) return undefined;
    const range = fields[0].numericRange!;
    return safeSearchGradientRange(range) ? range : undefined;
}

/** Rejects nonfinite or inexact integer thresholds before they enter the style engine. */
export function safeSearchGradientRange(range: SearchStyleNumericRange): boolean {
    return range.min <= range.max && [range.min, range.max].every(value => Number.isFinite(value)
        && (!Number.isInteger(value) || Number.isSafeInteger(value)));
}

/** Map the palette's essential colors to the range. Round interior labels in
 * display units at a precision that keeps neighboring colors distinct. */
export function gradientStopsForNumericRange(
    range: SearchStyleNumericRange | undefined,
    nextId: () => number,
    numeric?: SchemaScalarType["numeric"],
    paletteId = DEFAULT_SEARCH_PALETTE,
    reverse = false,
    integerValues = false
): SearchStyleGradientStopDraft[] {
    if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min > range.max) return [];
    const palette = searchPalette(paletteId);
    if (!palette?.anchors?.length) return [];
    if (range.min === range.max) return [{id: nextId(), value: range.min, color: paletteColorAt(palette, 0.5, reverse)}];
    const scale = numeric?.scale ?? 1;
    const offset = numeric?.offset ?? 0;
    const span = range.max - range.min;
    const measuredSpan = span * scale;
    if (!Number.isFinite(measuredSpan) || measuredSpan <= 0 || !Number.isFinite(offset)) return [];
    const last = palette.colors.length - 1;
    const anchors = reverse ? [...palette.anchors].reverse() : palette.anchors;
    const discrete = integerValues && Number.isSafeInteger(range.min) && Number.isSafeInteger(range.max);
    if (discrete && span + 1 <= anchors.length) {
        // Only these codes can occur. A two-code speed range needs two editable colors.
        return Array.from({length: span + 1}, (_, i) => ({
            id: nextId(), value: range.min + i, color: paletteColorAt(palette, i / span, reverse)
        }));
    }
    const stops: SearchStyleGradientStopDraft[] = [];
    let previous = -Infinity;
    for (const [index, anchor] of anchors.entries()) {
        let value = range.min;
        if (index === anchors.length - 1) {
            value = range.max;
        } else if (index > 0) {
            const position = (reverse ? last - anchor : anchor) / last;
            const raw = range.min + position * span;
            const gap = Math.min(Math.abs(anchor - anchors[index - 1]), Math.abs(anchor - anchors[index + 1]));
            const spacing = measuredSpan * gap / last;
            // Whole-unit steps suit road speeds. Small slopes need decimals.
            const quantum = spacing >= 1
                ? Math.max(Math.min(scale, 1), 10 ** Math.floor(Math.log10(spacing / 100)))
                : 10 ** Math.floor(Math.log10(spacing / 4));
            const measured = raw * scale + offset;
            const rounded = Number(((Math.round(measured / quantum) * quantum - offset) / scale).toPrecision(15));
            value = Math.abs(rounded - raw) < gap * span / last / 2 ? rounded : raw;
            if (discrete) {
                // Reserve one source code for each remaining color, including the endpoint.
                const remaining = anchors.length - 1 - index;
                value = Math.max(previous + 1, Math.min(Math.round(value), range.max - remaining));
            } else if (value <= previous || value >= range.max) {
                continue;
            }
        }
        stops.push({id: nextId(), value, color: palette.colors[anchor]});
        previous = value;
    }
    return stops;
}

/** Named sentinel defaults are editable presentation choices, separate from ordinary stops. */
export function specialStopsForType(
    schemaType: SchemaScalarType | undefined,
    nextId: () => number
): SearchStyleGradientStopDraft[] {
    const colors = {unknown: "#71717a", variable: "#a855f7", unbounded: "#06b6d4", saturated: "#f59e0b", ordinary: "#64748b"};
    const seen = new Set<number>();
    return (schemaType?.namedValues ?? []).flatMap(named => {
        if (named.role !== "special" || named.removed || typeof named.value !== "number" ||
            !Number.isFinite(named.value) || (Number.isInteger(named.value) && !Number.isSafeInteger(named.value)) || seen.has(named.value)) return [];
        seen.add(named.value);
        return [{id: nextId(), value: named.value, color: colors[named.meaning]}];
    });
}

/** Auto-populates gradient/category stops for one selected schema field. */
export function autoInitializeSearchStyleColorDraft(
    draft: SearchStyleColorDraft,
    fieldOption: SearchStyleFieldOption | undefined,
    nextId: () => number
): SearchStyleAutoInitializationResult {
    if (draft.mode === "solid") {
        return {draft: cloneSearchStyleColorDraft(draft), message: "", success: true};
    }

    if (fieldOption?.incompatibleTypes) {
        return {draft: cloneSearchStyleColorDraft(draft), success: false,
            message: "This field has different schema meanings across the selected sources. Narrow the source selection before generating colors."};
    }
    if (!fieldOption || draft.customField) {
        return {
            draft: cloneSearchStyleColorDraft({
                ...draft,
                gradientStops: draft.mode === "gradient" ? [] : draft.gradientStops,
                categoryStops: draft.mode === "categories" ? [] : draft.categoryStops
            }),
            message: "No schema metadata is available for automatic color initialization.",
            success: false
        };
    }

    if (draft.mode === "categories") {
        const enumValues = fieldOption.valueKind === "boolean" ? ["false", "true"] : fieldOption.enumValues ?? [];
        if ((fieldOption.valueKind === "enum" || fieldOption.valueKind === "boolean") && enumValues.length > 0) {
            return {
                draft: cloneSearchStyleColorDraft({
                    ...draft,
                    categoryValueKind: fieldOption.valueKind,
                    categoryStops: categoryStopsForEnumValues(enumValues, nextId).map(stop => ({...stop,
                        color: draft.paletteId ? paletteCategoryColor(
                            fieldOption.valueKind === "boolean" ? stop.valueText === "true" : stop.valueText,
                            draft.paletteId, draft.reverse) ?? stop.color : stop.color})),
                    gradientStops: [],
                    // Logical labels keep their colors when another map uses
                    // a different schema version or different wire ordinals.
                    specialStops: undefined
                }),
                message: "",
                success: true
            };
        }
        return {
            draft: cloneSearchStyleColorDraft({...draft, categoryStops: []}),
            message: "No enum categories in the schema. Use present categories or add values manually.",
            success: false
        };
    }

    if (fieldOption.valueKind === "enum") {
        return {
            draft: cloneSearchStyleColorDraft({...draft, gradientStops: []}),
            message: "Enum fields can only be auto-initialized in Categories mode.",
            success: false
        };
    }
    if (!isNumericStyleValueKind(fieldOption.valueKind)) {
        return {
            draft: cloneSearchStyleColorDraft({...draft, gradientStops: []}),
            message: "Automatic gradients require a numeric schema field.",
            success: false
        };
    }

    const gradientStops = gradientStopsForNumericRange(fieldOption.numericRange, nextId, fieldOption.schemaType?.numeric,
        draft.paletteId, draft.reverse, fieldOption.valueKind === "integer");
    if (gradientStops.length === 0) {
        return {
            draft: cloneSearchStyleColorDraft({...draft, gradientStops: []}),
            message: "Automatic gradients require numeric min/max bounds in the schema.",
            success: false
        };
    }
    return {
        draft: cloneSearchStyleColorDraft({
            ...draft, rangeMode: fullSearchGradientRange([fieldOption]) ? "full" : "custom", gradientStops, categoryStops: [],
            specialStops: fieldOption.schemaType ? specialStopsForType(fieldOption.schemaType, nextId) : undefined
        }),
        message: "",
        success: true
    };
}

/** Convert the bounded HSL palette values into an 8-bit RGB hex literal. */
function hslToHex(hue: number, saturationPercent: number, lightnessPercent: number): string {
    const saturation = saturationPercent / 100;
    const lightness = lightnessPercent / 100;
    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const segment = hue / 60;
    const x = chroma * (1 - Math.abs(segment % 2 - 1));
    const match = lightness - chroma / 2;
    const [red, green, blue] = segment < 1
        ? [chroma, x, 0]
        : segment < 2
            ? [x, chroma, 0]
            : segment < 3
                ? [0, chroma, x]
                : segment < 4
                    ? [0, x, chroma]
                    : segment < 5
                        ? [x, 0, chroma]
                        : [chroma, 0, x];
    return `#${[red, green, blue]
        .map(channel => Math.round((channel + match) * 255).toString(16).padStart(2, "0"))
        .join("")}`;
}

/** The existing default ramp shares interpolation with every bundled preset. */
function gradientColorAt(offset: number): string {
    return paletteColorAt(searchPalette()!, offset);
}


/**
 * Interpret category text using its known scalar kind. Unrecognized numeric
 * or Boolean text stays a string so an unfinished edit is not silently coerced.
 */
function serializableValue(valueText: string, valueKind: SearchStyleFieldValueKind | undefined): unknown {
    const trimmed = valueText.trim();
    if (isNumericStyleValueKind(valueKind)) {
        const numeric = Number(trimmed);
        return Number.isFinite(numeric) ? numeric : trimmed;
    }
    if (valueKind === "boolean") {
        const lower = trimmed.toLowerCase();
        if (lower === "true") {
            return true;
        }
        if (lower === "false") {
            return false;
        }
    }
    return trimmed;
}

/**
 * Convert category text to typed scale keys, preferring an explicit kind over
 * the kind retained in the draft; normalize each color with the draft fallback.
 */
export function serializableCategoryStops(
    draft: SearchStyleColorDraft,
    valueKind?: SearchStyleFieldValueKind
): Array<{value: unknown; color: string}> {
    const effectiveValueKind = valueKind ?? draft.categoryValueKind;
    return draft.categoryStops
        .map(stop => ({
            value: serializableValue(stop.valueText, effectiveValueKind),
            color: normalizeHexColor(stop.color, draft.fallbackColor || draft.solidColor)
        }));
}

export function isSerializableColorDraft(draft: SearchStyleColorDraft): boolean {
    return draft.mode !== "gradient" || serializableGradientStops(draft) !== null;
}
