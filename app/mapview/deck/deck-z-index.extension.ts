import {Layer, LayerContext, LayerExtension} from "@deck.gl/core";

const zIndexShaderModule = {
    name: "erdblickZIndex",
    inject: {
        "vs:#decl": `
in float zIndexOffsets;
`,
        "vs:DECKGL_FILTER_GL_POSITION": `
  // Subtracting offset*w applies a perspective-independent NDC depth bias.
  position.z -= zIndexOffsets * position.w;
`
    }
};

/**
 * Separates coplanar objects according to an ordinal style z-index.
 *
 * The attribute already contains a tiny clip-space bias. Keeping the shader
 * transform linear lets the CPU rank sparse or very large authored values
 * without turning values such as a uint16 drawing order into physical height.
 */
export class DeckZIndexExtension extends LayerExtension {
    static override defaultProps = {
        getZIndexOffset: {type: "accessor", value: 0}
    };
    static override extensionName = "DeckZIndexExtension";

    /** Installs the clip-space position hook on any WebGL vector layer. */
    override getShaders(): unknown {
        return {modules: [zIndexShaderModule]};
    }

    /** Registers one dynamic attribute that follows each layer's tessellation. */
    override initializeState(this: Layer, _context: LayerContext): void {
        this.getAttributeManager()?.add({
            zIndexOffsets: {
                size: 1,
                stepMode: "dynamic",
                accessor: "getZIndexOffset",
                defaultValue: 0
            }
        });
    }
}
