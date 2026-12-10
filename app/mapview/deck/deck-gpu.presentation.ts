/**
 * One Deck device owns the resident vector buffers, text layer and highlight masks.
 * Streaming packets can arrive between frames. Publish them as a batch, and keep
 * retired buffers alive until Deck has rebound every model to the new generation.
 */
import {DrawingLayer} from "./drawing.layer";
import type {Device} from "@luma.gl/core";
import type {DeckInteractionOutline} from "./deck-interaction-outline.visualization";
import type {DeckLayerRegistry} from "./deck-layer-registry.util";
import type {DeckSemanticZIndex} from "./deck-semantic-z-index.visualization";
import {createErdblickVectorLayers, type ErdblickVectorLayer} from "./erdblick-vector.layer";
import {GpuSceneMaskController} from "./gpu-scene-mask.controller";
import {GpuScene, type GpuLabelReplacement} from "./gpu-scene.visualization";
import {createGpuTextLayerHost, type GpuTextLayerHost} from "./gpu-text-layer.host";

export class DeckGpuPresentation {
    private static readonly GPU_SCENE_REDRAW_QUIET_MS = 50;
    private static readonly GPU_SCENE_REDRAW_MAX_LATENCY_MS = 1_000;
    scene: GpuScene | null = null;
    vectors: readonly ErdblickVectorLayer[] = [];
    private readonly gpuVectorDisabledPickIndices = new Set<number>();
    text: GpuTextLayerHost | null = null;
    private drawings: DrawingLayer[] = [];
    mask: GpuSceneMaskController | null = null;
    private gpuSceneRedrawTimer: ReturnType<typeof setTimeout> | null = null;
    private gpuSceneRedrawBurstStartedAtMs = 0;
    private gpuSceneRedrawReason = "GPU scene changed";
    private gpuSceneRetirementFramesRemaining = 0;

    constructor(
        private readonly layerRegistry: DeckLayerRegistry,
        private readonly semanticZIndex: DeckSemanticZIndex,
        private readonly interactionOutline: DeckInteractionOutline,
        private readonly requestRender: (reason: string) => void,
        private readonly labelReplacement: () => GpuLabelReplacement | undefined = () => undefined,
        private readonly onSceneChanged: () => void = () => {}
    ) {}

    /** Publish the scene only after Deck has supplied the device that owns its resources. */
    attach(
        device: Device, viewIndex: number, is2d: boolean, semanticCompositingEnabled: boolean,
        showOccludedVertices: boolean, onFailure: (error: unknown) => void
    ): GpuScene {
        this.scene = new GpuScene(
            device,
            reason => this.requestGpuSceneRender(reason),
            error => {
                this.cancelGpuSceneRedraw();
                onFailure(error);
            }
        );
        this.scene.showOccludedVertices = showOccludedVertices;
        this.gpuVectorDisabledPickIndices.clear();
        if (semanticCompositingEnabled) {
            this.semanticZIndex.bindScene(
                this.scene,
                is2d,
                this.gpuVectorDisabledPickIndices
            );
        }
        this.vectors = createErdblickVectorLayers(
            `builtin/gpu-vector-${viewIndex}`,
            this.scene,
            is2d,
            this.gpuVectorDisabledPickIndices
        );
        this.text = createGpuTextLayerHost(
            `builtin/gpu-text-${viewIndex}`,
            this.scene,
            is2d
        );
        this.drawings = (["geometry", "interaction", "labels"] as const).map(drawingPass =>
            new DrawingLayer({
                id: `builtin/drawing-${viewIndex}-${drawingPass}`,
                data: [], scene: this.scene!, flattenZ: is2d, drawingPass,
                labelReplacement: this.labelReplacement,
                disabledPickIndices: this.gpuVectorDisabledPickIndices,
                pickable: true, drillPickEligible: true, navigationAnchorEligible: false,
                geometryPickEligible: drawingPass === "geometry" ? "source" : undefined
            })
        );
        this.drawings.forEach((layer, index) =>
            this.layerRegistry.upsert(layer.id, layer, [450, 4_002, 476][index]));
        this.mask = new GpuSceneMaskController(
            device,
            this.scene,
            this.interactionOutline,
            is2d
        );
        const vectorOrders = [350, 400, 4_000, 4_001];
        this.vectors.forEach((layer, index) =>
            this.layerRegistry.upsert(layer.id, layer, vectorOrders[index]));
        this.layerRegistry.upsert(
            this.text.id,
            this.text,
            475
        );

        return this.scene;
    }

