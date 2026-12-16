/**
 * Plan exact feature, attribute and relation highlight requests.
 * The plan preserves authored interaction channels and inspection restrictions;
 * selection and view owners decide when to open the corresponding subscriptions.
 */
import {withPointValues} from "./geometry-display.model";
import type { TileFeatureId } from "../inspection/inspection.model";
import type { FilterChannelDefinition } from "../mapdata/filter-subscription.model";
import {
    partitionKey,
    type PartitionId
} from "../mapdata/partition.model";
import type { StyleFilterPlan } from "../mapdata/styled-mapget-layer.model";
import {
    parseFeatureInspectionTarget,
    type FeatureInspectionTarget
} from "../inspection/feature-identity.model";

/** One visible inspection target with the partition required by exact-root requests. */
export type InteractionHighlightTarget = TileFeatureId & {
    partition: PartitionId;
};

/** Backend portion of one hybrid local/remote interaction presentation. */
export interface RemoteInteractionHighlightPlan {
    plan: StyleFilterPlan;
    partitions: PartitionId[];
    roots: Array<{ partition: PartitionId; featureId: string }>;
    sourceId?: string;
}

/** Exact targets already represented by regular/search scene geometry. */
export interface RemoteInteractionHighlightOptions {
    localTargetKeys?: ReadonlySet<string>;
}

interface ResolvedInteractionTarget extends InteractionHighlightTarget {
    inspectionTarget: FeatureInspectionTarget;
}

/** Stable exact-target identity shared by local-overlay planning. */
export function interactionTargetKey(feature: TileFeatureId): string {
    return `${feature.mapTileKey}\n${feature.featureId}`;
}

/** Joins a planner expression with an exact-target restriction. */
function restrictExpression(
    expression: string | undefined,
    restriction: string
): string {
    return expression
        ? `(${expression}) and (${restriction})`
        : restriction;
}

/** Split ordinary point rules by their per-view coverage switch before opening either subscription. */
export function stylePlanForCoverage(
    plan: StyleFilterPlan,
    bindings: Readonly<Record<string, unknown>>,
    coverage: "viewport" | "selected-feature"
): StyleFilterPlan {
    plan = withPointValues(plan);
    if (!plan.selectedFeatureOptions) {
        return coverage === "viewport" ? plan : {...plan, channels: []};
    }
    const {selectedFeatureOptions, ...requestPlan} = plan;
    return {...requestPlan, channels: plan.channels.filter(channel => {
        const option = selectedFeatureOptions[channel.channelId];
        const followsSelection = option !== undefined && bindings[option] === true;
        return followsSelection === (coverage === "selected-feature");
    })};
}

/**
 * Draw all eligible vertices of each selected host. A vertex or one of its readings
 * identifies the same host as a feature pick. Keep IDs paired with their source
 * partition so two tiles containing the same canonical ID cannot select each other.
 */
export function planSelectedFeaturePoints(
    plan: StyleFilterPlan,
    features: readonly InteractionHighlightTarget[],
    sourceId: string
): RemoteInteractionHighlightPlan[] {
    if (!plan.channels.length) return [];
    const hostsByPartition = new Map<string, {partition: PartitionId; hosts: Set<string>}>();
    for (const feature of features) {
        const target = parseFeatureInspectionTarget(feature.featureId);
        if (target.scope !== "feature" && !(target.scope === "shapepoint" && target.sourceId === sourceId)) continue;
        const key = partitionKey(feature.partition);
        let group = hostsByPartition.get(key);
        if (!group) {
            group = {partition: feature.partition, hosts: new Set()};
            hostsByPartition.set(key, group);
        }
        group.hosts.add(target.baseFeatureId);
    }
    return [...hostsByPartition.values()].map(({partition, hosts}) => {
        const predicate = [...hosts].sort().map(id => `id == ${JSON.stringify(id)}`).join(" or ");
        // Mapget checks featureFilter before constructing any point/attribute context.
        // Its roots parameter addresses relation traversal, so it cannot scope these channels.
        const channels = plan.channels.map(channel => ({
            ...channel, featureFilter: restrictExpression(channel.featureFilter, predicate)
        }));
        return {plan: {...plan, channels}, partitions: [partition], sourceId, roots: []};
    });
}

/** Builds an entry restriction for one exact attribute target. */
function attributeEntryRestriction(
    target: ResolvedInteractionTarget & {
        inspectionTarget: Extract<FeatureInspectionTarget, { scope: "attribute" }>;
    }
): string {
    const conditions = [
        `$feature.id == ${JSON.stringify(target.inspectionTarget.baseFeatureId)}`,
        `$attributeIndex == ${target.inspectionTarget.attributeIndex}`
    ];
    if (target.inspectionTarget.validityIndex !== undefined) {
        conditions.push(
            "$hasValidity",
            `$validityIndex == ${target.inspectionTarget.validityIndex}`
        );
    }
    return `(${conditions.join(" and ")})`;
}

