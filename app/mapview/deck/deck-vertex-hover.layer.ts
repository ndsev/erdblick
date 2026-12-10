import {COORDINATE_SYSTEM} from "@deck.gl/core";
import {ScatterplotLayer} from "@deck.gl/layers";
import {VERTEX_HANDLE_COLOR, VERTEX_HANDLE_WIDTH} from "../geometry-display.model";
import {DECK_OVERLAY_PARAMETERS} from "./deck-overlay.constants";
import {ScreenSpaceSizeExtension} from "./screen-space-size.extension";

export const VERTEX_HOVER_LAYER_ID = "builtin/vertex-hover";

/** A ScatterplotLayer projects a pixel-sized quad at each original coordinate.
 * Paint the entire quad so the vertex has a square face and a sharp edge. */
class VertexSquareLayer extends ScatterplotLayer {
    static override layerName = "VertexSquareLayer";

    override getShaders() {
        return {...super.getShaders(), fs: `#version 300 es
precision highp float;
in vec4 vFillColor;
out vec4 fragColor;
void main() {
    fragColor = vFillColor;
}`};
    }
}

/** Draw one yellow vertex or all the neutral vertices of the hovered inspection geometry.
 * These marks are transient. Picking continues to reach the original feature or styled glyph. */
export function vertexHoverLayer(
    positions: Float64Array,
    individual: boolean,
    flat: boolean,
    showOccludedVertices = true
): ScatterplotLayer {
    // The coordinate buffer belongs to the inspected source and may be shared by
    // multiple views. Project height onto the map only in the flat view.
    const xyz = flat ? positions.slice() : positions;
    if (flat) {
        for (let i = 2; i < xyz.length; i += 3) xyz[i] = 0;
    }
    return new VertexSquareLayer({
        id: VERTEX_HOVER_LAYER_ID,
        coordinateSystem: COORDINATE_SYSTEM.LNGLAT,
        data: {length: xyz.length / 3, attributes: {getPosition: {value: xyz, size: 3}}},
        getFillColor: individual ? [255, 255, 0] : VERTEX_HANDLE_COLOR,
        getRadius: VERTEX_HANDLE_WIDTH / 2,
        radiusUnits: "pixels",
        billboard: true,
        antialiasing: false,
        pickable: false,
        parameters: showOccludedVertices ? DECK_OVERLAY_PARAMETERS : {...DECK_OVERLAY_PARAMETERS, depthCompare: "less-equal"},
        extensions: [new ScreenSpaceSizeExtension()]
    });
}
