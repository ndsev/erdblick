import type {FilterChannelDefinition} from "../mapdata/filter-subscription.model";
import type {StyleFilterPlan} from "../mapdata/styled-mapget-layer.model";

/** The resting outline and the filled hover marker occupy the same CSS pixels. */
export const VERTEX_HANDLE_WIDTH = 7;
export const VERTEX_HANDLE_COLOR: [number, number, number] = [229, 238, 245];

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

interface GeometryBucket {
    mask: number;
    name: string;
    filter: string;
    excluded: string[];
    types: string[];
}

/** Split wildcard and named geometries into disjoint sets. Two paints on the same
 * centerline then request one set of vertices. Grouping host
 * types with identical eligibility also keeps the filter request small. */
export function geometryDisplayPlan(
    selectors: readonly GeometryDisplaySelector[]
): StyleFilterPlan {
    const channels: FilterChannelDefinition[] = [];
    const byType = new Map<string, GeometryDisplaySelector[]>();
    for (const selector of selectors) {
        const rules = byType.get(selector.type) ?? [];
        rules.push(selector);
        byType.set(selector.type, rules);
    }
    const buckets = new Map<string, GeometryBucket>();
    for (const [type, selectorsForType] of byType) {
        for (const mask of VERTEX_GEOMETRIES) {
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
        channels.push({
            channelId: `view-geometry-${channels.length}:0`,
            scope: "shapepoint",
            rewrite: false,
            featureTypes: bucket.types,
            geometryTypes: bucket.mask,
            featureFields: [],
            entryFields: [],
            ...(bucket.name && {geometryName: bucket.name}),
            ...(bucket.filter && {featureFilter: bucket.filter}),
            ...(conditions.length && {entryFilter: conditions.join(" and ")})
        });
    }
    return {valid: true, channels, issues: []};
}

/** Append hover data only to vertex channels, after all authored paint slots. */
export function withPointValues(plan: StyleFilterPlan, expression = plan.pointValuesExpression): StyleFilterPlan {
    if (!expression) return plan;
    return {...plan, channels: plan.channels.map(channel => {
        if (channel.scope !== "shapepoint" && channel.scope !== "shapepoint-attribute") return channel;
        if (channel.entryFields.at(-1) === expression) return channel;
        return {...channel, entryFields: [...channel.entryFields, expression]};
    })};
}
