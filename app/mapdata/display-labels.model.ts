import {z} from "zod";

/** Personal rules use the same selectors and precedence as datasource configuration. */
export const displayLabelRuleSchema = z.union([
    z.object({mapId: z.string().min(1), mapLabel: z.string().trim().min(1)}).strict(),
    z.object({mapId: z.string().min(1), layerId: z.string().min(1), layerLabel: z.string().trim().min(1)}).strict()
]);
export type DisplayLabelRule = z.infer<typeof displayLabelRuleSchema>;

/** Identifiers are passed unchanged to the native presentation-only resolver. */
export interface DisplayLabelTarget { mapId: string; layerId?: string; }

/** A batch result also supplies match counts for preference validation and previews. */
export interface DisplayLabelResolution { labels: Array<string | null>; matches: number[]; error?: string; }

/** Produces a literal selector when an existing ID is selected from a dropdown. */
export function literalLabelSelector(id: string): string {
    return id.replace(/\\/g, "\\\\").replace(/\*/g, "\\*");
}
