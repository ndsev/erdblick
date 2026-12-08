/**
 * Owns one view’s CSS canvas size and WebGL drawing buffer. Opening a side panel
 * temporarily clips the old projection so the map stays still. A navigation
 * command switches back to the available size before centering its target.
 */
import type {Deck as DeckGl, FirstPersonView, MapView} from "@deck.gl/core";
import type {Device} from "@luma.gl/core";

export class DeckCanvasLayout {
    private static readonly CANVAS_RESIZE_DEBOUNCE_MS = 64;
    static readonly devicePixels = 1;
    private static readonly CANVAS_STYLE: Partial<CSSStyleDeclaration> = {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        display: "block"
    };
    private canvasResizeTimer: ReturnType<typeof setTimeout> | null = null;
    private lastCanvasCssSize?: { width: number; height: number };
    private clippedLayoutCanvasCssSize?: { width: number; height: number };
    private layoutResizeRestoreRaf?: number;


    constructor(
        private readonly containerId: string,
        private readonly getDeck: () => Pick<DeckGl<FirstPersonView | MapView>, "setProps" | "getCanvas"> | null,
        private readonly getDevice: () => Device | null,
        private readonly requestRender: (reason: string) => void
    ) {}

    get cssSize() { return this.lastCanvasCssSize; }

    /** Record the projection dimensions immediately, even while the GPU resize is debounced. */
    rememberSize(width: number, height: number): void {
        this.lastCanvasCssSize = this.normalizedCanvasCssSize(width, height);
    }

    /** Cancel queued callbacks before the canvas and its drawing buffer are released. */
    dispose(): void {
        this.cancelCanvasResizeScheduling();
        this.cancelLayoutResizeRestore();
        this.lastCanvasCssSize = undefined;
        this.clippedLayoutCanvasCssSize = undefined;
    }

    /**
     * Keeps the rendered map stationary while the right dock changes the available layout width.
     *
     * A camera correction cannot preserve a pitched scene because different elevations project at
     * different depths. Instead, a shrinking dock clips the existing viewport at the right edge.
     * Closing the dock restores percentage sizing once the original viewport fits again.
     */
    prepareForLayoutResize(targetCssSize: { width: number; height: number }): void {
        const deck = this.getDeck();
        if (!deck) {
            return;
        }
        const nextSize = this.normalizedCanvasCssSize(targetCssSize.width, targetCssSize.height);
        if (!Number.isFinite(nextSize.width) || !Number.isFinite(nextSize.height)
            || nextSize.width <= 0 || nextSize.height <= 0) {
            return;
        }

        const previousSize = this.clippedLayoutCanvasCssSize ?? this.lastCanvasCssSize;
        const startsRightEdgeClip = !this.clippedLayoutCanvasCssSize
            && previousSize
            && nextSize.width < previousSize.width
            && nextSize.height === previousSize.height;
        const keepsRightEdgeClip = this.clippedLayoutCanvasCssSize
            && nextSize.width < this.clippedLayoutCanvasCssSize.width
            && nextSize.height === this.clippedLayoutCanvasCssSize.height;
        if (startsRightEdgeClip || keepsRightEdgeClip) {
            const clippedSize = this.clippedLayoutCanvasCssSize ?? previousSize!;
            this.clippedLayoutCanvasCssSize = clippedSize;
            this.cancelLayoutResizeRestore();
            this.cancelCanvasResizeScheduling();
            const clippedStyle = this.canvasStyleAtFixedSize(clippedSize);
            deck.setProps({
                width: clippedSize.width,
                height: clippedSize.height,
                style: clippedStyle
            });
            Object.assign(deck.getCanvas()?.style ?? {}, clippedStyle);
            this.getDevice()?.getDefaultCanvasContext().setDrawingBufferSize(
                clippedSize.width,
                clippedSize.height
            );
            this.requestRender("Clip map for layout resize");
            return;
        }

        this.clippedLayoutCanvasCssSize = undefined;
        this.lastCanvasCssSize = nextSize;
        this.cancelCanvasResizeScheduling();
        const fixedStyle = this.canvasStyleAtFixedSize(nextSize);
        deck.setProps({
            width: nextSize.width,
            height: nextSize.height,
            style: fixedStyle
        });
        Object.assign(deck.getCanvas()?.style ?? {}, fixedStyle);
        this.getDevice()?.getDefaultCanvasContext().setDrawingBufferSize(
            nextSize.width,
            nextSize.height
        );
        this.cancelLayoutResizeRestore();
        this.layoutResizeRestoreRaf = window.requestAnimationFrame(() => {
            this.layoutResizeRestoreRaf = undefined;
            this.getDeck()?.setProps({
                width: "100%",
                height: "100%",
                style: DeckCanvasLayout.CANVAS_STYLE
            });
            this.requestRender("Layout resized");
        });
        this.requestRender("Prepare layout resize");
    }

    /** Uses the visible map area for an explicit jump after a dock clipped the old projection. */
    prepareForNavigation(): void {
        if (!this.clippedLayoutCanvasCssSize) {
            return;
        }
        const container = document.getElementById(this.containerId);
        if (!container || container.clientWidth <= 0 || container.clientHeight <= 0) {
            return;
        }
        // Resizing alone preserves the old scene. A requested jump instead centers its target
        // inside the available area, rather than under the dock in the old, wider canvas.
        this.clippedLayoutCanvasCssSize = undefined;
        this.lastCanvasCssSize = this.normalizedCanvasCssSize(container.clientWidth, container.clientHeight);
        this.prepareForLayoutResize(this.lastCanvasCssSize);
    }