    /** Release obsolete GPU generations after every retained layer has drawn its replacement. */
    afterFrame(): void {
        if (this.gpuSceneRetirementFramesRemaining > 0) {
            if (--this.gpuSceneRetirementFramesRemaining === 0) {
                this.scene?.releaseRetiredPresentationResources();
            } else {
                this.requestRender("Rebind GPU scene before resource retirement");
            }
        }
        this.mask?.releaseRetiredResources();
    }

    /** Uninstall draw layers before the renderer clears its registry and postprocessing targets. */
    detachLayers(): void {
        this.cancelGpuSceneRedraw();
        this.mask?.destroy();
        this.mask = null;
        this.semanticZIndex.unbindScene();
        this.gpuVectorDisabledPickIndices.clear();
        for (const layer of this.vectors) {
            this.layerRegistry.remove(layer.id);
        }
        if (this.text) {
            this.layerRegistry.remove(this.text.id);
        }
        for (const layer of this.drawings) this.layerRegistry.remove(layer.id);
        this.drawings = [];
        this.vectors = [];
        this.text = null;
    }

    /** Free resident scene buffers while the owning WebGL device is still valid. */
    releaseBuffers(): void {
        this.scene?.destroy();
        this.scene = null;
        this.gpuSceneRetirementFramesRemaining = 0;
    }

    /**
     * Present streamed scene mutations after a short quiet period with a hard latency bound.
     *
     * Packet admission runs independently of rendering. Waiting briefly lets many
     * uploads land before Chrome draws from the shared buffers, while the deadline
     * keeps large or continuous loads visibly progressive.
     */
    private requestGpuSceneRender(reason: string): void {
        const now = performance.now();
        if (this.gpuSceneRedrawBurstStartedAtMs === 0) {
            this.gpuSceneRedrawBurstStartedAtMs = now;
        }
        this.gpuSceneRedrawReason = reason;
        const dueAt = Math.min(
            now + DeckGpuPresentation.GPU_SCENE_REDRAW_QUIET_MS,
            this.gpuSceneRedrawBurstStartedAtMs + DeckGpuPresentation.GPU_SCENE_REDRAW_MAX_LATENCY_MS
        );
        if (this.gpuSceneRedrawTimer) {
            clearTimeout(this.gpuSceneRedrawTimer);
        }
        this.gpuSceneRedrawTimer = setTimeout(
            () => this.flushGpuSceneRender(),
            Math.max(0, dueAt - now)
        );
    }

    /** Publish one coherent scene generation after pending admissions or their latency deadline. */
    private flushGpuSceneRender(): void {
        this.gpuSceneRedrawTimer = null;
        this.gpuSceneRedrawBurstStartedAtMs = 0;
        const published = this.scene?.publishPresentation() ?? false;
        if (!published) {
            return;
        }
        for (const layer of this.vectors) {
            layer.sceneChanged();
        }
        this.text?.sceneChanged();
        for (const layer of this.drawings) layer.sceneChanged();
        this.mask?.sceneChanged();
        this.semanticZIndex.sceneChanged();
        this.onSceneChanged();
        // Keep the previous lookup generation alive through one complete
        // follow-up frame. Optional post-processing can make Deck draw again
        // before every retained model has observed the new presentation.
        this.gpuSceneRetirementFramesRemaining = 2;
        this.requestRender(this.gpuSceneRedrawReason);
    }

    /** Cancels a delayed scene redraw when the view and its GPU resources are retired. */
    private cancelGpuSceneRedraw(): void {
        if (this.gpuSceneRedrawTimer) {
            clearTimeout(this.gpuSceneRedrawTimer);
            this.gpuSceneRedrawTimer = null;
        }
        this.gpuSceneRedrawBurstStartedAtMs = 0;
    }
}
