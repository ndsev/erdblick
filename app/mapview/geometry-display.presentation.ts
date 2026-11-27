import type {FeatureLayerStyle} from "../../build/libs/core/erdblick-core";
import {coreLib, uint8ArrayToWasm} from "../integrations/wasm.adapter";
import type {ErdblickStyle} from "../mapstyle/mapstyle.model";

/** Generic vertex squares belong to the view. Subset channels supply visibility and
 * retain original vertex identities independently of any product stylesheet. */
export function createGeometryDisplayStyle(): ErdblickStyle {
    const name = "View geometry";
    const source = JSON.stringify({
        name, version: 2,
        "interaction-effects": {hover: {tint: "#e5eef5", "tint-mix": 1, "edge-width": 3}},
        rules: [{
            scope: "shapepoint", geometry: ["point", "line", "polygon", "mesh"],
            // The caps of a thick vertical line can cover its far vertex in a pitched view.
            // Draw these inspection handles above the feature they identify.
            "point-shape": "square-outline", width: 7, color: "#e5eef5",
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
