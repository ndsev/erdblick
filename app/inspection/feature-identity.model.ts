/**
 * Feature identity schemas and compact inspection-target encoding.
 * These value operations keep feature, vertex, attribute and validity targets consistent
 * across inspection, selection, hover and search without loading a feature.
 */
import type {HoveredFeature, TileFeatureId} from "./inspection.model";
import { z } from "zod";
import { encodeUrlToken } from "../appstate/url-state-codec.util";
import { identifierSchema, indexSchema } from "../action/action.model";

const count = indexSchema;
const maxSourceOrdinal = 0xffffffff;
const sourceOrdinal = indexSchema.max(maxSourceOrdinal);

/**
 * The renderer and inspection tree share this locator within one vertex.
 * The candidate index distinguishes equal readings of the same field on one occurrence.
 */
const sampleLocatorSchema = z.strictObject({
    attributeIndex: sourceOrdinal,
    fieldName: z.string().min(1),
    candidateIndex: sourceOrdinal
});

export type ShapePointSampleLocator = z.infer<typeof sampleLocatorSchema>;

/**
 * An unresolved foreign reference names its parts independently of the source
 * schema. BigInt is an in-browser transport value for exact native int64 parts;
 * strings remain strings, including decimal-looking strings.
 */
export const namedFeatureReferenceSchema = z.strictObject({
    mapId: identifierSchema,
    typeId: identifierSchema,
    // Keep the original own-key dictionary: an ordinary z.record projection
    // drops '__proto__', which is a valid native part name rather than JS code.
    id: z.custom<Record<string, string | number | bigint>>(parts => {
        if (!parts || typeof parts !== "object" || Array.isArray(parts)) return false;
        const entries = Object.entries(parts);
        return entries.length > 0 && entries.length <= 255 && entries.every(([key, value]) =>
            identifierSchema.safeParse(key).success && (typeof value === "string"
                || (typeof value === "number" && Number.isSafeInteger(value))
                || (typeof value === "bigint" && value >= -9223372036854775808n && value <= 9223372036854775807n)));
    }, "A named feature reference requires 1–255 named string or exact int64 parts")
});

export type NamedFeatureReference = z.infer<typeof namedFeatureReferenceSchema>;

/** A rendered foreign identity awaiting target-map locate, with optional local row selectors. */
export interface NamedFeaturePick {
    featureReference: NamedFeatureReference;
    attributeIndex?: number;
    relationIndex?: number;
    validityIndex?: number;
}

/** Native rendering uses canonical strings for local IDs and named parts for foreign IDs. */
export type FeaturePickIdentity = string | NamedFeaturePick;

/** The subset key identifies the rendering owner; a foreign target's partition is not known yet. */
export type FeaturePickTarget =
    | (HoveredFeature & {featureReference?: never})
    | (NamedFeaturePick & {mapTileKey: string; featureId?: never});

/**
 * Write the established JSON reference shape without narrowing large integers.
 * JSON.stringify cannot encode BigInt; quoting it instead would change an
 * integer ID part into a string. Every string/key is escaped by JSON.stringify.
 */
export function namedFeatureReferenceJson(value: NamedFeatureReference): string {
    const reference = namedFeatureReferenceSchema.parse(value);
    const parts = Object.keys(reference.id).sort().map(key => {
        const part = reference.id[key];
        return `${JSON.stringify(key)}:${typeof part === "bigint" ? part.toString() : JSON.stringify(part)}`;
    });
    return `{"mapId":${JSON.stringify(reference.mapId)},"typeId":${JSON.stringify(reference.typeId)},"id":{${parts.join(",")}}}`;
}

/** Stable cache/comparison key; never exposed as a canonical feature ID or persisted in URL state. */
export function featurePickIdentityKey(identity: FeaturePickIdentity): string {
    if (typeof identity === "string") return `local:${identity}`;
    return "foreign:" + namedFeatureReferenceJson(identity.featureReference)
        + JSON.stringify([identity.attributeIndex, identity.relationIndex, identity.validityIndex]);
}

const inspectionTargetFields = {
    attributeIndex: count.optional().describe("Observed attribute index on the base feature; mutually exclusive with relationIndex and an ID suffix."),
    relationIndex: count.optional().describe("Observed relation index on the base feature; mutually exclusive with attributeIndex and an ID suffix."),
    validityIndex: count.optional().describe("Observed validity index; requires attributeIndex or relationIndex. For a relation, addresses targetValidity, not sourceValidity. Omit to select the whole attribute/relation.")
};