/** Builds an entry restriction for one explicitly selected relation row. */
function relationEntryRestriction(
    target: ResolvedInteractionTarget & {
        inspectionTarget: Extract<FeatureInspectionTarget, { scope: "relation" }>;
    }
): string {
    return `($source.id == ${JSON.stringify(
        target.inspectionTarget.baseFeatureId
    )} and $relationIndex == ${target.inspectionTarget.relationIndex})`;
}

/** Selects targets whose semantic scope can be consumed by one filter channel. */
function channelTargets(
    channel: FilterChannelDefinition,
    targets: readonly ResolvedInteractionTarget[]
): ResolvedInteractionTarget[] {
    if (channel.scope === "feature") {
        return targets.filter(target =>
            target.inspectionTarget.scope === "feature");
    }
    if (channel.scope === "attribute") {
        return targets.filter(target =>
            target.inspectionTarget.scope === "attribute");
    }
    if (channel.scope === "relation") {
        return targets.filter(target =>
            target.inspectionTarget.scope === "feature" ||
            target.inspectionTarget.scope === "relation");
    }
    if (channel.scope === "shapepoint" || channel.scope === "shapepoint-attribute")
        return targets.filter(target => target.inspectionTarget.scope === "shapepoint");
    return targets.filter(target => target.inspectionTarget.scope !== "shapepoint");
}

/**
 * Reports whether authored geometry exists for the exact target scope.
 *
 * Relation channels on a whole feature are additive visualization and do not
 * replace the local host-feature interaction effect.
 */
export function hasAuthoredInteractionHighlight(
    plan: StyleFilterPlan,
    feature: InteractionHighlightTarget
): boolean {
    const scope = parseFeatureInspectionTarget(feature.featureId).scope;
    return plan.channels.some(channel => channel.scope === scope ||
        (scope === "shapepoint" && channel.scope === "shapepoint-attribute"));
}

/** Restricts one cloned channel to the exact compatible semantic targets. */
function restrictChannel(
    channel: FilterChannelDefinition,
    targets: readonly ResolvedInteractionTarget[]
): ResolvedInteractionTarget[] {
    const remoteTargets = channelTargets(channel, targets);
    if (!remoteTargets.length) {
        return [];
    }

    const backendFeatureIds = [...new Set(remoteTargets.map(target =>
        target.inspectionTarget.baseFeatureId))];
    const featureRestriction = backendFeatureIds
        .map(featureId => `id == ${JSON.stringify(featureId)}`)
        .join(" or ");
    channel.featureFilter = restrictExpression(
        channel.featureFilter,
        featureRestriction
    );

    if (channel.scope === "attribute") {
        const entryRestriction = remoteTargets
            .filter((target): target is ResolvedInteractionTarget & {
                inspectionTarget: Extract<FeatureInspectionTarget, {
                    scope: "attribute";
                }>;
            } => target.inspectionTarget.scope === "attribute")
            .map(attributeEntryRestriction)
            .join(" or ");
        channel.entryFilter = restrictExpression(
            channel.entryFilter,
            entryRestriction
        );
    } else if (channel.scope === "shapepoint" || channel.scope === "shapepoint-attribute") {
        const selected = remoteTargets.flatMap(({inspectionTarget: point}) => {
            if (point.scope !== "shapepoint") return [];
            const terms = [`$feature.id == ${JSON.stringify(point.baseFeatureId)}`,
                `$geometryOrdinal == ${point.geometryOrdinal}`, `$pointIndex == ${point.pointIndex}`];
            const sample = point.sampleLocator;
            if (channel.scope === "shapepoint-attribute" && sample) {
                terms.push(`$attributeIndex == ${sample.attributeIndex}`,
                    `$fieldName == ${JSON.stringify(sample.fieldName)}`, `$candidateIndex == ${sample.candidateIndex}`);
            }
            return [`(${terms.join(" and ")})`];
        });
        channel.entryFilter = restrictExpression(channel.entryFilter, selected.join(" or "));
    } else if (channel.scope === "relation") {
        const exactRelationTargets = remoteTargets.filter(
            (target): target is ResolvedInteractionTarget & {
                inspectionTarget: Extract<FeatureInspectionTarget, {
                    scope: "relation";
                }>;
            } => target.inspectionTarget.scope === "relation"
        );
        // Whole-feature traversal and exact rows are planned separately so
        // a feature selection cannot remove another target's row restriction.
        if (exactRelationTargets.length) {
            const entryRestriction = exactRelationTargets
                .map(relationEntryRestriction)
                .join(" or ");
            channel.entryFilter = restrictExpression(
                channel.entryFilter,
                entryRestriction
            );
        }
    }
    return remoteTargets;
}

