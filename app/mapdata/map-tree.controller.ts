/**
 * Behavior behind the map panel's current logical map/layer tree.
 * MapDataService supplies and replaces this controller through maps$; the panel
 * renders its per-view projections. The service also owns subscription teardown.
 */
import {
    DataSourceCatalogStatus,
    CoverageRectItem,
    LayerInfoItem,
    MapInfoItem,
    isDataSourceCatalogEntryReady,
    dataSourceProgressPercent,
    sortDataSourceCatalogEntries
} from "./source-catalog.model";
import { Subject, Subscription } from "rxjs";
import { filter, take } from "rxjs/operators";
import {
    clampTileGridLevel,
    clampTileGridOpacity,
    normalizeMapColor,
    DEFAULT_TILE_GRID_COLOR,
    TileGridMode
} from "../mapview/mapview.model";
import { MapViewState } from "../mapview/mapview.state";
import { AppStateService } from "../appstate/appstate.service";
import { LayerPresetRef } from "../mapstyle/layer-preset.model";
import { MapPresetDefinition, MapPresetLayer } from "../mapstyle/map-preset.model";
import {
    MapPresetService,
    NO_PRESET_ID,
    ResolvedLayerPreset
} from "../mapstyle/map-preset.service";
import { MapStyleService } from "../mapstyle/mapstyle.service";
import { ErdblickStyle, FeatureStyleOptionWithStringType } from "../mapstyle/mapstyle.model";
import { LayerViewConfig } from "./map-layer-state.model";
import { MapDataState } from "./mapdata.state";

/** Removes the synthetic group prefix from nested map ids for tree display. */
export function removeGroupPrefix(id: string) {
    if (id.includes('/')) {
        const pureId = id.split('/').at(-1);
        return pureId ? pureId : id;
    }
    return id;
}

/** Tree node that mirrors one style option entry for a concrete map/layer pairing. */
export class StyleOptionNode {
    id: string;
    type: string;
    key: string;
    info: FeatureStyleOptionWithStringType;
    mapId: string;
    layerId: string;
    value: (boolean | number | string)[] = [];
    shortStyleId: string;
    styleId: string;

    /** Builds the stable key used by the tree and persisted style option state. */
    constructor(
        mapId: string,
        layerId: string,
        definition: FeatureStyleOptionWithStringType,
        styleId: string,
        shortStyleId: string
    ) {
        this.id = definition.id;
        this.shortStyleId = shortStyleId;
        this.styleId = styleId;
        this.type = definition.type as string;
        this.info = definition;
        this.mapId = mapId;
        this.layerId = layerId;
        this.key = `${mapId}/${layerId}/${shortStyleId}/${definition.id}`;
    }
}

/** Shorten catalog captions only at a format boundary. Keys and style IDs remain unchanged. */
function presetCaption(name: string, format: string): string {
    if (!format || !name.toLowerCase().startsWith(format.toLowerCase())) return name;
    const rest = name.slice(format.length);
    const caption = rest.replace(/^[\s/:–—-]+/, "");
    return caption && caption !== rest ? caption : name;
}

/** False is a visibility command. It can never collide with an authored preset ID. */
export interface PresetChoice {
    label: string;
    value: string | false;
    disabled?: boolean;
}

const disabledChoice: PresetChoice = {label: "Disabled", value: false};
const visibilityChoices: PresetChoice[] = [{label: "Enabled", value: NO_PRESET_ID}, disabledChoice];

/** Shorten captions while keeping the style qualification for ambiguous names. */
function layerPresetOptions(presets: ResolvedLayerPreset[], format: string) {
    if (!presets.length) return visibilityChoices;
    const names = presets.map(preset => presetCaption(preset.name, format));
    const byName = Map.groupBy(names, name => name);
    return [
        {label: "Custom options", value: NO_PRESET_ID},
        ...presets.map((preset, index) => {
            const name = names[index];
            // Only qualify ambiguous captions in the collapsed layer's combined list.
            const label = byName.get(name)!.length > 1 ? `${presetCaption(preset.styleId, format)} — ${name}` : name;
            return {label, value: preset.key};
        }),
        disabledChoice
    ];
}

/** All sheets share one qualified layer preset. Each view folds its own style boxes. */
export class LayerPresetNode {
    readonly id = "layer-preset";
    readonly type = "Preset";
    readonly key: string;
    readonly mapId: string;
    readonly layerId: string;
    readonly presets: ResolvedLayerPreset[];
    readonly selectOptions: PresetChoice[];
    selectedPresetKeys: string[] = [];
    readonly collapsedStyles: Set<string>[] = [];

    /** Creates the stable leading control row for one map/layer option list. */
    constructor(
        mapId: string,
        layerId: string,
        presets: ResolvedLayerPreset[],
        readonly styleIds: string[] = [],
        readonly format = ""
    ) {
        this.mapId = mapId;
        this.layerId = layerId;
        this.key = `${mapId}/${layerId}/layer-preset`;
        this.presets = presets;
        this.selectOptions = layerPresetOptions(presets, format);
    }
}

/** Identifies one concrete layer in one view for post-transaction preset inference. */
export function layerPresetInferenceKey(viewIndex: number, mapId: string, layerId: string): string {
    return `${viewIndex}\u0000${mapId}\u0000${layerId}`;
}

/**
 * Selects the unique most-specific preset matching the current option state.
 * A current preset wins only an equal-specificity tie; catalog order never breaks ambiguity.
 */
export function bestMatchingLayerPreset(
    presets: readonly ResolvedLayerPreset[],
    options: readonly StyleOptionNode[],
    viewIndex: number,
    currentKey: string
): ResolvedLayerPreset | undefined {
    const matches = presets.filter(preset => preset.values.every(value => {
        const option = options.find(candidate =>
            candidate.styleId === preset.styleId && candidate.id === value.optionId);
        return option?.value[viewIndex] === value.value;
    }));
    if (!matches.length) {
        return undefined;
    }
    const mostSpecificCount = Math.max(...matches.map(preset => preset.values.length));
    const mostSpecific = matches.filter(preset => preset.values.length === mostSpecificCount);
    if (mostSpecific.length === 1) {
        return mostSpecific[0];
    }
    return mostSpecific.find(preset => preset.key === currentKey);
}

export type LayerTreeChildNode = LayerPresetNode | StyleOptionNode;

/** Narrows a layer child to an actual style option rather than its preset control row. */
export function isStyleOptionNode(node: LayerTreeChildNode): node is StyleOptionNode {
    return node instanceof StyleOptionNode;
}

/** Narrows a layer child to its preset control row. */
export function isLayerPresetNode(node: LayerTreeChildNode): node is LayerPresetNode {
    return node instanceof LayerPresetNode;
}

/** Returns only renderable style-option children from one feature-layer node. */
export function layerStyleOptions(layer: LayerTreeNode): StyleOptionNode[] {
    return layer.children.filter(isStyleOptionNode);
}

/** Returns the layer-wide preset selector, including layers with standard options only. */
export function layerPresetNode(layer: LayerTreeNode): LayerPresetNode | undefined {
    return layer.children.find(isLayerPresetNode);
}

/** Tree node that represents one feature layer and the per-view controls attached to it. */
export class LayerTreeNode {
    id: string;
    type: string;
    info: LayerInfoItem & {zoomLevels: number[]; zoomLevelsKnown: boolean};
    displayLabel: string;
    labelIsSet: boolean;
    mapId: string;
    key: string;
    viewConfig: LayerViewConfig[] = [];  // This is an array, because the values are stored per MapView.
    children: LayerTreeChildNode[] = [];
    expanded = false;

