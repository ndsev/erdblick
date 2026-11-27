import type {FeatureLayerStyle} from "../../build/libs/core/erdblick-core";
import {coreLib, uint8ArrayToWasm} from "../integrations/wasm.adapter";
import type {ErdblickStyle} from "../mapstyle/mapstyle.model";

/** These two paints belong to the view. Subset channels supply visibility and
 * retain original vertex identities independently of any product stylesheet. */
export function createGeometryDisplayStyle(): ErdblickStyle {
    const name = "View geometry";
    const common = {scope: "shapepoint", billboard: true, color: "#e5eef5", "z-index": 1000000};
    const source = JSON.stringify({
        name, version: 2,
        "interaction-effects": {hover: {tint: "#e5eef5", "tint-mix": 1, "edge-width": 3}},
        rules: [
            {...common, geometry: ["point", "line", "polygon", "mesh"], "point-shape": "square-outline", width: 7},
            {
                ...common, geometry: "line",
                "point-tangent-mode": "end-arrow",
                "point-tangent-length": 15,
                "point-tangent-thickness": 1.8,
                "z-index": 999999
            }
        ]
    });
    const featureLayerStyle = uint8ArrayToWasm(
        bytes => new coreLib.FeatureLayerStyle(bytes), new TextEncoder().encode(source)
    ) as FeatureLayerStyle;
    return {id: "view-geometry", shortId: "view-geometry", featureLayerStyle, source, visible: true,
        category: "base", additional: false, imported: false, modified: false, url: "", options: [], presets: [],
        sourceRef: {styleName: name, sourceKind: "editor"}};
}
