/**
 * Renderer-independent view, camera, navigation and scene contracts.
 * Application services and components use these public shapes without loading
 * a particular Deck controller or owning its rendering resources.
 */
import type { Signal } from "@angular/core";
import { BehaviorSubject, type Observable } from "rxjs";
import { Viewport } from "../../build/libs/core/erdblick-core";
import { TileFeatureId } from "../inspection/inspection.model";
import { CameraViewState } from "./mapview.model";

/** Aim a feature jump at its WGS84 elevation, at a distance fitted to its extent. */
export interface FeatureViewTarget {
    x: number;
    y: number;
    targetHeight: number;
    viewingDistance: number;
}

/** WGS84 rectangle used for fit-to-bounds navigation requests. */
export interface RenderRectangle {
    west: number;
    south: number;
    east: number;
    north: number;
}

/** Ground coordinates of one polygon: exterior ring followed by its holes. */
export type LocationPolygon = [number, number][][];

/** Transient area navigation; boundaries are never persisted in camera or search state. */
export interface LocationArea {
    rectangle: RenderRectangle;
    polygons?: LocationPolygon[];
    label: string;
    representativePoint?: [number, number];
}

/** Generic 3D vector payload used by view-agnostic navigation topics. */
export interface RenderVector3 {
    x: number;
    y: number;
    z: number;
}

/** Semantic source of a physical navigation target. */
export type RenderNavigationTargetOrigin =
    | "feature"
    | "ground"
    | "unknown";

/** Physical surface used as a 3D navigation or first-person camera target. */
export interface RenderNavigationTarget {
    position: [longitude: number, latitude: number, altitude: number];

    /** Application identities represented by the surface; empty for ground or identity-less geometry. */
    featureIds: TileFeatureId[];
    origin?: RenderNavigationTargetOrigin;
}

/** Logical feature result returned by bounded rendered-object picking operations. */
export interface RenderedFeaturePickResult {
    /** Exact feature identities represented by the first resolved render object. */
    topFeatureIds: TileFeatureId[];

    /** Unique exact feature identities in renderer traversal order. */
    featureIds: TileFeatureId[];
}

export type RenderBackend = "deck";

/** Camera handoff when a view-count change recreates the surviving renderer. */
export interface RenderViewCameraState {
    camera: CameraViewState;
    firstPerson?: {
        position: [longitude: number, latitude: number, altitude: number];
        bearing: number;
        pitch: number;
    };
}

export const MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT = "erdblick-map-view-layout-resize-prepare";

/** Opaque handle that lets visualizations talk to the currently active renderer implementation. */
export interface IRenderSceneHandle {
    readonly renderer: RenderBackend;
    readonly scene: unknown;
}

/**
 * Minimal renderer abstraction used by the rest of the frontend.
 * Views expose picking, camera sync, and movement without leaking deck-specific details upward.
 */
export interface IRenderView {
    readonly viewId: string;
    /** Ground distance at the scale bar and the corresponding CSS pixel width. */
    readonly mapScale: Signal<{width: number; meters: number} | undefined>;
    readonly viewIndex: number;
    readonly hoveredFeatureIds: BehaviorSubject<TileFeatureId[]>;
    readonly firstPersonViewActive: BehaviorSubject<boolean>;

    /** Emits when this renderer generation can no longer be used safely. */
    readonly rendererInvalidated: Observable<void>;

    setup(): Promise<void>;
    destroy(): Promise<void>;
    isAvailable(): boolean;
    requestRender(): void;

    /** Forces a frame and freezes its canvas before a non-preserved WebGL drawing buffer is cleared. */
    captureCanvas(scale: number): { canvas: HTMLCanvasElement; dataUrl: string };
    prepareForLayoutResize(targetCssSize: { width: number; height: number }): void;
    setDesktopDrillPickingEnabled(enabled: boolean): void;

    getCanvasClientRect(): DOMRect;
    getCameraHeadingDegrees(): number;
    onTick(cb: () => void): void;
    offTick(cb: () => void): void;
    getSceneMode(): unknown;
    getSceneHandle(): IRenderSceneHandle;

    pickCartographic(screenPos: { x: number; y: number }): { lon: number; lat: number; alt: number } | undefined;
    pickNavigationTarget(screenPos: { x: number; y: number }): RenderNavigationTarget | undefined;
    drillPickFeatures(
        screenPos: { x: number; y: number },
        radius: number,
        maxObjects: number
    ): Promise<RenderedFeaturePickResult>;
    setViewFromState(cameraData: CameraViewState): void;
    getViewState(): CameraViewState;

    /** Reads the live renderer pose without persisting it; unavailable in first-person mode. */
    getLiveCameraState(): CameraViewState | undefined;

    /** Whether a human camera gesture currently owns this view. */
    isCameraInteractionActive(): boolean;
    prepareForViewRemoval(): RenderViewCameraState;
    restoreCameraState(state: RenderViewCameraState): void;
    computeViewport(): Viewport | undefined;
    enterFirstPersonView(target: RenderNavigationTarget): void;
    exitFirstPersonView(): void;
    isFirstPersonViewActive(): boolean;

    moveUp(): void;
    moveDown(): void;
    moveLeft(): void;
    moveRight(): void;
    zoomIn(): void;
    zoomOut(): void;
    resetOrientation(): void;
}
