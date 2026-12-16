import {SEARCH_PALETTE_DATA} from "./search-palettes.model";

/** Bundled palette contract, with numeric and categorical families kept distinct. */
export interface SearchPalette {
    id: string;
    group: string;
    colors: readonly string[];
    /** Indices of the colors needed for a linear gradient; categorical palettes only have swatches. */
    anchors?: readonly number[];
}
export const DEFAULT_SEARCH_PALETTE = "blue-yellow-red";
export const SEARCH_PALETTES: readonly SearchPalette[] = [
    {id: DEFAULT_SEARCH_PALETTE, group: "Default", colors: ["#2149ff", "#d9ff32", "#ff1726"], anchors: [0, 1, 2]},
    ...SEARCH_PALETTE_DATA
];

/** Resolves persisted palette IDs without requiring a network or a plotting runtime. */
export function searchPalette(id = DEFAULT_SEARCH_PALETTE): SearchPalette | undefined {
    return SEARCH_PALETTES.find(palette => palette.id === id);
}

/** Qualitative swatches are discrete categories; the other families interpolate numeric scales. */
export function paletteSupportsMode(palette: SearchPalette, mode: "gradient" | "categories"): boolean {
    return (palette.group === "Qualitative") === (mode === "categories");
}

/** Uses the same sRGB interpolation for editor previews and concrete native style stops. */
export function paletteColorAt(palette: SearchPalette, offset: number, reverse = false): string {
    const position = Math.max(0, Math.min(1, reverse ? 1 - offset : offset)) * (palette.colors.length - 1);
    const left = Math.floor(position);
    const right = Math.min(left + 1, palette.colors.length - 1);
    const fraction = position - left;
    return "#" + [1, 3, 5].map(start => {
        const a = parseInt(palette.colors[left].slice(start, start + 2), 16);
        const b = parseInt(palette.colors[right].slice(start, start + 2), 16);
        return Math.round(a + (b - a) * fraction).toString(16).padStart(2, "0");
    }).join("");
}

/** Stable assignment depends on the typed category, never its frequency or arrival order. */
export function paletteCategoryColor(value: unknown, paletteId: string, reverse = false): string | undefined {
    const palette = searchPalette(paletteId);
    if (!palette) return undefined;
    const index = stableColorHash(`${typeof value}:${JSON.stringify(value)}`) % palette.colors.length;
    return palette.colors[reverse ? palette.colors.length - 1 - index : index];
}

/** Deterministic FNV-1a hash shared with the existing schema-enum color assignment. */
export function stableColorHash(value: string): number {
    let hash = 2166136261;
    for (let index = 0; index < value.length; ++index) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}
