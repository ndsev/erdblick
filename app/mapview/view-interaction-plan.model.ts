import type {HighlightMode} from "../../build/libs/core/erdblick-core";
import {tileFeatureInteractionTargetsEqual} from "../inspection/feature-identity.model";
import type {HoveredFeature, InspectionPanelModel, TileFeatureId} from "../inspection/inspection.model";
import {coreLib} from "../integrations/wasm.adapter";
import type {MapgetLayer} from "../mapdata/mapget-layer.model";
import type {PartitionId} from "../mapdata/partition.model";
import type {StyleFilterPlan} from "../mapdata/styled-mapget-layer.model";
import type {ErdblickStyle} from "../mapstyle/mapstyle.model";
import {MAX_STYLE_LOD} from "../mapstyle/style-lod.model";
import {sipHash64Hex} from "../utils/hash.util";
import {INTERACTION_STYLE_ORDER_BASE, type TileSubsetInteractionOverlay} from "./deck/tile-subset-interaction.model";
import {
    hasAuthoredInteractionHighlight, interactionTargetKey, planRemoteInteractionHighlights,
    planSelectedFeaturePoints, stylePlanForCoverage, type InteractionHighlightTarget,
    type RemoteInteractionHighlightPlan
} from "./interaction-highlight-plan.util";
import {styleVersion, type ViewStylePlans} from "./view-style-plans.model";

type Bindings = Record<string, boolean | string | number>;
interface TargetLayer {
    mapgetLayer: MapgetLayer;
    partition: PartitionId;
}

/** Targets carry their source partition while matching a local overlay against authored rules. */
interface PlannedOverlay extends TileSubsetInteractionOverlay {
    targets: readonly InteractionHighlightTarget[];
}

interface InteractionGroup {
    kind: "selection" | "hover" | "selected-feature";
    id: string;
    color?: string;
    features: readonly TileFeatureId[];
    mode: HighlightMode;
}

interface PlannedLayer {
    mapgetLayer: MapgetLayer;
    style: ErdblickStyle;
    mode: HighlightMode;
    presentationKind: InteractionGroup["kind"];
    presentationId: string;
    options: Bindings;
    plan: StyleFilterPlan;
    partitions: PartitionId[];
    roots: RemoteInteractionHighlightPlan["roots"];
    pointSourceId?: string;
    styleOrder: number;
    plannedLod: number;
}

interface InteractionPlan {
    /** Each entry is one independently subscribed backend filter. */
    desired: Map<string, PlannedLayer>;
    /** A local effect can reuse geometry already painted by a regular or search layer. */
    localOverlaysByLayer: Map<string, Map<string, TileSubsetInteractionOverlay>>;
}

interface ViewInteractionInputs {
    panels: readonly InspectionPanelModel<TileFeatureId>[];
    hovered: readonly HoveredFeature[];
    styles: readonly ErdblickStyle[];
    remoteHoverAllowed: boolean;
    plans: ViewStylePlans;
    targetLayer: (target: TileFeatureId) => TargetLayer | null;
    hasLocalTarget: (layer: MapgetLayer, target: TileFeatureId) => boolean;
    bindings: (layer: MapgetLayer, style: ErdblickStyle) => Bindings;
    styleLod: (layer: MapgetLayer, partition: PartitionId, style: ErdblickStyle) => number;
}

/**
 * Each inspection panel owns its highlight colour. Its underlying vertex
 * styles are shared by every panel inspecting the same feature. A directly
 * hovered vertex already has a yellow square and needs no feature hover wash.
 */
function interactionGroups({panels, hovered}: ViewInteractionInputs): InteractionGroup[] {
    const selected = panels.flatMap(panel => panel.features);
    return [
        ...panels.map(panel => ({
            kind: "selection" as const,
            id: String(panel.id),
            color: panel.color,
            features: panel.features,
            mode: coreLib.HighlightMode.SELECTION_HIGHLIGHT
        })),
        {kind: "selected-feature", id: "hosts", features: selected, mode: coreLib.HighlightMode.NO_HIGHLIGHT},
        {
            kind: "hover", id: "current", mode: coreLib.HighlightMode.HOVER_HIGHLIGHT,
            features: hovered[0]?.vertexPosition ? [] : hovered.filter(target =>
                !selected.some(feature => tileFeatureInteractionTargetsEqual(target, feature)))
        }
    ];
}

/** Resolve inspectable partitions and preserve the first occurrence of each exact target. */
function targetsByLayer(features: readonly TileFeatureId[], resolve: ViewInteractionInputs["targetLayer"]) {
    const layers = new Map<string, {mapgetLayer: MapgetLayer; features: InteractionHighlightTarget[]}>();
    for (const feature of features) {
        const owner = resolve(feature);
        if (!owner) {
            continue;
        }
        const {mapgetLayer, partition} = owner;
        let entry = layers.get(mapgetLayer.key);
        if (!entry) {
            entry = {mapgetLayer, features: []};
            layers.set(mapgetLayer.key, entry);
        }
        if (!entry.features.some(item => item.mapTileKey === feature.mapTileKey && item.featureId === feature.featureId)) {
            entry.features.push({...feature, partition});
        }
    }
    return layers.values();
}