    /** Wraps raw layer metadata into the structure consumed by the map tree. */
    constructor(layerInfo: LayerInfoItem, mapId: string) {
        const zoomLevels = [...new Set(layerInfo.zoomLevels ?? [])].sort((a, b) => a - b);
        this.info = {...layerInfo, zoomLevels, zoomLevelsKnown: layerInfo.zoomLevelsKnown ?? zoomLevels.length > 0};
        this.mapId = mapId;
        this.id = layerInfo.layerId;
        this.displayLabel = layerInfo.layerLabel?.trim() || this.id;
        this.labelIsSet = !!layerInfo.layerLabel?.trim();
        this.key = `${mapId}/${layerInfo.layerId}`;
        this.type = layerInfo.type;
    }

    supportsLevel(level: number): boolean {
        return !this.info.zoomLevelsKnown || this.info.zoomLevels.includes(level);
    }

    /** At a gap, step to the next listed level in the user's direction of travel. */
    manualLevel(requested: number, increasing = false): number {
        const levels = this.info.zoomLevels;
        if (!levels.length || !this.info.zoomLevelsKnown) return requested;
        return increasing
            ? (levels.find(level => level >= requested) ?? levels[levels.length - 1])
            : (levels.findLast(level => level <= requested) ?? levels[0]);
    }
}

/** Tree node for one map entry, including its feature layers and per-view visibility state. */
export class MapTreeNode {
    id: string;
    type: string = "Map";
    info: MapInfoItem;
    displayLabel: string;
    labelIsSet: boolean;
    key: string;
    onlyFeatureLayers: LayerTreeNode[];
    layers: Map<string, LayerTreeNode> = new Map();
    expanded?: boolean;
    visible: boolean[] = [];  // This is an array, because the values are stored per MapView.
    mapPresets: MapPresetDefinition[] = [];
    mapPresetOptions: PresetChoice[] = visibilityChoices;
    selectedMapPresetIds: string[] = [];

    /** Materializes layer child nodes once so the tree can be reconfigured without rebuilding metadata. */
    constructor(mapInfo: MapInfoItem) {
        this.info = mapInfo;
        this.key = mapInfo.mapId;
        this.id = mapInfo.mapId;
        this.displayLabel = mapInfo.mapLabel?.trim() || mapInfo.displayName || removeGroupPrefix(this.id);
        this.labelIsSet = !!mapInfo.mapLabel?.trim();
        this.layers = new Map(Object.entries(mapInfo.layers).map(([_, layerInfo]) =>
            [layerInfo.layerId, new LayerTreeNode(layerInfo, mapInfo.mapId)])
        );
        this.onlyFeatureLayers = Array.from(this.layers.values().filter(layer => layer.type !== "SourceData"));
    }

    /** Returns the feature-layer children that PrimeNG renders beneath this map node. */
    get children() {
        return this.onlyFeatureLayers;
    }

    /**
     * Recomputes per-view map visibility from the child layer switches.
     * The parent checkbox reflects whether any child is enabled in the view.
     */
    updateVisibilityFromChildren(numViews: number) {
        this.visible = Array.from({length: numViews}, (_, index) =>
            this.onlyFeatureLayers.some(layer => layer.viewConfig[index]?.visible));
        // Start active maps open. Subsequent visibility changes preserve the user's expansion.
        this.expanded ??= this.visible.some(Boolean);
    }

    /** Iterates every feature layer below this map node. */
    *allFeatureLayers() {
        for (const child of this.children) {
            yield child;
        }
    }
}

/** Tree node for synthetic folder/group entries derived from slash-separated map ids. */
export class GroupTreeNode {
    id: string;
    key: string;
    type: string = "Group";
    children: Array<GroupTreeNode | MapTreeNode> = [];
    expanded: boolean = true;
    visible: boolean[] = [];  // This is an array, because the values are stored per MapView.

    /** Preserves the full group path as both key and id so nested lookup stays unambiguous. */
    constructor(key: string) {
        this.key = key;
        this.id = key;  // FIXME removeGroupPrefix(key); ???
    }

    /** Iterates every feature layer nested anywhere below this group. */
    *allFeatureLayers(): IterableIterator<LayerTreeNode> {
        for (const child of this.children) {
            yield* child.allFeatureLayers();
        }
    }

    /** Recomputes aggregate visibility from the group's descendant maps and child groups. */
    updateVisibilityFromChildren(numViews: number) {
        // Set the visibility state for this group node for each view,
        // based on the view config state of the maps. We must assume
        // that all maps have the same number of view config entries.
        if (!this.children.length) {
            this.visible = Array.from({ length: numViews }, () => false);
            return;
        }
        this.visible = Array.from({ length: numViews }, () => false);
        for (const child of this.children) {
            child.updateVisibilityFromChildren(numViews);
            this.visible = this.visible.map((v, i) => v || child.visible[i]);
        }
    }
}

/** Each stylesheet has its own heading, but the layer still owns one qualified preset selection. */
export class StylePresetRow {
    readonly id = "layer-preset";
    readonly type = "Preset";
    readonly key: string;
    readonly selectOptions: PresetChoice[];
    readonly selected?: ResolvedLayerPreset;
    readonly showOptions: boolean;

    constructor(
        readonly layer: LayerPresetNode,
        readonly styleId: string,
        readonly presets: ResolvedLayerPreset[],
        readonly hasOptions: boolean,
        viewIndex: number,
        revealMatch: boolean
    ) {
        this.key = `${layer.key}/${styleId}`;
        this.selectOptions = layerPresetOptions(presets, layer.format);
        this.selected = presets.find(preset => preset.key === layer.selectedPresetKeys[viewIndex]);
        this.showOptions = hasOptions && (revealMatch || !layer.collapsedStyles[viewIndex]?.has(styleId));
    }
}

type MapTreeSourceNode = GroupTreeNode | MapTreeNode | LayerTreeNode | StylePresetRow | StyleOptionNode;

/**
 * Presentation-only tree node consumed by the map panel while a filter is active.
 * Mutable map, layer, and style-option state remains shared with the canonical source node.
 */
export interface MapTreeViewNode {
    id: string;
    key: string;
    type: string;
    label?: string;
    mapIds?: string[];
    indeterminate?: boolean[];
    expanded?: boolean;
    children?: MapTreeViewNode[];
    visible?: boolean[];
    viewConfig?: LayerViewConfig[];
    value?: Array<boolean | number | string>;
    canFocus?: boolean;
    isDrawing?: boolean;
    rowPreset?: LayerPresetNode;
    hasIncompleteSpatialExtent?: boolean;
}

