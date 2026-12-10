/**
 * Compute dialog bounds from pointer movement and viewport constraints.
 * The dialog owns DOM listeners and applies the result; these calculations
 * keep corner resizing consistent and independently testable.
 */
export type AppDialogResizeHandle = "nw" | "ne" | "sw" | "se" | "e";

export interface AppDialogBounds {
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface AppDialogResizeLimits {
    viewportWidth: number;
    viewportHeight: number;
    minWidth: number;
    minHeight: number;
    maxWidth: number;
    maxHeight: number;
}

/** Resolves a computed pixel or percentage length against its containing viewport axis. */
export function resolveAppDialogCssLength(
    value: string,
    percentageBase: number,
    fallback: number
): number {
    const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(px|%)$/.exec(value.trim());
    if (!match) {
        return fallback;
    }
    const amount = Number(match[1]);
    if (!Number.isFinite(amount)) {
        return fallback;
    }
    return match[2] === "%" ? percentageBase * amount / 100 : amount;
}

/** Clamps one number to an ordered inclusive range. */
function clamp(value: number, minimum: number, maximum: number): number {
    return Math.min(Math.max(value, minimum), maximum);
}

/**
 * Resizes one horizontal or vertical interval while keeping the opposite edge fixed.
 * Reduce the minimum when the span between the fixed edge and viewport is smaller.
 */
function resizeAxis(
    startLow: number,
    startHigh: number,
    delta: number,
    moveLowEdge: boolean,
    viewportSize: number,
    minimumSize: number,
    maximumSize: number
): [number, number] {
    const fixedEdge = moveLowEdge ? startHigh : startLow;
    const availableSize = moveLowEdge ? fixedEdge : viewportSize - fixedEdge;
    const effectiveMinimum = Math.min(Math.max(1, minimumSize), Math.max(1, availableSize));
    const effectiveMaximum = Math.max(
        effectiveMinimum,
        Math.min(Math.max(effectiveMinimum, maximumSize), Math.max(effectiveMinimum, availableSize))
    );

    if (moveLowEdge) {
        const minimumLow = Math.max(0, fixedEdge - effectiveMaximum);
        const maximumLow = fixedEdge - effectiveMinimum;
        return [clamp(startLow + delta, minimumLow, maximumLow), fixedEdge];
    }

    const minimumHigh = fixedEdge + effectiveMinimum;
    const maximumHigh = Math.min(viewportSize, fixedEdge + effectiveMaximum);
    return [fixedEdge, clamp(startHigh + delta, minimumHigh, maximumHigh)];
}

/**
 * Calculates the moved edges for one AppDialog corner-resize gesture, clamped to
 * the viewport. Starting fixed edges must already lie inside the viewport;
 * they are preserved throughout the gesture.
 */
export function resizeAppDialogBounds(
    start: AppDialogBounds,
    deltaX: number,
    deltaY: number,
    handle: AppDialogResizeHandle,
    limits: AppDialogResizeLimits
): AppDialogBounds {
    const startRight = start.left + start.width;
    const startBottom = start.top + start.height;
    const [left, right] = resizeAxis(
        start.left,
        startRight,
        deltaX,
        handle.endsWith("w"),
        limits.viewportWidth,
        limits.minWidth,
        limits.maxWidth
    );
    const [top, bottom] = handle === "e" ? [start.top, startBottom] : resizeAxis(
        start.top,
        startBottom,
        deltaY,
        handle.startsWith("n"),
        limits.viewportHeight,
        limits.minHeight,
        limits.maxHeight
    );

    return {
        left,
        top,
        width: right - left,
        height: bottom - top
    };
}
