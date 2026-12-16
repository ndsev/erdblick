import type {FeatureLayerStyle} from "../../build/libs/core/erdblick-core";
import {coreLib, uint8ArrayToWasm} from "../integrations/wasm.adapter";
import type {ErdblickStyle} from "../mapstyle/mapstyle.model";

import {VERTEX_HANDLE_COLOR, VERTEX_HANDLE_WIDTH} from "./geometry-display.model";

/** Generic vertex squares belong to the view. Subset channels supply visibility and
 * retain original vertex identities independently of any product stylesheet. */
export function createGeometryDisplayStyle(): ErdblickStyle {
    const name = "View geometry";
    const source = JSON.stringify({
        name, version: 2,
        rules: [{
            scope: "shapepoint", geometry: ["point", "line", "polygon", "mesh"],
            // See-through by default. The view switches this material’s depth policy live
            // so changing occlusion reuses the same source vertices and pick identities.
            "point-shape": "square-outline", width: VERTEX_HANDLE_WIDTH,
            color: "#" + VERTEX_HANDLE_COLOR.map(channel => channel.toString(16).padStart(2, "0")).join(""),
            billboard: true, "depth-test": false, "z-index": 1000000
        }]
    });
    const featureLayerStyle = uint8ArrayToWasm(
        bytes => new coreLib.FeatureLayerStyle(bytes), new TextEncoder().encode(source)
    ) as FeatureLayerStyle;
    return {id: "view-geometry", shortId: "view-geometry", featureLayerStyle, source, visible: true,
        category: "base", additional: false, imported: false, modified: false, url: "", options: [], presets: [],
        sourceRef: {styleName: name, sourceKind: "editor"}};
}
