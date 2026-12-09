/**
 * The inspection table is refreshed after a selection, a filter, or new tile data.
 * These operations preserve open branches and find rows in the visible order used
 * by PrimeNG’s virtual scroller. Native node IDs survive a rebuilt tree; positional
 * keys cover structural rows which carry no ID.
 */
import type {TreeNode, TreeTableNode} from "primeng/api";

/** Returns whether a PrimeNG tree wrapper has expandable children. */
export function hasChildNodes(node: TreeNode | undefined): boolean {
    return Array.isArray(node?.children) && node.children.length > 0;
}

/** Recursively applies expansion to descendants, excluding the supplied node itself. */
export function setDescendantExpansion(node: TreeNode, expanded: boolean) {
    for (const child of node.children ?? []) {
        if (hasChildNodes(child)) {
            child.expanded = expanded;
            setDescendantExpansion(child, expanded);
        }
    }
}

/** Sets expansion state throughout a tree, optionally preserving explicit user/restored states. */
export function setTreeExpansion(nodes: TreeNode[], expanded: boolean, onlyUndefined = false): void {
    nodes.forEach(node => {
        if (hasChildNodes(node) && (!onlyUndefined || node.expanded === undefined)) {
            node.expanded = expanded;
        }
        if (node.children) {
            setTreeExpansion(node.children, expanded, onlyUndefined);
        }
    });
}

/** Captures current expansion values using stable node ids when available. */
export function captureExpansionState(
    nodes: TreeNode[],
    result = new Map<string, boolean | undefined>(),
    path: number[] = []
): Map<string, boolean | undefined> {
    nodes.forEach((node, index) => {
        const nodePath = [...path, index];
        result.set(expansionStateKey(node, nodePath), node.expanded);
        if (node.children) {
            captureExpansionState(node.children, result, nodePath);
        }
    });
    return result;
}

/** Restores a previously captured expansion map, collapsing new expandable nodes by default. */
export function restoreExpansionState(
    nodes: TreeNode[],
    snapshot: Map<string, boolean | undefined>,
    path: number[] = [],
    collapseMissing = true
): void {
    nodes.forEach((node, index) => {
        const nodePath = [...path, index];
        const key = expansionStateKey(node, nodePath);
        if (snapshot.has(key)) {
            node.expanded = snapshot.get(key);
        } else if (collapseMissing) {
            node.expanded = false;
        }
        if (node.children) {
            restoreExpansionState(node.children, snapshot, nodePath, collapseMissing);
        }
    });
}

/** Returns the most stable available key for expansion snapshots. */
function expansionStateKey(node: TreeNode, path: number[]): string {
    const nodeId = node.data?.["nodeId"];
    if (typeof nodeId === "string" && nodeId.length > 0) {
        return `node:${nodeId}`;
    }
    return `path:${path.join(".")}`;
}

/** Opens the ancestor chain for a node id emitted by the C++ inspection converter. */
export function expandPathToNodeId(nodes: TreeNode[], targetNodeId: string): boolean {
    for (const node of nodes) {
        if (node.data?.["nodeId"] === targetNodeId) {
            node.expanded = true;
            return true;
        }
        if (node.children && expandPathToNodeId(node.children, targetNodeId)) {
            node.expanded = true;
            return true;
        }
    }
    return false;
}

/** Computes the virtual-scroll row index for an already-expanded node id. */
export function visibleIndexForNodeId(nodes: TreeNode[], targetNodeId: string): number | undefined {
    let index = 0;
    const visit = (nodeList: TreeNode[]): number | undefined => {
        for (const node of nodeList) {
            if (node.data?.["nodeId"] === targetNodeId) {
                return index;
            }
            index += 1;
            if (node.expanded && node.children?.length) {
                const childIndex = visit(node.children);
                if (childIndex !== undefined) {
                    return childIndex;
                }
            }
        }
        return undefined;
    };
    return visit(nodes);
}

/** Finds the rendered row data for a C++ node id. */
export function rowDataForNodeId(nodes: TreeNode[], targetNodeId: unknown): any | undefined {
    if (typeof targetNodeId !== "string" || !targetNodeId.length) {
        return undefined;
    }
    for (const node of nodes) {
        if (node.data?.["nodeId"] === targetNodeId) {
            return node.data;
        }
        const childResult = rowDataForNodeId(node.children ?? [], targetNodeId);
        if (childResult) {
            return childResult;
        }
    }
    return undefined;
}

/** Distinguishes feature trees from source-data trees so only feature trees get default expansion. */
export function isFeatureInspectionTree(nodes: TreeTableNode[]): boolean {
    const firstKey = nodes[0]?.data?.["key"];
    return firstKey === "Feature" || firstKey === "Identifiers";
}