export const featureIdentitySchema = z.union([
    z.strictObject({
        ...inspectionTargetFields,
        mapTileKey: identifierSchema,
        shapePoint: z.strictObject({
            geometryOrdinal: sourceOrdinal,
            pointIndex: sourceOrdinal,
            sourceId: z.string().max(4096),
            sampleLocator: sampleLocatorSchema.optional().describe(
                "The attribute occurrence index, field name, and candidate index from a picked point-series row. Omit to inspect the vertex."
            )
        }).optional().describe("Datasource and original geometry and vertex ordinals on the current feature."),
        featureId: identifierSchema.describe("Full feature ID, including its feature-type prefix; copy an observed ID, not only its numeric parts.")
    }),
    z.strictObject({
        ...inspectionTargetFields,
        mapId: identifierSchema,
        layerId: identifierSchema.optional(),
        featureId: identifierSchema.describe("Full feature ID beginning with its exact feature type, with source-specific ID parts separated by dots.")
    })
]);

/** Minimal feature identity used by URL state and inspection panels. */
export interface TileFeatureIdLike {
    featureId: string;
    mapTileKey: string;
}

/** Parsed identity of a feature or one of its inspectable child rows. */
export type FeatureInspectionTarget =
    | {
        scope: "feature";
        baseFeatureId: string;
    }
    | {
        scope: "attribute";
        baseFeatureId: string;
        attributeIndex: number;
        validityIndex?: number;
    }
    | {
        scope: "relation";
        baseFeatureId: string;
        relationIndex: number;
        validityIndex?: number;
    }
    | {
        scope: "shapepoint";
        baseFeatureId: string;
        geometryOrdinal: number;
        pointIndex: number;
        sourceId: string;
        sampleLocator?: ShapePointSampleLocator;
    };

const COMPACT_TILE_FEATURE_ID_PREFIX = "tfid:";

interface DecodedCompactTileFeaturePayload {
    mapTileKey: string;
    payload: string;
}

/** Decodes the internal compact `tfid:` transport format back into its two components. */
function decodeCompactPayload(
    value: string,
    prefix: string
): DecodedCompactTileFeaturePayload | undefined {
    if (!value.startsWith(prefix)) {
        return undefined;
    }
    const lengthSep = value.indexOf(":", prefix.length);
    if (lengthSep < 0) {
        return undefined;
    }
    const mapTileKeyLength = Number(value.substring(prefix.length, lengthSep));
    if (!Number.isFinite(mapTileKeyLength) || mapTileKeyLength < 0) {
        return undefined;
    }
    const mapTileKeyStart = lengthSep + 1;
    const mapTileKeyEnd = mapTileKeyStart + mapTileKeyLength;
    if (mapTileKeyEnd > value.length) {
        return undefined;
    }
    return {
        mapTileKey: value.substring(mapTileKeyStart, mapTileKeyEnd),
        payload: value.substring(mapTileKeyEnd),
    };
}

/** Expands a compact tile-feature-id string when the URL uses the shortened form. */
export function decodeCompactTileFeatureId(value: string): TileFeatureIdLike | undefined {
    const decodedFeatureId = decodeCompactPayload(value, COMPACT_TILE_FEATURE_ID_PREFIX);
    if (!decodedFeatureId) {
        return undefined;
    }
    return {
        mapTileKey: decodedFeatureId.mapTileKey,
        featureId: decodedFeatureId.payload,
    };
}

/** Normalizes a possibly compact feature identifier while leaving non-strings untouched. */
export function normalizeTileFeatureId(value: TileFeatureIdLike | string | null | undefined): TileFeatureIdLike | string | null | undefined {
    if (typeof value !== "string") {
        return value;
    }
    return decodeCompactTileFeatureId(value) ?? value;
}

/**
 * Parses the inspection suffix shared by native picking, search results, and
 * inspection panels. The comma before `validity` is accepted for old URLs;
 * newly formatted targets always use a colon.
 * This parses syntax only; callers validate index range and target existence.
 */
export function parseFeatureInspectionTarget(targetId: string): FeatureInspectionTarget {
    const point = /^(.*):shapepoint#(\d+)\.(\d+)(?::sample#(\d+)\.(\d+):([^@]+))?@([^@]*)$/.exec(targetId);
    if (point) {
        const [, baseFeatureId, geometry, vertex, attribute, candidate, field, source] = point;
        const ordinals = attribute === undefined ? [geometry, vertex] : [geometry, vertex, attribute, candidate];
        if (ordinals.every(ordinal => Number(ordinal) <= maxSourceOrdinal)) {
            try {
                const target: Extract<FeatureInspectionTarget, {scope: "shapepoint"}> = {
                    scope: "shapepoint", baseFeatureId, geometryOrdinal: Number(geometry),
                    pointIndex: Number(vertex), sourceId: decodeURIComponent(source)
                };
                if (field !== undefined) {
                    target.sampleLocator = {
                        attributeIndex: Number(attribute), fieldName: decodeURIComponent(field),
                        candidateIndex: Number(candidate)
                    };
                }
                return target;
            } catch {
                // A feature ID can itself contain punctuation or an incomplete URL escape.
            }
        }
    }
    const match = targetId.match(
        /^(.*):(attribute|relation)#(\d+)(?:(?::|,)validity#(\d+))?$/
    );
    if (!match) {
        return {scope: "feature", baseFeatureId: targetId};
    }
    const baseFeatureId = match[1];
    const entryIndex = Number(match[3]);
    const validityIndex = match[4] === undefined
        ? undefined
        : Number(match[4]);
    if (match[2] === "attribute") {
        return {
            scope: "attribute",
            baseFeatureId,
            attributeIndex: entryIndex,
            ...(validityIndex === undefined ? {} : {validityIndex})
        };
    }
    return {
        scope: "relation",
        baseFeatureId,
        relationIndex: entryIndex,
        ...(validityIndex === undefined ? {} : {validityIndex})
    };
}