/** Returns the source children of a branch node without manufacturing children for leaves. */
function mapTreeNodeChildren(
    node: MapTreeSourceNode,
    viewIndex: number,
    query: string
): MapTreeSourceNode[] | undefined {
    if (node instanceof LayerTreeNode) {
        const presetNode = layerPresetNode(node);
        const options = layerStyleOptions(node);
        if (!presetNode) return options;
        const presetsBySheet = Map.groupBy(presetNode.presets, preset => preset.styleId);
        const optionsBySheet = Map.groupBy(options, option => option.styleId);
        const rows: MapTreeSourceNode[] = [];
        for (const styleId of presetNode.styleIds) {
            const sheetOptions = optionsBySheet.get(styleId) ?? [];
            const revealMatch = !!query && sheetOptions.some(option => mapTreeNodeMatches(option, query));
            const row = new StylePresetRow(presetNode, styleId, presetsBySheet.get(styleId) ?? [],
                sheetOptions.length > 0, viewIndex, revealMatch);
            rows.push(row);
            if (row.showOptions) rows.push(...sheetOptions);
        }
        return rows;
    }
    if (node instanceof MapTreeNode) {
        // The internal Drawing partition remains in the canonical tree for styling/visibility.
        // Local maps expose its controls directly, without an artificial layer row.
        return node.children.flatMap<MapTreeSourceNode>(layer => node.info.origin === "virtual" && layer.id === "Drawing"
            ? layerStyleOptions(layer) : [layer]);
    }
    if (node instanceof GroupTreeNode) {
        return node.children.filter(child => !(child instanceof MapTreeNode && child.info.transient));
    }
    return undefined;
}

/** Matches the identifiers rendered by the map tree and the human label of style options. */
function mapTreeNodeMatches(node: MapTreeSourceNode, query: string): boolean {
    if (node instanceof MapTreeNode && node.info.displayName?.toLocaleLowerCase().includes(query)) return true;
    if (node instanceof StyleOptionNode) {
        return node.id.toLocaleLowerCase().includes(query)
            || node.info.label.toLocaleLowerCase().includes(query);
    }
    if (node instanceof StylePresetRow) {
        return node.styleId.toLocaleLowerCase().includes(query) || node.presets.some(preset =>
            preset.id.toLocaleLowerCase().includes(query)
            || preset.name.toLocaleLowerCase().includes(query));
    }
    if (node instanceof MapTreeNode && node.mapPresets.some(preset =>
        preset.id.toLocaleLowerCase().includes(query)
        || preset.name.toLocaleLowerCase().includes(query))) {
        return true;
    }
    return node.id.toLocaleLowerCase().includes(query)
        || ((node instanceof MapTreeNode || node instanceof LayerTreeNode)
            && node.displayLabel.toLocaleLowerCase().includes(query));
}

/** Clones a complete display subtree while retaining references to its underlying control state. */
function cloneMapTreeSubtree(
    node: MapTreeSourceNode,
    viewIndex: number,
    query: string
): MapTreeViewNode {
    const children = mapTreeNodeChildren(node, viewIndex, query);
    if (children === undefined) {
        return { ...node };
    }
    return {
        ...node,
        rowPreset: node instanceof LayerTreeNode ? layerPresetNode(node) : undefined,
        children: children.map(child => cloneMapTreeSubtree(child, viewIndex, query))
    };
}

/**
 * Filters one branch recursively.
 * Ancestors of descendant matches are expanded only in the cloned presentation tree.
 */
function filterMapTreeNode(
    node: MapTreeSourceNode,
    query: string,
    viewIndex: number
): MapTreeViewNode | null {
    // Lenient matching keeps a directly matched map or branch complete, just like PrimeNG's tree filter.
    if (mapTreeNodeMatches(node, query)) {
        return cloneMapTreeSubtree(node, viewIndex, query);
    }

    const children = mapTreeNodeChildren(node, viewIndex, query);
    if (!children?.length) {
        return null;
    }

    const filteredChildren: MapTreeViewNode[] = [];
    let heading: StylePresetRow | undefined;
    for (const child of children) {
        if (child instanceof StylePresetRow) heading = child;
        const filteredChild = filterMapTreeNode(child, query, viewIndex);
        if (filteredChild !== null) {
            // Keep the sheet title and editor with options found by the filter.
            if (heading && child instanceof StyleOptionNode) filteredChildren.push({...heading});
            heading = undefined;
            filteredChildren.push(filteredChild);
        }
    }
    if (!filteredChildren.length) {
        return null;
    }

    return {
        ...node,
        children: filteredChildren,
        expanded: true
    };
}

/**
 * Builds the map panel's filtered view without changing datasource or per-view map state.
 * An empty query restores the expansion state of the canonical branch nodes.
 */
export function filterMapTreeNodes(
    nodes: Array<GroupTreeNode | MapTreeNode>,
    filterText: string,
    viewIndex = 0,
    groupByOrigin = false,
    originExpansion: Readonly<Record<string, boolean>> = {}
): MapTreeViewNode[] {
    nodes = nodes.filter(node => !(node instanceof MapTreeNode && node.info.transient));
    const query = filterText.trim().toLocaleLowerCase();
    if (groupByOrigin) {
        return ["Local", "Remote"].flatMap(label => {
            const local = label === "Local", key = "origin:" + label.toLowerCase();
            const groupQuery = label.toLowerCase().includes(query) ? "" : query;
            const project = (node: GroupTreeNode | MapTreeNode, text: string): MapTreeViewNode[] => {
                if (node instanceof MapTreeNode) {
                    if (node.info.transient || (node.info.origin === "virtual") !== local) return [];
                    const filtered = text ? filterMapTreeNode(node, text, viewIndex) : cloneMapTreeSubtree(node, viewIndex, text);
                    return filtered ? [filtered] : [];
                }
                const children = node.children.flatMap(child => project(child, mapTreeNodeMatches(node, text) ? "" : text));
                if (!children.length) return [];
                // Keep existing folder nesting inside each origin group.
                return [{...node, children, ...(text ? {expanded: true} : {})}];
            };
            const children = nodes.flatMap(node => project(node, groupQuery));
            if (!children.length) return [];
            const maps: MapTreeViewNode[] = [];
            const collect = (node: MapTreeViewNode): void => {
                if (node.type === "Map") maps.push(node);
                else node.children?.forEach(collect);
            };
            children.forEach(collect);
            const viewCount = Math.max(1, ...maps.map(node => node.visible?.length ?? 0));
            return [{id: key, key, type: "OriginGroup", label, children, mapIds: maps.map(node => node.id),
                expanded: !!query || originExpansion[key] !== false,
                visible: Array.from({length: viewCount}, (_, index) => maps.every(node => node.visible?.[index])),
                indeterminate: Array.from({length: viewCount}, (_, index) =>
                    maps.some(node => node.visible?.[index]) && !maps.every(node => node.visible?.[index]))}];
        });
    }
    if (!query) {
        return nodes.map(node => cloneMapTreeSubtree(node, viewIndex, query));
    }

    const filteredNodes: MapTreeViewNode[] = [];
    for (const node of nodes) {
        const filteredNode = filterMapTreeNode(node, query, viewIndex);
        if (filteredNode !== null) {
            filteredNodes.push(filteredNode);
        }
    }
    return filteredNodes;
}

export interface SyncViewsResult {
    styleOptionChanges: Array<[StyleOptionNode, number]>;
    viewConfigChanged: boolean;
}

/** One map-preset component resolved against a concrete map and active style catalog. */
export interface ResolvedMapPresetComponent {
    definition: MapPresetLayer;
    layer: LayerTreeNode;
    preset: ResolvedLayerPreset;
}

/**
 * Holds the map/layer/style tree shown in the maps panel.
 * The tree owns UI grouping and cached controls. Durable per-view values belong
 * to MapDataState and MapViewState.
 */
export class MapLayerTree {
    nodes: (GroupTreeNode | MapTreeNode)[] = [];

    /** Announces changes to this tree’s configured style options. */
    readonly presentationChanged = new Subject<void>();
    private mapsForMapIds: Map<string, MapTreeNode> = new Map();
    private sizeOfTree: number = 0;
    private readonly subscriptions = new Subscription();

