import type {FilterChannelDefinition} from "../mapdata/filter-subscription.model";
import type {StyleFilterPlan} from "../mapdata/styled-mapget-layer.model";

/** Bit positions follow mapget's GeomType. AABB and GLB references have no source vertex sequence. */
const POINT = 1, LINE = 2, POLYGON = 4, MESH = 8;
const VERTEX_GEOMETRIES = [POINT, LINE, POLYGON, MESH];

/** Visibility of original source geometry contributed by one concrete native style leaf. */
export interface GeometryDisplaySelector {
    type: string;
    mask: number;
    name: string;
    filter: string;
}

export interface GeometryVertexPreview {
    mapTileKey: string;
    baseFeatureId: string;
    sourceId: string;
    geometryOrdinal: number;
}

interface GeometryBucket {
    mask: number;
    name: string;
    filter: string;
    excluded: string[];
    types: string[];
}

/** Split wildcard and named geometries into disjoint sets. Two paints on the same
 * centerline then request one set of vertices and one terminal arrow. Grouping host
 * types with identical eligibility also keeps the filter request small. */
export function geometryDisplayPlan(
    selectors: readonly GeometryDisplaySelector[],
    vertices: boolean,
    direction: boolean
): StyleFilterPlan {
    const channels: FilterChannelDefinition[] = [];
    if (!vertices && !direction) return {valid: true, channels, issues: []};
    const byType = new Map<string, GeometryDisplaySelector[]>();
    for (const selector of selectors) {
        const rules = byType.get(selector.type) ?? [];
        rules.push(selector);
        byType.set(selector.type, rules);
    }
    const buckets = new Map<string, GeometryBucket>();
    for (const [type, selectorsForType] of byType) {
        for (const mask of vertices ? VERTEX_GEOMETRIES : [LINE]) {
            const matching = selectorsForType.filter(rule => rule.mask & mask);
            const names = [...new Set(matching.map(rule => rule.name).filter(Boolean))].sort();
            for (const name of ["", ...names]) {
                const filters = [...new Set(matching.filter(rule => !rule.name || rule.name === name).map(rule => rule.filter))].sort();
                if (!filters.length) continue;
                const filter = filters.includes("") ? "" : filters.map(value => `(${value})`).join(" or ");
                const excluded = name ? [] : names;
                const key = JSON.stringify([mask, name, filter, excluded]);
                const bucket = buckets.get(key) ?? {mask, name, filter, excluded, types: []};
                bucket.types.push(type);
                buckets.set(key, bucket);
            }
        }
    }
    for (const bucket of buckets.values()) {
        const conditions = bucket.excluded.map(name =>
            `not any($geometry.geometryName == ${JSON.stringify(name)})`);
        // The suffix selects its paint in createGeometryDisplayStyle. Squares
        // only need position and identity. Only the terminal arrow needs a bearing.
        const append = (rule: 0 | 1, predicates: string[]) => {
            channels.push({
                channelId: `view-geometry-${channels.length}:${rule}`,
                scope: "shapepoint",
                rewrite: false,
                featureTypes: bucket.types,
                geometryTypes: bucket.mask,
                featureFields: [],
                entryFields: rule === 1 ? ["$heading"] : [],
                ...(bucket.name && {geometryName: bucket.name}),
                ...(bucket.filter && {featureFilter: bucket.filter}),
                ...(predicates.length && {entryFilter: predicates.join(" and ")})
            });
        };
        if (vertices) append(0, conditions);
        if (direction && bucket.mask === LINE) append(1, [...conditions, "$pointIndex == $pointCount - 1"]);
    }
    return {valid: true, channels, issues: []};
}

/** Within the inspected source partition, the host filter reads the raw feature.
 * The entry filter then selects its original geometry before any points are sent. */
export function geometryPreviewPlan(target: GeometryVertexPreview): StyleFilterPlan {
    return {valid: true, issues: [], channels: [{
        channelId: "geometry-preview:0",
        scope: "shapepoint",
        rewrite: false,
        featureTypes: [],
        geometryTypes: POINT | LINE | POLYGON | MESH,
        featureFields: [],
        entryFields: [],
        featureFilter: `id == ${JSON.stringify(target.baseFeatureId)}`,
        entryFilter: `$geometryOrdinal == ${target.geometryOrdinal}`
    }]};
}