/** Formats one parsed inspection target using the canonical suffix grammar. */
export function formatFeatureInspectionTarget(
    target: FeatureInspectionTarget
): string {
    if (target.scope === "feature") {
        return target.baseFeatureId;
    }
    if (target.scope === "shapepoint") {
        const locator = target.sampleLocator;
        const sample = locator
            ? `:sample#${locator.attributeIndex}.${locator.candidateIndex}:${encodeUrlToken(locator.fieldName)}`
            : "";
        return `${target.baseFeatureId}:shapepoint#${target.geometryOrdinal}.${target.pointIndex}`
            + sample + `@${encodeUrlToken(target.sourceId)}`;
    }
    const entryIndex = target.scope === "attribute"
        ? target.attributeIndex
        : target.relationIndex;
    const validitySuffix = target.validityIndex === undefined
        ? ""
        : `:validity#${target.validityIndex}`;
    return `${target.baseFeatureId}:${target.scope}#${entryIndex}${validitySuffix}`;
}

/**
 * Persist the original vertex. A provider can reorder attribute occurrences or raw
 * records between visits, so only the live selection carries a sample ordinal.
 */
export function stripShapePointSample(featureId: string): string {
    if (!featureId.includes(":sample#")) return featureId;
    const target = parseFeatureInspectionTarget(featureId);
    return target.scope === "shapepoint" && target.sampleLocator
        ? formatFeatureInspectionTarget({...target, sampleLocator: undefined}) : featureId;
}

/**
 * Several selected readings on the same vertex share one saved panel entry.
 * Keep the partition key so coincident vertices in different tiles reopen independently.
 */
export function persistedInspectionFeatures(features: TileFeatureId[]): TileFeatureId[] {
    if (!features.some(feature => feature.featureId.includes(":sample#"))) return features;
    const distinct = new Map<string, TileFeatureId>();
    for (const {mapTileKey, featureId} of features) {
        const vertex = stripShapePointSample(featureId);
        distinct.set(JSON.stringify([mapTileKey, vertex]), {mapTileKey, featureId: vertex});
    }
    return [...distinct.values()];
}

/** Returns true when an ID selects a vertex, attribute, relation or validity on its host. */
export function isFeatureInspectionSubTarget(targetId: string): boolean {
    return parseFeatureInspectionTarget(targetId).scope !== "feature";
}

/** Returns true when an id addresses one exact validity row. */
export function hasFeatureInspectionValidity(targetId: string): boolean {
    const target = parseFeatureInspectionTarget(targetId);
    return (target.scope === "attribute" || target.scope === "relation") && target.validityIndex !== undefined;
}

/** Removes only the validity suffix and retains its attribute or relation row. */
export function stripFeatureInspectionValidity(targetId: string): string {
    const target = parseFeatureInspectionTarget(targetId);
    if (target.scope === "feature" || target.scope === "shapepoint" || target.validityIndex === undefined) {
        return targetId;
    }
    return target.scope === "attribute"
        ? formatFeatureInspectionTarget({
            scope: "attribute",
            baseFeatureId: target.baseFeatureId,
            attributeIndex: target.attributeIndex
        })
        : formatFeatureInspectionTarget({
            scope: "relation",
            baseFeatureId: target.baseFeatureId,
            relationIndex: target.relationIndex
        });
}

/** Removes inspection sub-target suffixes while preserving the base feature id. */
export function stripFeatureInspectionTarget(featureId: string): string {
    return parseFeatureInspectionTarget(featureId).baseFeatureId;
}

/** Returns whether two picking targets describe the exact same interaction row. */
export function tileFeatureInteractionTargetsEqual(
    first: TileFeatureIdLike,
    second: TileFeatureIdLike
): boolean {
    return first.mapTileKey === second.mapTileKey &&
        first.featureId === second.featureId;
}

/** Prefer the geometry's name on a resolved vertex. A bare pick or unnamed geometry uses its ordinal. */
export function displayFeatureId(feature: {featureId: string; pointGeometryName?: string}, includeEntrySuffix = false): string {
    const {featureId, pointGeometryName} = feature;
    const target = parseFeatureInspectionTarget(featureId);
    if (target.scope === "shapepoint") {
        return `${target.baseFeatureId} · geometry ${pointGeometryName || target.geometryOrdinal}, vertex ${target.pointIndex}`;
    }
    return includeEntrySuffix ? featureId : target.baseFeatureId;
}
