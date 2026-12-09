/**
 * Geographic placement and node selection for one subset's attachment.
 * Two presentations may use the same parsed GLB at different anchors.
 */
export interface DeckGltfPlacement {
    readonly origin: [number, number, number];
    /** Present for a WGS84 tangent frame with glTF axes east, up, south. */
    readonly metersPerUnit: number | null;
    readonly nodeSelection: "mesh" | "subtree";
}

/**
 * Read the subset's optional geographic frame before fetching its attachment.
 * An unrecognized explicit frame cannot be drawn at a trustworthy position.
 */
export function readGltfPlacement(
    info: Record<string, unknown> | null | undefined, subsetOrigin: ArrayLike<number>
): DeckGltfPlacement | null {
    const nodeSelection = info?.["GLTF/nodeSelection"] === "mesh" ? "mesh" : "subtree";
    const frame = info?.["GLTF/assetFrame"];
    if (frame == null) {
        return {origin: [subsetOrigin[0], subsetOrigin[1], subsetOrigin[2]], metersPerUnit: null, nodeSelection};
    }
    if (typeof frame !== "object" || !("axes" in frame) || frame.axes !== "east-up-south" ||
        !("anchor" in frame) || !("metersPerUnit" in frame)) {
        return null;
    }
    const {anchor, metersPerUnit} = frame;
    if (!Array.isArray(anchor) || anchor.length !== 3 || !anchor.every(Number.isFinite) ||
        Math.abs(anchor[0]) > 180 || Math.abs(anchor[1]) > 90 ||
        typeof metersPerUnit !== "number" || !Number.isFinite(metersPerUnit) || metersPerUnit <= 0) {
        return null;
    }
    return {origin: [anchor[0], anchor[1], anchor[2]], metersPerUnit, nodeSelection};
}
