/**
 * Reuse the native style planner’s results across pans and pointer moves. The
 * cache belongs to one view because style options, selected-feature coverage
 * and LOD can differ between views. Replacing the datasource catalog discards it.
 */
import type {FeatureLayerStyle, HighlightMode} from "../../build/libs/core/erdblick-core";
import type {MapgetLayer} from "../mapdata/mapget-layer.model";
import type {StyleFilterPlan} from "../mapdata/styled-mapget-layer.model";
import type {ErdblickStyle, FeatureStyleOptionWithStringType} from "../mapstyle/mapstyle.model";
import {sipHash64Hex} from "../utils/hash.util";
import {resolveDeckInteractionEffect, type DeckInteractionEffect} from "./deck/deck-interaction-effect.util";
import {geometryDisplayPlan, withPointValues, type GeometryDisplaySelector} from "./geometry-display.model";

type NativeStylePlanner = (style: FeatureLayerStyle, map: string, layer: string, mode: number, lod: number) => unknown;

export class ViewStylePlans {
    constructor(private readonly planStyleFilter: NativeStylePlanner) {}

    private readonly geometrySelectors = new WeakMap<ErdblickStyle, WeakMap<MapgetLayer, {
        key: string; selectors: GeometryDisplaySelector[];
    }>>();
    private readonly geometryPlans = new WeakMap<MapgetLayer, {
        groups: GeometryDisplaySelector[][];
        expression?: string;
        plan: StyleFilterPlan;
        signature: string;
    }>();
    private readonly interactionLayerAffinityCache =
        new WeakMap<ErdblickStyle, Map<string, boolean>>();
    private readonly interactionFilterPlanCache =
        new WeakMap<ErdblickStyle, Map<string, StyleFilterPlan | null>>();
    private readonly interactionEffectCache =
        new WeakMap<ErdblickStyle, Map<string, DeckInteractionEffect | null>>();

    /** Memoizes the immutable layer-affinity query across hover targets. */
    hasInteractionLayerAffinity(
        style: ErdblickStyle,
        layerId: string
    ): boolean {
        let byLayer = this.interactionLayerAffinityCache.get(style);
        if (!byLayer) {
            byLayer = new Map();
            this.interactionLayerAffinityCache.set(style, byLayer);
        }
        const cached = byLayer.get(layerId);
        if (cached !== undefined) {
            return cached;
        }
        const affinity = style.featureLayerStyle.hasLayerAffinity(layerId);
        byLayer.set(layerId, affinity);
        return affinity;
    }

    /** Memoizes schema-dependent interaction plans until datasource metadata changes. */
    interactionFilterPlan(
        style: ErdblickStyle,
        mapgetLayer: MapgetLayer,
        mode: HighlightMode,
        lod: number
    ): StyleFilterPlan | null {
        let byContext = this.interactionFilterPlanCache.get(style);
        if (!byContext) {
            byContext = new Map();
            this.interactionFilterPlanCache.set(style, byContext);
        }
        const key = [
            mapgetLayer.key,
            mode.value,
            lod
        ].join("\n");
        if (byContext.has(key)) {
            return byContext.get(key) ?? null;
        }
        let plan: StyleFilterPlan | null = null;
        if (style.featureLayerStyle.supportsHighlightMode(mode)) {
            const candidate = this.planStyleFilter(
                style.featureLayerStyle,
                mapgetLayer.mapId,
                mapgetLayer.layerId,
                mode.value,
                lod
            ) as StyleFilterPlan;
            if (candidate.valid && candidate.channels.length) {
                plan = candidate;
            }
        }
        byContext.set(key, plan);
        return plan;
    }

