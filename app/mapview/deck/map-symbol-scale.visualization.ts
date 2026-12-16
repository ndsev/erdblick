import {LayerExtension, type Layer, type ProjectProps, type Viewport} from "@deck.gl/core";

/**
 * Give map symbols a larger or smaller logical pixel, while Deck still draws and
 * picks into the actual framebuffer. Deck converts logical pixels to clip space
 * using the viewport dimensions, and to map units using the Mercator scale.
 * Adjust those two conversions together. The original camera matrices, metres,
 * geographic positions and pointer coordinates all stay in the same space.
 *
 * Only shader uniforms see this view. In particular Deck must keep the original
 * viewport for canvas sizing, unprojection, tile selection and input events.
 */
export class MapSymbolProjection {
    private factor = 1;
    private projections = new WeakMap<Viewport, Viewport>();

    setScale(factor: number): void {
        if (factor === this.factor) return;
        this.factor = factor;
        this.projections = new WeakMap();
    }

    /** Return a shader-only projection for this draw, including offscreen and pick subviewports. */
    scaled(project: ProjectProps): ProjectProps | undefined {
        if (this.factor === 1) return undefined;
        const source = project.viewport;
        let viewport = this.projections.get(source);
        if (!viewport) {
            // An immutable view of the same projection. Keep the product of width
            // and pixel ratio exact so framebuffer sampling still addresses real pixels.
            viewport = Object.create(source, {
                width: {value: source.width / this.factor},
                height: {value: source.height / this.factor},
                scale: {value: source.scale / this.factor}
            }) as Viewport;
            this.projections.set(source, viewport);
        }
        return {...project, viewport, devicePixelRatio: (project.devicePixelRatio ?? 1) * this.factor};
    }
}

/**
 * Deck resolves the actual subviewport after running its effects. Apply the
 * symbol projection in the layer's draw hook, after that choice and before the
 * model draws. The same hook runs for visible pixels, label collision masks,
 * interaction masks and picking. Background rasters keep their usual projection.
 */
export class MapSymbolScaleExtension extends LayerExtension {
    static override extensionName = "MapSymbolScaleExtension";

    /** Preserve any author-supplied extensions when Deck clones a vector layer. */
    static withScaling(extensions: Layer["props"]["extensions"] = []): LayerExtension[] {
        return extensions.some(extension => extension instanceof MapSymbolScaleExtension)
            ? extensions
            : [...extensions, new MapSymbolScaleExtension()];
    }

    override draw(this: Layer, {shaderModuleProps}: {shaderModuleProps: {project?: ProjectProps}}): void {
        const projection: MapSymbolProjection | undefined = this.context.deck?.userData["mapSymbolProjection"];
        if (projection && shaderModuleProps?.project) {
            const project = projection.scaled(shaderModuleProps.project);
            if (project) this.setShaderModuleProps({project});
        }
    }
}