    /** Returns the absolute canvas style used while a side-dock resize clips the old projection. */
    private canvasStyleAtFixedSize(size: { width: number; height: number }): Partial<CSSStyleDeclaration> {
        return {
            ...DeckCanvasLayout.CANVAS_STYLE,
            width: `${size.width}px`,
            height: `${size.height}px`
        };
    }

    /** Normalizes browser-reported CSS canvas dimensions to the pixel grid deck viewports use. */
    private normalizedCanvasCssSize(cssWidth: number, cssHeight: number): { width: number; height: number } {
        return {
            width: Math.max(1, Math.floor(cssWidth)),
            height: Math.max(1, Math.floor(cssHeight))
        };
    }

    /** Creates the absolute-positioned canvas deck will render into. */
    createDeckCanvas(container: HTMLDivElement): HTMLCanvasElement {
        const canvas = document.createElement("canvas");
        Object.assign(canvas.style, DeckCanvasLayout.CANVAS_STYLE);
        container.appendChild(canvas);
        return canvas;
    }

    /** Creates the WebGL2 context and reports useful diagnostics when Chromium rejects it. */
    createWebGl2Context(canvas: HTMLCanvasElement, container: HTMLDivElement, antialias: boolean): WebGL2RenderingContext {
        let contextCreationStatus = "";
        const onContextCreationError: EventListener = (event) => {
            const statusMessage = "statusMessage" in event ? event.statusMessage : "";
            contextCreationStatus = typeof statusMessage === "string" && statusMessage
                ? statusMessage
                : "Browser did not provide a WebGL creation status.";
        };
        const attributes: WebGLContextAttributes = {
            alpha: true,
            antialias,
            depth: true,
            stencil: false,
            preserveDrawingBuffer: false,
            powerPreference: "high-performance",
            failIfMajorPerformanceCaveat: false
        };

        canvas.addEventListener("webglcontextcreationerror", onContextCreationError);
        const gl = canvas.getContext("webgl2", attributes);
        canvas.removeEventListener("webglcontextcreationerror", onContextCreationError);
        if (gl) {
            return gl;
        }

        const diagnostics = [
            `WebGL2 context for #${this.containerId} could not be created.`,
            `container=${container.clientWidth}x${container.clientHeight}`,
            `drawingBuffer=${canvas.width}x${canvas.height}`,
            `webgl2Global=${typeof window !== "undefined" && "WebGL2RenderingContext" in window}`,
            `status=${contextCreationStatus || "none"}`,
            `userAgent=${typeof navigator !== "undefined" ? navigator.userAgent : "unknown"}`
        ];
        canvas.remove();
        throw new Error(diagnostics.join(" "));
    }

    /** Keeps the WebGL drawing buffer in sync with the CSS size and configured device-pixel policy. */
    setCanvasDrawingBufferSize(canvas: HTMLCanvasElement, cssWidth: number, cssHeight: number): void {
        const width = Math.max(1, Math.round(cssWidth * DeckCanvasLayout.devicePixels));
        const height = Math.max(1, Math.round(cssHeight * DeckCanvasLayout.devicePixels));
        if (canvas.width === width && canvas.height === height) {
            return;
        }
        canvas.width = width;
        canvas.height = height;
    }

    /** Debounces drawing-buffer resizes so live DOM layout changes do not thrash WebGL state. */
    scheduleCanvasResize(cssWidth: number, cssHeight: number): void {
        this.cancelCanvasResizeScheduling();
        this.canvasResizeTimer = setTimeout(() => {
            this.canvasResizeTimer = null;
            this.applyCanvasResize(cssWidth, cssHeight);
        }, DeckCanvasLayout.CANVAS_RESIZE_DEBOUNCE_MS);
    }

    /** Applies the pending drawing-buffer resize using the deck device when available. */
    private applyCanvasResize(cssWidth: number, cssHeight: number): void {
        const width = Math.max(1, Math.round(cssWidth * DeckCanvasLayout.devicePixels));
        const height = Math.max(1, Math.round(cssHeight * DeckCanvasLayout.devicePixels));
        const canvasContext = this.getDevice()?.getDefaultCanvasContext();
        if (canvasContext) {
            const [currentWidth, currentHeight] = canvasContext.getDrawingBufferSize();
            if (currentWidth === width && currentHeight === height) {
                return;
            }
            canvasContext.setDrawingBufferSize(width, height);
            this.requestRender("Canvas resized");
            return;
        }
        const canvas = this.getDeck()?.getCanvas();
        if (!canvas) {
            return;
        }
        this.setCanvasDrawingBufferSize(canvas, cssWidth, cssHeight);
        this.requestRender("Canvas resized");
    }

    /** Cancels any pending debounced canvas resize. */
    private cancelCanvasResizeScheduling(): void {
        if (this.canvasResizeTimer !== null) {
            clearTimeout(this.canvasResizeTimer);
            this.canvasResizeTimer = null;
        }
    }

    /** Cancels any queued restoration of deck's percentage-sized canvas. */
    private cancelLayoutResizeRestore(): void {
        if (this.layoutResizeRestoreRaf !== undefined) {
            window.cancelAnimationFrame(this.layoutResizeRestoreRaf);
            this.layoutResizeRestoreRaf = undefined;
        }
    }
}