    /** Memoizes one expression-free interaction material per style option state. */
    interactionEffect(
        style: ErdblickStyle,
        mode: HighlightMode,
        options: Readonly<Record<string, boolean | number | string>>,
        optionsSignature: string
    ): DeckInteractionEffect | null {
        let byContext = this.interactionEffectCache.get(style);
        if (!byContext) {
            byContext = new Map();
            this.interactionEffectCache.set(style, byContext);
        }
        const key = `${mode.value}\n${optionsSignature}`;
        if (byContext.has(key)) {
            return byContext.get(key) ?? null;
        }
        const effect = resolveDeckInteractionEffect(
            style.featureLayerStyle,
            mode,
            options
        );
        byContext.set(key, effect);
        return effect;
    }

    /** Bind rule filters once for a style/layer at its current LOD and option values. */
    vertexSelectors(
        style: ErdblickStyle, layer: MapgetLayer, lod: number, plan: StyleFilterPlan,
        signature: string, options: Record<string, boolean | string | number>
    ): GeometryDisplaySelector[] {
        const byLayer = this.geometrySelectors.get(style) ?? new WeakMap();
        this.geometrySelectors.set(style, byLayer);
        const key = JSON.stringify([lod, signature, options]);
        let cached = byLayer.get(layer);
        if (cached?.key !== key) {
            const types = [...new Set(plan.channels.flatMap(channel => channel.featureTypes))];
            const bindings = Object.fromEntries(style.options.map(option => [option.id, option.defaultValue]));
            Object.assign(bindings, options);
            const json = style.featureLayerStyle.geometryDisplaySelectors(JSON.stringify(types), JSON.stringify(bindings), lod);
            cached = {key, selectors: JSON.parse(json) as GeometryDisplaySelector[]};
            byLayer.set(layer, cached);
        }
        return cached.selectors;
    }

    /** Reuse the vertex-overlay plan until its contributing selector sets change. */
    vertexPlan(layer: MapgetLayer, groups: GeometryDisplaySelector[][], expression?: string) {
        let cached = this.geometryPlans.get(layer);
        if (!cached || cached.expression !== expression || cached.groups.length !== groups.length || cached.groups.some((group, i) => group !== groups[i])) {
            const plan = withPointValues(geometryDisplayPlan(groups.flat()), expression);
            cached = {groups, expression, plan, signature: filterPlanSignature(plan)};
            this.geometryPlans.set(layer, cached);
        }
        return cached;
    }
}

/** Build the immutable transport-owner key for one regular style incarnation. */
export function regularKey(
    mapgetLayer: MapgetLayer,
    style: ErdblickStyle,
    planSignature: string
): string {
    return [
        mapgetLayer.key,
        "regular",
        `${style.id}:${styleVersion(style)}`,
        `p${planSignature}`
    ].join("/");
}

/** Hash one immutable server-filter plan for owner reuse across equivalent LODs. */
export function filterPlanSignature(plan: StyleFilterPlan): string {
    return sipHash64Hex(JSON.stringify(plan));
}

/**
 * Successive levels of detail can share their last available tiles while loading.
 * Switching point coverage must retire the old viewport glyphs immediately, even
 * when another style or level of detail previously left tiles waiting for a replacement.
 */
export function regularReplacementSlot(
    mapgetLayer: Pick<MapgetLayer, "key">,
    style: {id: string; options: readonly Pick<FeatureStyleOptionWithStringType, "id" | "restrictsPointRulesToSelection">[]},
    bindings?: Readonly<Record<string, unknown>>
): string {
    let slot = `${mapgetLayer.key}/regular/${style.id}`;
    if (bindings) {
        for (const option of style.options) {
            if (option.restrictsPointRulesToSelection && bindings[option.id] === true) {
                slot += `/selected/${encodeURIComponent(option.id)}`;
            }
        }
    }
    return slot;
}

/**
 * Identifies one parsed stylesheet incarnation.
 *
 * The stable style id intentionally remains the replacement slot, while
 * transport owners must change whenever presentation semantics change.
 * Otherwise a style edit can recreate a layer under a still-retiring
 * filter subscription and wait forever for generation one.
 */
export function styleVersion(style: ErdblickStyle): string {
    return style.sourceRef?.sourceHash ?? sipHash64Hex(style.source);
}