    /** Builds the tree and keeps it synchronized with app state and the loaded style sheets. */
    constructor(
        mapInfo: MapInfoItem[],
        private stateService: AppStateService,
        private styleService: MapStyleService,
        private mapPresetService: MapPresetService,
        public readonly viewSettings: MapViewState,
        public readonly layerState: MapDataState) {
        this.initializeMapGroups(mapInfo);
        this.subscriptions.add(
            this.stateService.ready.pipe(filter(ready => ready), take(1))
                .subscribe(() => this.refreshStyleOptions())
        );
        this.subscriptions.add(this.styleService.styleGroups.subscribe(() => this.refreshStyleOptions()));
        this.subscriptions.add(this.mapPresetService.presets$.subscribe(() => this.refreshStyleOptions()));
        // Refresh cached controls during membership notification, before completed
        // observers clone the tree for display. All per-view owner values are
        // already staged together; the numeric count projection arrives too late.
        this.subscriptions.add(this.viewSettings.viewIdsState.subscribe(() => {
            this.configureTreeParameters();
        }));
    }

    /** Releases state and style subscriptions when the datasource catalog replaces this tree. */
    destroy(): void {
        this.subscriptions.unsubscribe();
        this.presentationChanged.complete();
    }

    /** Publishes a complete option update to panels observing this particular tree. */
    private refreshStyleOptions(): void {
        this.initializeStyleOptions([...this.styleService.styles.values()]);
        this.configureTreeParameters();
        this.presentationChanged.next();
    }

    /** Exposes the flat map lookup used by callers that already know the map id. */
    get maps() {
        return this.mapsForMapIds;
    }

    /** Returns the approximate node count for diagnostics and tree heuristics. */
    get size() {
        return this.sizeOfTree;
    }

    /**
     * Builds the nested group/map structure from the backend `/sources` response.
     * Group nodes are synthetic and derived solely from slash-separated map ids.
     */
    private initializeMapGroups(mapInfo: MapInfoItem[]) {
        const groups = new Map<string, GroupTreeNode>();
        const rootNodes: Array<GroupTreeNode | MapTreeNode> = [];

        const getOrCreateGroupByPath = (path: string): GroupTreeNode => {
            const segments = path.split('/');
            let currentPath = segments[0];
            let currentGroup: GroupTreeNode;
            if (groups.has(currentPath)) {
                currentGroup = groups.get(currentPath)!;
            } else {
                currentGroup = new GroupTreeNode(currentPath);
                this.sizeOfTree++;
                groups.set(currentPath, currentGroup);
                rootNodes.push(currentGroup);
            }
            for (let i = 1; i < segments.length; ++i) {
                currentPath = `${currentPath}/${segments[i]}`;
                let found: GroupTreeNode | null = null;
                for (const child of currentGroup.children) {
                    if ((child as any).type === "Group" && (child as GroupTreeNode).id === currentPath) {
                        found = child as GroupTreeNode;
                        break;
                    }
                }
                if (!found) {
                    found = new GroupTreeNode(currentPath);
                    this.sizeOfTree++;
                    currentGroup.children.push(found);
                }
                currentGroup = found;
            }
            return currentGroup;
        };

        // Build nested groups
        for (const mapItem of mapInfo) {
            if (mapItem.mapId.includes('/')) {
                const parentPath = mapItem.mapId.split('/').slice(0, -1).join('/');
                const currentGroup = getOrCreateGroupByPath(parentPath);
                const mapNode = new MapTreeNode(mapItem);
                this.sizeOfTree += 1 + mapNode.layers.size;
                this.maps.set(mapItem.mapId, mapNode);
                currentGroup.children.push(mapNode);
            } else {
                const mapNode = new MapTreeNode(mapItem);
                this.sizeOfTree += 1 + mapNode.layers.size;
                this.maps.set(mapItem.mapId, mapNode);
                rootNodes.push(mapNode);
            }
        }

        this.nodes = rootNodes;
    }

