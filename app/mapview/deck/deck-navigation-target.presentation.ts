/**
 * Display and project the current navigation target over a Deck view.
 * The view supplies target changes and owns the overlay lifetime; projection
 * calculations stay beside the DOM presentation that uses them.
 */
import type {WebMercatorViewport} from "@deck.gl/core";

import type {
    NavigationAnchor,
    NavigationScreenPosition,
    NavigationVisualTarget
} from "./navigation/feature-navigation.model";
import {longitudeInNearestWorld} from "./navigation/web-mercator-feature-navigation.adapter";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const TARGET_RADIUS_PX = 8;
const TARGET_CENTER_RADIUS_PX = 2.5;
const TARGET_RING_SEGMENTS = 40;
const TARGET_COLOR = "rgb(0, 229, 255)";

/** Screen-space geometry for one navigation target. */
export interface NavigationTargetProjection {
    center: NavigationScreenPosition;
    ring: NavigationScreenPosition[];
}

/**
 * Screen overlay for the navigation target.
 *
 * The target is a UI indicator rather than map geometry. Drawing its projected
 * outline in CSS pixels keeps its size independent of altitude, perspective,
 * device-pixel ratio, and transient WebGL drawing-buffer resizes.
 */
export class NavigationTargetOverlay {
    private readonly svg: SVGSVGElement;
    private readonly ring: SVGPathElement;
    private readonly center: SVGCircleElement;

    /**
     * Attach a non-interactive SVG overlay owned by this presentation; destroy()
     * removes it when the view is retired.
     */
    constructor(container: HTMLElement) {
        this.svg = document.createElementNS(SVG_NAMESPACE, "svg");
        this.svg.setAttribute("aria-hidden", "true");
        this.svg.setAttribute("data-testid", "navigation-target-overlay");
        this.svg.setAttribute("data-navigation-state", "clear");
        Object.assign(this.svg.style, {
            position: "absolute",
            inset: "0",
            width: "100%",
            height: "100%",
            overflow: "hidden",
            pointerEvents: "none",
            zIndex: "900",
            display: "none"
        });

        this.ring = document.createElementNS(SVG_NAMESPACE, "path");
        this.ring.setAttribute("fill", "none");
        this.ring.setAttribute("stroke", TARGET_COLOR);
        this.ring.setAttribute("stroke-width", "3");
        this.ring.setAttribute("stroke-linecap", "round");
        this.ring.setAttribute("stroke-linejoin", "round");

        this.center = document.createElementNS(SVG_NAMESPACE, "circle");
        this.center.setAttribute("r", TARGET_CENTER_RADIUS_PX.toString());
        this.center.setAttribute("fill", TARGET_COLOR);

        this.svg.append(this.ring, this.center);
        container.appendChild(this.svg);
    }

    /** Projects and displays a target, or hides it when it is outside the clip volume. */
    update(
        target: NavigationVisualTarget,
        viewport: WebMercatorViewport,
        state: "hover" | "active" = "hover",
        symbolScale = 1
    ): void {
        const projection = projectNavigationTarget(target, viewport, symbolScale);
        if (!projection) {
            this.clear();
            return;
        }
        this.ring.setAttribute("stroke-width", String(3 * symbolScale));
        this.center.setAttribute("r", String(TARGET_CENTER_RADIUS_PX * symbolScale));
        this.ring.setAttribute("d", closedSvgPath(projection.ring));
        this.center.setAttribute("cx", projection.center[0].toString());
        this.center.setAttribute("cy", projection.center[1].toString());
        this.svg.setAttribute("data-navigation-state", state);
        this.svg.style.display = "block";
    }

    /** Hides the target without removing its reusable DOM nodes. */
    clear(): void {
        this.svg.setAttribute("data-navigation-state", "clear");
        this.svg.style.display = "none";
    }

    /** Removes the overlay from its owning map container. */
    destroy(): void {
        this.svg.remove();
    }
}

/** Project a physical target to a screen-facing ring with a fixed CSS-pixel radius. */
export function projectNavigationTarget(
    target: NavigationVisualTarget,
    viewport: WebMercatorViewport,
    symbolScale = 1
): NavigationTargetProjection | null {
    const position: NavigationAnchor = [
        longitudeInNearestWorld(target.position[0], viewport.longitude),
        target.position[1],
        target.position[2]
    ];
    const targetInfo = viewport.getTargetInfo(position);
    if (!targetInfo?.isValid) {
        return null;
    }
    const projectedCenter = targetInfo.projectedPosition;
    const center: NavigationScreenPosition = [projectedCenter[0], projectedCenter[1]];
    const radius = TARGET_RADIUS_PX * symbolScale;
    const ring: NavigationScreenPosition[] = [];
    for (let index = 0; index < TARGET_RING_SEGMENTS; ++index) {
        const angle = index / TARGET_RING_SEGMENTS * Math.PI * 2;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        ring.push([
            center[0] + radius * cos,
            center[1] + radius * sin
        ]);
    }
    return {center, ring};
}

/** Serializes a closed screen-space polyline for the SVG target ring. */
function closedSvgPath(points: NavigationScreenPosition[]): string {
    if (!points.length) {
        return "";
    }
    return `M ${points.map(point => `${point[0]} ${point[1]}`).join(" L ")} Z`;
}