/**
 * Retained scene geometry can take the same material for several targets.
 * An authored highlight supplies the geometry when its target is absent.
 * Relation rules may add geometry alongside a local whole-feature highlight.
 */
function addLocalOverlay(
    output: InteractionPlan, layerKey: string,
    overlay: PlannedOverlay,
    rawPlan: StyleFilterPlan | null, localTargetKeys: ReadonlySet<string>
): void {
    let byId = output.localOverlaysByLayer.get(layerKey);
    if (!byId) {
        byId = new Map();
        output.localOverlaysByLayer.set(layerKey, byId);
    }
    const existing = byId.get(overlay.id);
    const targets = [...(existing?.targets ?? [])];
    for (const target of overlay.targets) {
        const key = interactionTargetKey(target);
        if (rawPlan && hasAuthoredInteractionHighlight(rawPlan, target) && !localTargetKeys.has(key)) {
            continue;
        }
        if (!targets.some(item => interactionTargetKey(item) === key)) {
            targets.push(target);
        }
    }
    if (targets.length > (existing?.targets.length ?? 0)) {
        byId.set(overlay.id, {...(existing ?? overlay), targets});
    }
}

/** Apply one enabled stylesheet to one group in its source layer. */
function planInteractionStyle(
    output: InteractionPlan, input: ViewInteractionInputs, group: InteractionGroup,
    layer: MapgetLayer, targets: InteractionHighlightTarget[], style: ErdblickStyle, styleIndex: number
): void {
    const selectedHost = group.kind === "selected-feature";
    // Ordinary selection changes should not plan vertex requests for sheets
    // without an option that restricts their point rules to inspected features.
    if (selectedHost && !style.options.some(option => option.restrictsPointRulesToSelection)) {
        return;
    }
    if (!input.plans.hasInteractionLayerAffinity(style, layer.layerId)) {
        return;
    }
    const bindings = input.bindings(layer, style);
    if (selectedHost && !style.options.some(option => option.restrictsPointRulesToSelection && bindings[option.id] === true)) {
        return;
    }

    const options = group.color ? {...bindings, selectableFeatureHighlightColor: group.color} : bindings;
    const optionsSignature = sipHash64Hex(JSON.stringify(options));
    const lod = selectedHost ? MAX_STYLE_LOD : input.styleLod(layer, targets[0].partition, style);
    const order = INTERACTION_STYLE_ORDER_BASE + styleIndex + (group.kind === "hover" ? 1_000 : 0);
    const effect = selectedHost ? null : input.plans.interactionEffect(style, group.mode, options, optionsSignature);
    const localTargetKeys = new Set(effect
        ? targets.filter(target => input.hasLocalTarget(layer, target)).map(interactionTargetKey)
        : []);
    const rawPlan = group.kind === "hover" && !input.remoteHoverAllowed
        ? null
        : input.plans.interactionFilterPlan(style, layer, group.mode, lod);
    if (effect) {
        const id = [group.kind, group.id, style.id, styleVersion(style), optionsSignature].join(":");
        addLocalOverlay(output, layer.key, {id, targets, effect, order}, rawPlan, localTargetKeys);
    }
    if (!rawPlan) {
        return;
    }
    const requests = selectedHost
        ? planSelectedFeaturePoints(stylePlanForCoverage(rawPlan, options, "selected-feature"), targets, layer.sourceId)
        : planRemoteInteractionHighlights(rawPlan, targets, {localTargetKeys});
    for (const request of requests) {
        if (request.sourceId !== undefined && request.sourceId !== layer.sourceId) {
            continue;
        }
        // The subscribed filter is immutable. A change in the retained targets
        // or their origin needs a new subscription even if the style stayed on.
        const identity = sipHash64Hex(JSON.stringify({
            filterPlan: request.plan,
            partitions: request.partitions,
            roots: request.roots,
            sourceId: request.sourceId,
            options
        }));
        const presentationId = [group.id, style.id, styleVersion(style), identity].join(":");
        output.desired.set([layer.key, group.kind, presentationId].join("/"), {
            mapgetLayer: layer,
            style,
            mode: group.mode,
            presentationKind: group.kind,
            presentationId,
            options,
            plan: request.plan,
            partitions: request.partitions,
            roots: request.roots,
            pointSourceId: request.sourceId,
            styleOrder: order,
            plannedLod: lod
        });
    }
}

/**
 * Plan one view's hover and selection styling against its current catalog and
 * retained scene. The view then reconciles the returned filters with its live
 * subscriptions and applies the returned overlays to already drawn geometry.
 */
export function planViewInteractions(input: ViewInteractionInputs): InteractionPlan {
    const output: InteractionPlan = {desired: new Map(), localOverlaysByLayer: new Map()};
    for (const group of interactionGroups(input)) {
        for (const {mapgetLayer, features} of targetsByLayer(group.features, input.targetLayer)) {
            input.styles.forEach((style, index) => planInteractionStyle(output, input, group, mapgetLayer, features, style, index));
        }
    }
    return output;
}