    /** Rebuilds the style-option children for every layer from the currently visible style sheets. */
    private initializeStyleOptions(styleSheets: ErdblickStyle[]) {
        for (const map of this.maps.values()) {
            const format = map.info.mapFormat?.name?.trim() ?? "";
            for (const layer of map.allFeatureLayers()) {
                // A sheet still has an editor and a heading when it declares no options (e.g. POI).
                const sheets = styleSheets.filter(style =>
                    style.visible && style.featureLayerStyle?.hasLayerAffinity(layer.id));
                // The built-in fallback colour only affects objects that lack a colour.
                const usesOwnColors = map.info.origin === "virtual" && layer.id === "Drawing"
                    && map.info.drawingMissingColorCount === 0;
                const options = sheets.flatMap(style => style.options
                    .filter(option => !option.internal && !(usesOwnColors && option.id === "drawingColor"
                        && !style.imported && !style.modified && /(?:^|\/)drawing-style\.yaml(?:[?#]|$)/.test(style.url)))
                    .map(option => new StyleOptionNode(layer.mapId, layer.id, option, style.id, style.shortId)));
                const presets = this.mapPresetService.presetsForLayer(layer.id, options);
                // Keep the layer's presets first. A shared overlay with only internal
                // options (such as Highlights) should never displace the layer's controls.
                const styleIds = new Set(presets.map(preset => preset.styleId));
                for (const option of options) styleIds.add(option.styleId);
                for (const sheet of sheets) styleIds.add(sheet.id);
                const presetNode = new LayerPresetNode(layer.mapId, layer.id, presets, [...styleIds], format);
                layer.children = [presetNode, ...options];
            }
            // Partial compositions can become equivalent on maps that omit one of their layers.
            const resolvedSignatures = new Set<string>();
            map.mapPresets = this.mapPresetService.presets.filter(preset => {
                if (!this.mapPresetService.isAvailable(preset)) {
                    return false;
                }
                const components = this.resolveMapPresetComponents(map, preset);
                if (!components) {
                    return false;
                }
                const signature = components.map(component =>
                    `${component.layer.id}\u0000${component.preset.key}`).sort().join("\u0001");
                if (resolvedSignatures.has(signature)) {
                    return false;
                }
                resolvedSignatures.add(signature);
                return true;
            });
            map.mapPresetOptions = map.mapPresets.length ? [
                { label: "Custom options", value: NO_PRESET_ID },
                ...map.mapPresets.map(preset => ({ label: presetCaption(preset.name, format), value: preset.id })),
                disabledChoice
            ] : visibilityChoices;
        }
    }

    /** Resolves components present on a map and rejects broken references on existing layers. */
    resolveMapPresetComponents(
        map: MapTreeNode,
        preset: MapPresetDefinition
    ): ResolvedMapPresetComponent[] | undefined {
        if (!isDataSourceCatalogEntryReady(map.info)) {
            return undefined;
        }
        const result: ResolvedMapPresetComponent[] = [];
        for (const definition of preset.layerPresets) {
            const layer = map.onlyFeatureLayers.find(candidate => candidate.id === definition.layerId);
            if (!layer) {
                continue;
            }
            const resolvedPreset = this.mapPresetService.resolveLayerPreset(
                layer.id,
                { styleId: definition.styleId, presetId: definition.presetId },
                layerStyleOptions(layer));
            if (!resolvedPreset) {
                return undefined;
            }
            result.push({ definition, layer, preset: resolvedPreset });
        }
        return result.length ? result : undefined;
    }

    /** Returns whether layer synchronization would force two component assignments to disagree. */
    mapPresetHasSyncConflict(map: MapTreeNode, preset: MapPresetDefinition): boolean {
        const components = this.resolveMapPresetComponents(map, preset);
        if (!components) {
            return true;
        }
        const assignments = new Map<string, boolean>();
        for (const component of components) {
            for (const value of component.preset.values) {
                const key = `${component.preset.styleId}\u0000${value.optionId}`;
                const previous = assignments.get(key);
                if (previous !== undefined && previous !== value.value) {
                    return true;
                }
                assignments.set(key, value.value);
            }
        }
        return false;
    }

    /**
     * Reapplies persisted per-view state and infers unambiguous presets from hydrated option values.
     * This is called after map/style changes and ordered view-membership changes.
     */
    configureTreeParameters(): void {
        this.stateService.withSystemStateMutation(() => this.applyTreeParameters());
    }

    /**
     * Materialize per-view layer defaults, reconcile layer presets, then infer map
     * presets from the resulting option values. Called inside a system-state edit
     * so catalog refreshes do not become user undo steps.
     */
    private applyTreeParameters(): void {
        // Only the first top-level map/group starts visible without saved state.
        let defaultVisibility = true;
        for (const mapOrGroupItem of this.nodes) {
            for (const featureLayer of mapOrGroupItem.allFeatureLayers()) {
                const defaultLevel = featureLayer.info.zoomLevels[0];
                featureLayer.viewConfig = this.layerState.materializeLayerDefaults(
                    featureLayer.mapId,
                    featureLayer.info.layerId,
                    (this.maps.get(featureLayer.mapId)?.info.origin === "virtual" || defaultVisibility) && (featureLayer.info.defaultVisible ?? true),
                    defaultLevel);
                const options = layerStyleOptions(featureLayer);
                for (const option of options) {
                    option.value = this.layerState.materializeStyleOptionDefaults(
                        featureLayer.mapId,
                        featureLayer.id,
                        option.shortStyleId,
                        option.id,
                        option.type,
                        option.info.defaultValue
                    );
                }
                const presetNode = layerPresetNode(featureLayer);
                if (presetNode) {
                    const viewCount = this.viewSettings.numViewsState.getValue();
                    presetNode.selectedPresetKeys = Array.from({ length: viewCount }, (_, viewIndex) => {
                        const selectedRef = this.layerState.getLayerPresetSelection(
                            viewIndex,
                            featureLayer.mapId,
                            featureLayer.id);
                        const matchingPresets = selectedRef?.styleId
                            ? presetNode.presets.filter(preset =>
                                preset.styleId === selectedRef.styleId && preset.id === selectedRef.presetId)
                            : presetNode.presets.filter(preset => preset.id === selectedRef?.presetId);
                        const selectedPreset = matchingPresets.length === 1 ? matchingPresets[0] : undefined;
                        if (selectedPreset
                            && this.mapPresetService.matchesPresetValues(
                                selectedPreset,
                                options,
                                viewIndex)) {
                            if (selectedRef?.styleId !== selectedPreset.styleId) {
                                this.layerState.setLayerPresetSelection(
                                    viewIndex,
                                    featureLayer.mapId,
                                    featureLayer.id,
                                    selectedPreset.ref);
                            }
                            return selectedPreset.key;
                        }

                        // Retain an exact saved selection first. Infer only when the
                        // option values identify a usable replacement preset.
                        const inferredPreset = bestMatchingLayerPreset(
                            presetNode.presets,
                            options,
                            viewIndex,
                            selectedPreset?.key ?? NO_PRESET_ID);
                        if (inferredPreset) {
                            this.layerState.setLayerPresetSelection(
                                viewIndex,
                                featureLayer.mapId,
                                featureLayer.id,
                                inferredPreset.ref);
                            return inferredPreset.key;
                        }
                        if (selectedRef) {
                            this.layerState.setLayerPresetSelection(
                                viewIndex,
                                featureLayer.mapId,
                                featureLayer.id,
                                null);
                        }
                        return NO_PRESET_ID;
                    });
                }
            }
            mapOrGroupItem.updateVisibilityFromChildren(this.viewSettings.numViewsState.getValue());
            defaultVisibility = false;
        }

        // Map presets depend on the layer options just materialized above.
        const viewCount = this.viewSettings.numViewsState.getValue();
        for (const map of this.maps.values()) {
            map.selectedMapPresetIds = Array.from({ length: viewCount }, (_, viewIndex) => {
                const matchingPresets = map.mapPresets.filter(preset => {
                    const components = this.resolveMapPresetComponents(map, preset);
                    return components?.every(component =>
                        this.mapPresetService.matchesPresetValues(
                            component.preset,
                            layerStyleOptions(component.layer),
                            viewIndex)) === true;
                });
                const selectedId = this.layerState.getMapPresetSelection(viewIndex, map.id);
                const selectedPreset = matchingPresets.find(preset => preset.id === selectedId);
                if (selectedPreset) {
                    return selectedPreset.id;
                }
                if (matchingPresets.length === 1) {
                    this.layerState.setMapPresetSelection(
                        viewIndex,
                        map.id,
                        matchingPresets[0].id);
                    return matchingPresets[0].id;
                }
                if (selectedId) {
                    this.layerState.setMapPresetSelection(viewIndex, map.id, null);
                }
                return NO_PRESET_ID;
            });
        }
    }

    /** Returns the current visible flag for a concrete map layer in a specific view. */
    getMapLayerVisibility(viewIndex: number, mapId: string, layerId: string) {
        const mapItem = this.maps.get(mapId);
        if (!mapItem || !mapItem.children.some(layer => layer.id === layerId)) {
            return false;
        }

        const layer = mapItem.layers.get(layerId);
        if (layer) {
            if (layer.type == "SourceData") {
                return false;
            }
            return layer.viewConfig[viewIndex]?.visible ?? false;
        }
        return false;
    }

    /** Updates one layer, one map, or one group subtree and persists the visibility change. */
    setMapLayerVisibility(viewIndex: number, mapOrGroupId: string, layerId: string = "", state: boolean) {
        const mapOrGroupItem = this.findChildById(mapOrGroupId);
        if (mapOrGroupItem === undefined) {
            return;
        }
        for (const layer of mapOrGroupItem.allFeatureLayers()) {
            if (viewIndex >= layer.viewConfig.length) {
                continue;
            }
            if (!layerId || layer.id === layerId) {
                layer.viewConfig[viewIndex].visible = state;
                this.layerState.setMapLayerConfig(layer.mapId, layer.id, layer.viewConfig);
            }
        }
        // Set visibility of map/group items from their children.
        this.configureTreeParameters();
    }

    /** Persists whether tile borders are shown for the given view. */
    setViewTileBorderState(viewIndex: number, enabled: boolean) {
        this.viewSettings.viewTileBordersState.next(viewIndex, enabled);
    }

    /** Returns whether tile borders are enabled for the given view. */
    getViewTileBorderState(viewIndex: number) {
        return this.viewSettings.viewTileBordersState.getValue(viewIndex);
    }

    /** Persists the tile grid coordinate mode shown in the given view. */
    setViewTileGridMode(viewIndex: number, mode: TileGridMode) {
        this.viewSettings.viewTileGridModeState.next(viewIndex, mode);
        this.setViewTileGridLevel(viewIndex, this.getViewTileGridLevel(viewIndex));
    }

    /** Returns the configured tile grid coordinate mode for the given view. */
    getViewTileGridMode(viewIndex: number): TileGridMode {
        return this.viewSettings.viewTileGridModeState.getValue(viewIndex);
    }

    /** Persists the independent line-grid level for the given view. */
    setViewTileGridLevel(viewIndex: number, level: number): void {
        this.viewSettings.viewTileGridLevelState.next(
            viewIndex,
            clampTileGridLevel(level, this.getViewTileGridMode(viewIndex)));
    }

    /** Returns the selected line-grid level for the given view. */
    getViewTileGridLevel(viewIndex: number): number {
        return clampTileGridLevel(
            this.viewSettings.viewTileGridLevelState.getValue(viewIndex),
            this.getViewTileGridMode(viewIndex));
    }

    /** Persists whether the line grid follows the viewport-based auto-level heuristic. */
    setViewTileGridAutoLevel(viewIndex: number, autoLevel: boolean): void {
        this.viewSettings.viewTileGridAutoLevelState.next(viewIndex, autoLevel);
    }

    /** Returns whether the line grid follows the viewport-based auto-level heuristic. */
    getViewTileGridAutoLevel(viewIndex: number): boolean {
        return this.viewSettings.viewTileGridAutoLevelState.getValue(viewIndex);
    }

    /** Persists the line-grid RGB colour for the given view. */
    setViewTileGridColor(viewIndex: number, color: string): void {
        this.viewSettings.viewTileGridColorState.next(viewIndex, normalizeMapColor(color, DEFAULT_TILE_GRID_COLOR));
    }

    /** Returns the normalized line-grid RGB colour for the given view. */
    getViewTileGridColor(viewIndex: number): string {
        return normalizeMapColor(this.viewSettings.viewTileGridColorState.getValue(viewIndex), DEFAULT_TILE_GRID_COLOR);
    }

    /** Persists the line-grid opacity percentage for the given view. */
    setViewTileGridOpacity(viewIndex: number, opacity: number): void {
        this.viewSettings.viewTileGridOpacityState.next(viewIndex, clampTileGridOpacity(opacity));
    }

    /** Returns the normalized line-grid opacity percentage for the given view. */
    getViewTileGridOpacity(viewIndex: number): number {
        return clampTileGridOpacity(this.viewSettings.viewTileGridOpacityState.getValue(viewIndex));
    }

    /** Persists the explicit layer level for a single view. */
    setMapLayerLevel(viewIndex: number, mapId: string, layerId: string, level: number) {
        const mapItem = this.maps.get(mapId);
        if (!mapItem || !mapItem.children.some(layer => layer.id === layerId)) {
            return;
        }
        const layer = mapItem.layers.get(layerId)!;
        if (layer.viewConfig.length <= viewIndex) {
            return;
        }
        layer.viewConfig[viewIndex].level = level;
        this.layerState.setMapLayerConfig(mapId, layerId, layer.viewConfig);
    }

    /** Persists whether a layer follows the auto-level heuristic in a given view. */
    setMapLayerAutoLevel(viewIndex: number, mapId: string, layerId: string, autoLevel: boolean) {
        const mapItem = this.maps.get(mapId);
        if (!mapItem || !mapItem.children.some(layer => layer.id === layerId)) {
            return;
        }
        const layer = mapItem.layers.get(layerId)!;
        if (layer.viewConfig.length <= viewIndex) {
            return;
        }
        layer.viewConfig[viewIndex].autoLevel = autoLevel;
        this.layerState.setMapLayerConfig(mapId, layerId, layer.viewConfig);
    }

    /** Iterates the configured layer levels for one view across every known feature layer. */
    *allLevels(viewIndex: number) {
        for (let [_, map] of this.maps) {
            for (let layer of map.children) {
                if (layer.viewConfig.length <= viewIndex) {
                    console.error(`Attempt to read viewConfig at bad index ${viewIndex}`);
                    continue;
                }
                yield layer.viewConfig[viewIndex].level;
            }
        }
    }

    /** Returns the persisted layer level, falling back to the historical default level 13. */
    getMapLayerLevel(viewIndex: number, mapId: string, layerId: string) {
        const mapItem = this.maps.get(mapId);
        if (!mapItem || !mapItem.children.some(layer => layer.id === layerId)) {
            return 13;
        }
        const layer = mapItem.layers.get(layerId)!;
        if (layer.viewConfig.length <= viewIndex) {
            return 13;
        }
        return layer.viewConfig[viewIndex].level;
    }

    /** Returns whether auto-level is enabled, defaulting to true for missing config. */
    getMapLayerAutoLevel(viewIndex: number, mapId: string, layerId: string) {
        const mapItem = this.maps.get(mapId);
        if (!mapItem || !mapItem.children.some(layer => layer.id === layerId)) {
            return true;
        }
        const layer = mapItem.layers.get(layerId)!;
        if (layer.viewConfig.length <= viewIndex) {
            return true;
        }
        return layer.viewConfig[viewIndex].autoLevel;
    }

    /** Returns the persisted style option values for one layer/style combination in one view. */
    getLayerStyleOptions(viewIndex: number, mapId: string, layerId: string, styleId: string): Record<string, boolean | number | string> | undefined {
        const mapItem = this.maps.get(mapId);
        if (!mapItem || !mapItem.children.some(layer => layer.id === layerId)) {
            return;
        }
        const layer = mapItem.layers.get(layerId)!;
        const options = layerStyleOptions(layer);
        if (options.some(option => option.value.length <= viewIndex)) {
            return;
        }
        return Object.fromEntries(
            options.filter(option => option.styleId === styleId).map(option => [option.id, option.value[viewIndex]])
        ) as Record<string, boolean | number | string>;
    }

    /** Iterates all feature layers across groups and maps in tree order. */
    *allFeatureLayers(): IterableIterator<LayerTreeNode> {
        for (const child of this.nodes) {
            yield* child.allFeatureLayers();
        }
    }

    /** Returns one concrete feature layer by its map and layer identity. */
    getFeatureLayer(mapId: string, layerId: string): LayerTreeNode | undefined {
        return this.maps.get(mapId)?.layers.get(layerId);
    }

    /** Stores expansion changes from an unfiltered presentation clone on its canonical branch. */
    setNodeExpanded(key: string, expanded: boolean): void {
        const stack: Array<GroupTreeNode | MapTreeNode | LayerTreeNode> = [...this.nodes];
        while (stack.length) {
            const node = stack.pop()!;
            if (node.key === key) {
                node.expanded = expanded;
                if (expanded && node instanceof LayerTreeNode) {
                    const preset = layerPresetNode(node);
                    if (preset) preset.collapsedStyles.length = 0;
                }
                return;
            }
            if (node instanceof GroupTreeNode || node instanceof MapTreeNode) {
                stack.push(...node.children);
            }
        }
    }

    /** Updates one qualified layer-preset association. */
    setLayerPresetSelection(
        viewIndex: number,
        mapId: string,
        layerId: string,
        ref: LayerPresetRef | null
    ): void {
        const layer = this.getFeatureLayer(mapId, layerId);
        const presetNode = layer ? layerPresetNode(layer) : undefined;
        if (!presetNode || viewIndex >= this.viewSettings.numViewsState.getValue()) {
            return;
        }
        const selectedPreset = ref ? presetNode.presets.find(preset =>
            preset.styleId === ref.styleId && preset.id === ref.presetId) : undefined;
        presetNode.selectedPresetKeys[viewIndex] = selectedPreset?.key ?? NO_PRESET_ID;
        this.layerState.setLayerPresetSelection(
            viewIndex,
            mapId,
            layerId,
            selectedPreset?.ref ?? null);
    }

    /** Stores or clears one map-preset association after its component values are applied. */
    setMapPresetSelection(viewIndex: number, mapId: string, presetId: string | null): void {
        const map = this.maps.get(mapId);
        if (!map || viewIndex >= this.viewSettings.numViewsState.getValue()) {
            return;
        }
        const selected = presetId ? map.mapPresets.find(preset => preset.id === presetId) : undefined;
        map.selectedMapPresetIds[viewIndex] = selected?.id ?? NO_PRESET_ID;
        this.layerState.setMapPresetSelection(viewIndex, mapId, selected?.id ?? null);
    }

    /**
     * Validates every stored association and infers layer presets only for explicitly affected
     * layer/view identities after their complete option transaction has settled.
     */
    reconcilePresetSelections(inferenceTargets: ReadonlySet<string> = new Set()): void {
        const viewCount = this.viewSettings.numViewsState.getValue();
        for (const layer of this.allFeatureLayers()) {
            const presetNode = layerPresetNode(layer);
            if (!presetNode) {
                continue;
            }
            const options = layerStyleOptions(layer);
            for (let viewIndex = 0; viewIndex < viewCount; viewIndex++) {
                const storedRef = this.layerState.getLayerPresetSelection(viewIndex, layer.mapId, layer.id);
                const selectedPreset = presetNode.presets.find(preset =>
                    preset.key === presetNode.selectedPresetKeys[viewIndex]
                    || (preset.styleId === storedRef?.styleId && preset.id === storedRef?.presetId));
                const shouldInfer = inferenceTargets.has(
                    layerPresetInferenceKey(viewIndex, layer.mapId, layer.id));
                if (shouldInfer) {
                    const matched = bestMatchingLayerPreset(
                        presetNode.presets,
                        options,
                        viewIndex,
                        selectedPreset?.key ?? NO_PRESET_ID);
                    this.setLayerPresetSelection(viewIndex, layer.mapId, layer.id, matched?.ref ?? null);
                    continue;
                }
                if (selectedPreset && this.mapPresetService.matchesPresetValues(
                    selectedPreset,
                    options,
                    viewIndex)) {
                    presetNode.selectedPresetKeys[viewIndex] = selectedPreset.key;
                    continue;
                }
                if (storedRef || presetNode.selectedPresetKeys[viewIndex]) {
                    this.setLayerPresetSelection(viewIndex, layer.mapId, layer.id, null);
                }
            }
        }

        for (const map of this.maps.values()) {
            for (let viewIndex = 0; viewIndex < viewCount; viewIndex++) {
                const selectedId = map.selectedMapPresetIds[viewIndex]
                    || this.layerState.getMapPresetSelection(viewIndex, map.id);
                const selected = map.mapPresets.find(preset => preset.id === selectedId);
                const components = selected ? this.resolveMapPresetComponents(map, selected) : undefined;
                const matches = components?.every(component =>
                    layerPresetNode(component.layer)?.selectedPresetKeys[viewIndex] === component.preset.key
                    && this.mapPresetService.matchesPresetValues(
                        component.preset,
                        layerStyleOptions(component.layer),
                        viewIndex)) === true;
                if (selected && components && matches) {
                    map.selectedMapPresetIds[viewIndex] = selected.id;
                } else if (selectedId) {
                    this.setMapPresetSelection(viewIndex, map.id, null);
                }
            }
        }
    }

    /** Runtime type guard for synthetic group nodes. */
    private checkIsMapGroup(e: any): e is GroupTreeNode {
        return e.type === "Group";
    }

    /** Recursively resolves a tree node by id across group and map children. */
    private findChildById(id: string, elements: (GroupTreeNode | MapTreeNode)[] | undefined = undefined): GroupTreeNode | MapTreeNode | undefined {
        if (!elements) {
            elements = this.nodes;
        }
        for (const elem of elements) {
            if (elem.id === id) {
                return elem;
            }
            if (this.checkIsMapGroup(elem)) {
                const found = this.findChildById(id, elem.children);
                if (found) return found;
            }
        }
        return undefined;
    }

    /**
     * Copies style option values from one layer to every other compatible layer in the tree.
     * Compatibility means matching style id and option ids, not matching map/layer ids.
     */
    syncLayers(
        viewIndex: number,
        mapId: string,
        layerId: string,
        persistChanges = true
    ): StyleOptionNode[] {
        const sourceMap = this.maps.get(mapId);
        if (!sourceMap) {
            return [];
        }
        const sourceLayer = sourceMap.layers.get(layerId);
        if (!sourceLayer) {
            return [];
        }
        if (viewIndex >= sourceLayer.viewConfig.length) {
            return [];
        }

        const sourceOptions = layerStyleOptions(sourceLayer).filter(option => option.value.length > viewIndex);
        if (!sourceOptions.length) {
            return [];
        }

        const sourceOptionKeys = new Map<string, StyleOptionNode>();
        for (const option of sourceOptions) {
            sourceOptionKeys.set(`${option.styleId}:${option.id}`, option);
        }

        const changedOptions: StyleOptionNode[] = [];

        for (const candidateLayer of this.allFeatureLayers()) {
            if (candidateLayer === sourceLayer) {
                continue;
            }
            const candidateOptions = layerStyleOptions(candidateLayer);
            if (candidateOptions.length < sourceOptions.length) {
                continue;
            }

            const candidateOptionMap = new Map<string, StyleOptionNode>();
            for (const option of candidateOptions) {
                candidateOptionMap.set(`${option.styleId}:${option.id}`, option);
            }

            let optionsMatch = true;
            for (const key of sourceOptionKeys.keys()) {
                const targetOption = candidateOptionMap.get(key);
                if (!targetOption || targetOption.value.length <= viewIndex) {
                    optionsMatch = false;
                    break;
                }
            }

            if (!optionsMatch) {
                continue;
            }

            for (const [key, sourceOption] of sourceOptionKeys.entries()) {
                const targetOption = candidateOptionMap.get(key)!;
                const sourceValue = sourceOption.value[viewIndex];
                if (targetOption.value[viewIndex] === sourceValue) {
                    continue;
                }
                targetOption.value[viewIndex] = sourceValue;
                changedOptions.push(targetOption);
            }
            this.copyLayerPresetSelection(viewIndex, sourceLayer, candidateLayer);
        }

        if (persistChanges && changedOptions.length) {
            this.layerState.setStyleOptionValuesBatch(changedOptions.map(option => ({
                mapId: option.mapId,
                layerId: option.layerId,
                shortStyleId: option.shortStyleId,
                optionId: option.id,
                values: option.value
            })));
        }
        return changedOptions;
    }

    /**
     * Mirrors one view's layer/style state into the other views when view sync is enabled.
     * The return value lets callers update only the visualizations affected by the copied state.
     */
    syncViews(viewIndex: number, persistStyleChanges = true): SyncViewsResult {
        const numViews = this.viewSettings.numViewsState.getValue();
        if (numViews < 2) {
            return { styleOptionChanges: [], viewConfigChanged: false };
        }

        const styleOptionChanges: Array<[StyleOptionNode, number]> = [];
        let viewConfigChanged = false;
        for (const mapId of this.maps.keys()) {
            const source = this.layerState.spatialExtentSettings(viewIndex, mapId);
            for (let target = 0; target < numViews; ++target) {
                if (target === viewIndex) continue;
                const previous = this.layerState.spatialExtentSettings(target, mapId);
                if (previous.limitToSpatialExtent !== source.limitToSpatialExtent || previous.showSpatialExtent !== source.showSpatialExtent) {
                    this.layerState.setSpatialExtentSettings(target, mapId, source);
                    viewConfigChanged = true;
                }
            }
        }


        for (const layer of this.allFeatureLayers()) {
            if (layer.viewConfig.length <= viewIndex) {
                continue;
            }
            const sourceConfig = layer.viewConfig[viewIndex];
            let layerConfigMutated = false;

            for (let targetIndex = 0; targetIndex < layer.viewConfig.length; targetIndex++) {
                if (targetIndex === viewIndex || layer.viewConfig.length <= targetIndex) {
                    continue;
                }
                const targetConfig = layer.viewConfig[targetIndex];
                if (!targetConfig) {
                    continue;
                }

                if (targetConfig.visible !== sourceConfig.visible ||
                    targetConfig.level !== sourceConfig.level ||
                    targetConfig.autoLevel !== sourceConfig.autoLevel) {
                    layer.viewConfig[targetIndex] = {
                        autoLevel: sourceConfig.autoLevel,
                        visible: sourceConfig.visible,
                        level: sourceConfig.level
                    };
                    layerConfigMutated = true;
                }
            }

            if (layerConfigMutated) {
                viewConfigChanged = true;
                this.layerState.setMapLayerConfig(layer.mapId, layer.id, layer.viewConfig);
            }

            for (const option of layerStyleOptions(layer)) {
                if (option.value.length <= viewIndex) {
                    continue;
                }
                const sourceValue = option.value[viewIndex];
                let optionMutated = false;
                for (let targetIndex = 0; targetIndex < option.value.length; targetIndex++) {
                    if (targetIndex === viewIndex) {
                        continue;
                    }
                    if (option.value[targetIndex] !== sourceValue) {
                        option.value[targetIndex] = sourceValue;
                        optionMutated = true;
                        styleOptionChanges.push([option, targetIndex]);
                    }
                }
            }
            const presetNode = layerPresetNode(layer);
            const selectedPreset = presetNode?.presets.find(preset =>
                preset.key === presetNode.selectedPresetKeys[viewIndex]);
            const selectedRef = selectedPreset?.ref
                ?? this.layerState.getLayerPresetSelection(viewIndex, layer.mapId, layer.id);
            for (let targetIndex = 0; targetIndex < numViews; targetIndex++) {
                if (targetIndex !== viewIndex) {
                    this.applyEligiblePresetSelection(
                        targetIndex,
                        layer,
                        selectedRef);
                }
            }
        }

        for (const map of this.maps.values()) {
            const selectedMapPresetId = map.selectedMapPresetIds[viewIndex]
                || this.layerState.getMapPresetSelection(viewIndex, map.id);
            for (let targetIndex = 0; targetIndex < numViews; targetIndex++) {
                if (targetIndex !== viewIndex) {
                    this.setMapPresetSelection(targetIndex, map.id, selectedMapPresetId || null);
                }
            }
        }

        const sourceTileBorders = this.getViewTileBorderState(viewIndex);
        const sourceTileGridMode = this.getViewTileGridMode(viewIndex);
        const sourceTileGridLevel = this.getViewTileGridLevel(viewIndex);
        const sourceTileGridAutoLevel = this.getViewTileGridAutoLevel(viewIndex);
        const sourceTileGridColor = this.getViewTileGridColor(viewIndex);
        const sourceTileGridOpacity = this.getViewTileGridOpacity(viewIndex);
        for (let targetIndex = 0; targetIndex < numViews; targetIndex++) {
            if (targetIndex === viewIndex) {
                continue;
            }
            if (this.getViewTileBorderState(targetIndex) !== sourceTileBorders) {
                this.setViewTileBorderState(targetIndex, sourceTileBorders);
                viewConfigChanged = true;
            }
            if (this.getViewTileGridMode(targetIndex) !== sourceTileGridMode) {
                this.setViewTileGridMode(targetIndex, sourceTileGridMode);
                viewConfigChanged = true;
            }
            if (this.getViewTileGridLevel(targetIndex) !== sourceTileGridLevel) {
                this.setViewTileGridLevel(targetIndex, sourceTileGridLevel);
                viewConfigChanged = true;
            }
            if (this.getViewTileGridAutoLevel(targetIndex) !== sourceTileGridAutoLevel) {
                this.setViewTileGridAutoLevel(targetIndex, sourceTileGridAutoLevel);
                viewConfigChanged = true;
            }
            if (this.getViewTileGridColor(targetIndex) !== sourceTileGridColor) {
                this.setViewTileGridColor(targetIndex, sourceTileGridColor);
                viewConfigChanged = true;
            }
            if (this.getViewTileGridOpacity(targetIndex) !== sourceTileGridOpacity) {
                this.setViewTileGridOpacity(targetIndex, sourceTileGridOpacity);
                viewConfigChanged = true;
            }
        }

        if (persistStyleChanges && styleOptionChanges.length) {
            const changedOptions = new Map<string, StyleOptionNode>();
            for (const [option] of styleOptionChanges) {
                changedOptions.set(option.key, option);
            }
            this.layerState.setStyleOptionValuesBatch([...changedOptions.values()].map(option => ({
                mapId: option.mapId,
                layerId: option.layerId,
                shortStyleId: option.shortStyleId,
                optionId: option.id,
                values: option.value
            })));
        }
        if (viewConfigChanged) {
            for (const root of this.nodes) {
                root.updateVisibilityFromChildren(this.viewSettings.numViewsState.getValue());
            }
        }

        return { styleOptionChanges, viewConfigChanged };
    }

    /** Copies one layer's preset association when the target owns the same matching definition. */
    private copyLayerPresetSelection(
        viewIndex: number,
        sourceLayer: LayerTreeNode,
        targetLayer: LayerTreeNode
    ): void {
        const sourcePresetNode = layerPresetNode(sourceLayer);
        const selectedPreset = sourcePresetNode?.presets.find(preset =>
            preset.key === sourcePresetNode.selectedPresetKeys[viewIndex]);
        const selectedRef = selectedPreset?.ref
            ?? this.layerState.getLayerPresetSelection(viewIndex, sourceLayer.mapId, sourceLayer.id);
        this.applyEligiblePresetSelection(
            viewIndex,
            targetLayer,
            selectedRef);
    }

    /** Applies an association only when the target preset exists and all owned values match. */
    private applyEligiblePresetSelection(
        viewIndex: number,
        layer: LayerTreeNode,
        ref: LayerPresetRef | null
    ): void {
        if (!ref) {
            this.setLayerPresetSelection(viewIndex, layer.mapId, layer.id, null);
            return;
        }
        const presetNode = layerPresetNode(layer);
        const preset = presetNode?.presets.find(candidate =>
            candidate.styleId === ref.styleId && candidate.id === ref.presetId);
        if (preset
            && this.mapPresetService.matchesPresetValues(
                preset,
                layerStyleOptions(layer),
                viewIndex)) {
            this.setLayerPresetSelection(viewIndex, layer.mapId, layer.id, preset.ref);
            return;
        }
        this.setLayerPresetSelection(viewIndex, layer.mapId, layer.id, null);
    }
}