/**
 * Produces the remote portions of a hybrid highlight presentation.
 *
 * Whole-feature relation traversal must not share an entry filter or roots
 * with exact relation rows. Keep these in separate plans, preserving recursive
 * traversal without broadening another selected feature's exact row.
 */
export function planRemoteInteractionHighlights(
    rawPlan: StyleFilterPlan,
    features: readonly InteractionHighlightTarget[],
    options: RemoteInteractionHighlightOptions = {}
): RemoteInteractionHighlightPlan[] {
    const targets: ResolvedInteractionTarget[] = features
        .map(feature => ({
            ...feature,
            inspectionTarget: parseFeatureInspectionTarget(feature.featureId)
        }));
    const ordinaryTargets = targets.filter(target => target.inspectionTarget.scope !== "shapepoint");
    let targetGroups = [ordinaryTargets];
    if (rawPlan.channels.some(channel => channel.scope === "relation")) {
        const wholeFeatures = targets.filter(target =>
            target.inspectionTarget.scope === "feature");
        const wholeFeatureKeys = new Set(wholeFeatures.map(interactionTargetKey));
        const exactRows = ordinaryTargets.filter(target =>
            target.inspectionTarget.scope !== "feature" &&
            // A whole feature already requests this row's authored relations.
            !(target.inspectionTarget.scope === "relation" &&
                wholeFeatureKeys.has(interactionTargetKey({
                    mapTileKey: target.mapTileKey,
                    featureId: target.inspectionTarget.baseFeatureId
                }))));
        targetGroups = [wholeFeatures, exactRows];
    }
    // Vertex ordinals are local to a host in one datasource and partition.
    const pointsByPartitionAndSource = new Map<string, ResolvedInteractionTarget[]>();
    for (const target of targets) {
        const point = target.inspectionTarget;
        if (point.scope !== "shapepoint") continue;
        const key = JSON.stringify([target.mapTileKey, point.sourceId]);
        const group = pointsByPartitionAndSource.get(key) ?? [];
        group.push(target);
        pointsByPartitionAndSource.set(key, group);
    }
    targetGroups.push(...pointsByPartitionAndSource.values());
    return targetGroups.flatMap(group => {
        const plan = planRemoteInteractionHighlight(rawPlan, group, options);
        return plan ? [plan] : [];
    });
}

/** Builds one scope-compatible plan without mutating the authored style. */
function planRemoteInteractionHighlight(
    rawPlan: StyleFilterPlan,
    targets: readonly ResolvedInteractionTarget[],
    options: RemoteInteractionHighlightOptions
): RemoteInteractionHighlightPlan | null {
    if (!targets.length) {
        return null;
    }
    const plan = structuredClone(rawPlan);
    const admittedTargetKeys = new Set<string>();
    plan.channels = plan.channels.filter(channel => {
        // A local host highlight cannot supply its authored relation targets.
        // Keep those channels while avoiding duplicate exact-target geometry.
        const remoteTargets = targets.filter(target =>
            (channel.scope === "relation" &&
                target.inspectionTarget.scope === "feature") ||
            !options.localTargetKeys?.has(interactionTargetKey(target)));
        const admittedTargets = restrictChannel(channel, remoteTargets);
        admittedTargets.forEach(target =>
            admittedTargetKeys.add(interactionTargetKey(target)));
        return admittedTargets.length > 0;
    });
    if (!plan.channels.length) {
        return null;
    }

    const admittedTargets = targets.filter(target =>
        admittedTargetKeys.has(interactionTargetKey(target)));
    const partitions = [...new Map(admittedTargets.map(target => [
        partitionKey(target.partition),
        target.partition
    ])).values()];
    const needsRoots = plan.channels.some(channel =>
        channel.scope === "relation");
    const roots = new Map<string, {
        partition: PartitionId;
        featureId: string;
    }>();
    if (needsRoots) {
        for (const target of admittedTargets) {
            if (target.inspectionTarget.scope !== "feature" &&
                target.inspectionTarget.scope !== "relation") {
                continue;
            }
            const root = {
                partition: target.partition,
                featureId: target.inspectionTarget.baseFeatureId
            };
            roots.set(
                `${partitionKey(root.partition)}\n${root.featureId}`,
                root
            );
        }
    }
    return {
        plan,
        partitions,
        ...(admittedTargets[0].inspectionTarget.scope === "shapepoint" ? {sourceId: admittedTargets[0].inspectionTarget.sourceId} : {}),
        roots: [...roots.values()]
    };
}
