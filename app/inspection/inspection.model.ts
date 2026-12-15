import type { AppDialogLayout } from "../layout/layout.model";

export const MAX_SIMULTANEOUS_INSPECTIONS = 50;

export const DEFAULT_DRILL_PICK_RADIUS = 3;

export const MIN_DRILL_PICK_RADIUS = 1;

export const MAX_DRILL_PICK_RADIUS = 10;

export const MAX_COMPARE_PANELS = 4;

export const DEFAULT_HIGHLIGHT_COLORS = [
    "#fff314",
    "#4ad6d6",
    "#8f52ff",
    "#ff1212",
    "#3474ff",
    "#ff04d6",
    "#ffa600",
    "#b3ff99",
    "#ccefff",
    "#58cf08"
]

/** Click target metadata emitted by C++ for propagated scalar value pills. */
export interface InspectionValueBubble {
    label: string;
    targetNodeId?: string;
    hoverTargetNodeId?: string;
    kind?: string;
    colorKey?: string;
    children?: InspectionValueBubble[];
}

/** Canonical frontend selection identity for one feature inside one map tile. */
export interface TileFeatureId {
    featureId: string;
    mapTileKey: string;
}

/** The picked row or inspection snapshot can supply the original vertex without a backend request.
 * Only mapTileKey and featureId belong to a persisted selection. */
export interface HoveredFeature extends TileFeatureId {
    vertexPosition?: [number, number, number];
    /** Flat name, value, unit triples from the picked point, in source order. */
    pointValues?: readonly unknown[];
}

/** One ordered SIMFIL field shown in the map feature-hover popover. */
export interface HoverLabelFieldConfig {
    expression: string;
    customExpression: boolean;

    /** Optional short key shown next to the value; the expression leaf is used when absent. */
    displayKey?: string;
}

/** Derives the concise key used for a hover field when no override was configured. */
export function defaultHoverLabelFieldKey(expression: string): string {
    const trimmed = expression.trim();
    const leaf = trimmed.split(".").filter(segment => segment.length).at(-1);
    return leaf ?? trimmed;
}

/** Initial hover overlay preserves the previous feature-id-only behavior. */
export const DEFAULT_HOVER_LABEL_FIELDS: HoverLabelFieldConfig[] = [{
    expression: "id",
    customExpression: false
}];

/** Selection payload used for source-data/meta-data rows that are not regular features. */
export interface SelectedSourceData {
    mapTileKey: string;
    address?: bigint;
}

/** Runtime model for one inspection panel, docked or floating. */
export interface InspectionPanelModel<FeatureRepresentation> {
    id: number;
    /** Logical request owner, separate from canonical feature identity. */
    requestViewId?: string;
    /** Spatial policy generation used to resolve this panel’s targets. */
    requestRevision?: string;
    features: FeatureRepresentation[];
    locked: boolean;
    focused?: boolean;
    size: [number, number];
    sourceData?: SelectedSourceData;
    color: string;
    undocked: boolean;

    /** Runtime-only marker used while feature identities are resolving into inspectable wrappers. */
    loading?: boolean;
    /** Exact vertex selections whose original source partition could no longer be opened. */
    unavailablePoints?: string[];

    /** Runtime-only failed resolution; saved identities remain in InspectionState. */
    resolutionFailure?: {message: string; targets: TileFeatureId[]; catalogSignature: string; outsideSpatialExtent?: boolean};
}

/** Transient expansion state for one mounted inspection tree. */
export type InspectionTreeExpansionSnapshot = Map<string, boolean | undefined>;

/** Transient inspection-tree UI state kept while moving panels between docked and floating hosts. */
export interface InspectionTreeExpansionState {
    expandedNodes: InspectionTreeExpansionSnapshot;
    fullExpansionActive: boolean;
    expansionSnapshotBeforeFullExpand?: InspectionTreeExpansionSnapshot;
    fullCollapseActive: boolean;
    expansionSnapshotBeforeFullCollapse?: InspectionTreeExpansionSnapshot;
}

/** Persisted layout for floating inspection dialogs, including dock preference. */
export interface InspectionDialogLayout extends AppDialogLayout {
    panelId: number;
    slot: number;
}

/** One selectable comparison candidate for the inspection comparison dialog. */
export interface InspectionComparisonEntry {
    panelId: number;
    mapId: string;
    label: string;
    featureIds: TileFeatureId[];
}

/** Complete model for the inspection comparison dialog. */
export interface InspectionComparisonModel {
    base: InspectionComparisonEntry;
    others: InspectionComparisonEntry[];
}

/** Command-style option that can populate an inspection comparison slot. */
export interface InspectionComparisonOption {
    label: string;
    value: number;
}
