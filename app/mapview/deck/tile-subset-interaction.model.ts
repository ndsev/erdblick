/**
 * Semantic interaction targets and effect values for a rendered subset.
 * Visualizations publish these values to the per-view mask controller without
 * owning its textures or rendering passes.
 */
import type { TileFeatureId } from "../../inspection/inspection.model";
import type { DeckInteractionEffect } from "./deck-interaction-effect.util";

/** Style-order boundary separating ordinary presentation from transient interaction rules. */
export const INTERACTION_STYLE_ORDER_BASE = 2_000;

/** The last ordinary material band belongs to the view's original-vertex handles.
 * It has its own live depth policy for both drawing and picking. */
export const VIEW_VERTEX_STYLE_ORDER = INTERACTION_STYLE_ORDER_BASE - 1;

/** One view-owned interaction material applied to exact scene-local targets. */
export interface TileSubsetInteractionOverlay {
    id: string;
    targets: readonly TileFeatureId[];
    effect: DeckInteractionEffect;
    order: number;
}
