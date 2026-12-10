/**
 * Resolve rendered feature picks into stable navigation anchors.
 * Renderer geometry, physical-altitude metadata and fallback depth coordinates
 * provide candidate positions; the active view decides when to navigate and how
 * to retain the resulting target.
 */
import {closestVisibleProjectedSegmentPoint, pickedSurfacePosition} from "../deck-geometry.util";
import type { Deck, PickingInfo } from "@deck.gl/core";
import { addMetersToLngLat } from "@math.gl/web-mercator";
import type { TileFeatureId } from "../../../inspection/inspection.model";
import type { FeaturePickTarget } from "../../../inspection/feature-identity.model";
import type {
    NavigationAnchor,
    NavigationScreenPosition,
    NavigationSurfaceNormal,
    NavigationTargetOrigin,
    NavigationVisualTarget
} from "./feature-navigation.model";

const NAVIGATION_PICK_DEPTH = 32;

/** Fixed CSS-pixel broad-phase tolerance for feature navigation. */
export const NAVIGATION_PICK_RADIUS_PIXELS = 4;

/** Picking metadata emitted by Erdblick feature-representation layers. */
export interface DeckFeaturePickLayerProps {
    tileKey?: string;
    searchResultFeatureIds?: string[];
    featureAddresses?: ArrayLike<number | null>;
    featureAddressesByPath?: ArrayLike<number | null>;
    subsetPickResolver?: (pickIndex: number) => FeaturePickTarget[];
    navigationAnchorEligible?: boolean;
    /** Physical geometry usable by authoring, independently of navigation policy. */
    geometryPickEligible?: "source" | "surface";
    /** A lightweight identity representation may stand in for the mesh while the pointer moves. */
    hoverIdentityEligible?: boolean;
    markerAnchorEligible?: boolean;
    markerAnchorPositionIsWgs84?: boolean;
    drillPickEligible?: boolean;
    coordinateOrigin?: NavigationAnchor;
    anchorPositions?: ArrayLike<number>;
    surfaceNormals?: ArrayLike<number>;
    pathCenterline?: {
        positions: ArrayLike<number>;
        startIndices: ArrayLike<number>;
        coordinateOrigin: NavigationAnchor;
    };
}

/** Physical coordinate and application value accepted from one Erdblick deep pick. */
export interface NavigationAnchorPick<ValueT> {
    position: NavigationAnchor;
    surfaceNormal?: NavigationSurfaceNormal;
    origin?: NavigationTargetOrigin;
    value: ValueT;
}

/**
 * Resolves the topmost eligible physical representation whose application value
 * is accepted. When equality is supplied, a deeper representation of the same
 * feature may contribute a surface normal without changing the topmost anchor.
 * At most 32 Deck hits are considered. screenPosition/radius use CSS pixels;
 * returned positions are WGS84 longitude/latitude degrees and altitude metres.
 */
export function pickNavigationAnchor<ValueT>(
    deck: Pick<Deck, "pickMultipleObjects">,
    screenPosition: NavigationScreenPosition,
    resolveValue: (picked: PickingInfo) => ValueT | null,
    sameValue?: (first: ValueT, second: ValueT) => boolean,
    radius = NAVIGATION_PICK_RADIUS_PIXELS,
    layerIds?: string[]
): NavigationAnchorPick<ValueT> | undefined {
    const pickedObjects = deck.pickMultipleObjects({
        x: screenPosition[0],
        y: screenPosition[1],
        radius,
        depth: NAVIGATION_PICK_DEPTH,
        ...(layerIds ? { layerIds } : {}),
        unproject3D: true
    });
    let firstMatch: NavigationAnchorPick<ValueT> | undefined;
    for (const picked of pickedObjects) {
        const target = navigationTargetFromPickingInfo({
            ...picked,
            x: screenPosition[0],
            y: screenPosition[1]
        }, radius);
        if (!target) {
            continue;
        }
        const value = resolveValue(picked);
        if (value === null) {
            continue;
        }
        if (!firstMatch) {
            firstMatch = { ...target, value };
            if (target.surfaceNormal || !sameValue) {
                return firstMatch;
            }
            continue;
        }
        if (target.surfaceNormal && sameValue?.(firstMatch.value, value)) {
            return { ...firstMatch, surfaceNormal: target.surfaceNormal };
        }
    }
    return firstMatch;
}

/** Returns the finite physical coordinate of an eligible camera-navigation layer. */
export function navigationAnchorFromPickingInfo(picked: PickingInfo): NavigationAnchor | null {
    return navigationTargetFromPickingInfo(picked)?.position ?? null;
}

/**
 * Returns the finite physical target and optional surface orientation of an
 * eligible camera-navigation layer. Gestures prefer the actual surface hit.
 * Other callers can snap to a declared point or path centerline within the
 * screen-distance tolerance.
 */
export function navigationTargetFromPickingInfo(
    picked: PickingInfo,
    maxScreenDistancePx = NAVIGATION_PICK_RADIUS_PIXELS,
    preferPickedCoordinate = false
): NavigationVisualTarget | null {
    const layerProps = picked.layer?.props as DeckFeaturePickLayerProps | undefined;
    if (!layerProps?.navigationAnchorEligible) {
        return null;
    }
    const position = physicalAnchorFromPickingInfo(
        picked,
        layerProps,
        maxScreenDistancePx,
        preferPickedCoordinate
    );
    if (!position) {
        return null;
    }
    const surfaceNormal = surfaceNormalFromPickingInfo(picked, layerProps);
    const origin = navigationTargetOrigin(picked, layerProps);
    return surfaceNormal
        ? { position, surfaceNormal, origin }
        : { position, origin };
}

/** Classifies renderer-owned pick proxies without exposing that metadata to deck.gl. */
function navigationTargetOrigin(
    picked: PickingInfo,
    layerProps: DeckFeaturePickLayerProps
): NavigationTargetOrigin {
    if (layerProps.pathCenterline) {
        return "path";
    }
    if (String(picked.layer?.id ?? "").includes("/gltf-pick-proxy")) {
        return "gltf-proxy";
    }
    return "feature";
}

/** Returns the finite physical coordinate of an eligible persistent-marker layer. */
export function markerAnchorFromPickingInfo(picked: PickingInfo): NavigationAnchor | null {
    const layerProps = picked.layer?.props as DeckFeaturePickLayerProps | undefined;
    return layerProps?.markerAnchorEligible
        ? physicalAnchorFromPickingInfo(
            picked,
            layerProps,
            NAVIGATION_PICK_RADIUS_PIXELS
        )
        : null;
}

/** Use the physical surface or a layer-provided snap point, in the caller’s preferred order. */
function physicalAnchorFromPickingInfo(
    picked: PickingInfo,
    layerProps: DeckFeaturePickLayerProps,
    maxScreenDistancePx: number,
    preferPickedCoordinate = false
): NavigationAnchor | null {
    const surface = pickedSurfacePosition(picked);
    if (preferPickedCoordinate && surface) {
        return surface;
    }

    if (layerProps.pathCenterline) {
        const pathAnchor = nearestPathCenterlineAnchor(
            picked,
            layerProps.pathCenterline,
            maxScreenDistancePx
        );
        return pathAnchor;
    }

    const pickedIndex = Number(picked.index);
    if (layerProps.anchorPositions
        && layerProps.coordinateOrigin
        && Number.isInteger(pickedIndex)
        && pickedIndex >= 0) {
        const offset = pickedIndex * 3;
        if (offset + 2 < layerProps.anchorPositions.length) {
            return meterOffsetAnchor(
                layerProps.coordinateOrigin,
                [
                    Number(layerProps.anchorPositions[offset]),
                    Number(layerProps.anchorPositions[offset + 1]),
                    Number(layerProps.anchorPositions[offset + 2])
                ]
            );
        }
    }

    const objectPosition = picked.object?.position;
    if (Array.isArray(objectPosition) && objectPosition.length >= 3) {
        const position: NavigationAnchor = [
            Number(objectPosition[0]),
            Number(objectPosition[1]),
            Number(objectPosition[2])
        ];
        if (position.every(Number.isFinite)) {
            if (layerProps.markerAnchorPositionIsWgs84) {
                return position;
            }
            if (layerProps.coordinateOrigin) {
                return meterOffsetAnchor(layerProps.coordinateOrigin, position);
            }
        }
    }

    return surface;
}

/** Reads and normalizes one per-surface local east/north/up normal. */
function surfaceNormalFromPickingInfo(
    picked: PickingInfo,
    layerProps: DeckFeaturePickLayerProps
): NavigationSurfaceNormal | null {
    const pickedIndex = Number(picked.index);
    if (!layerProps.surfaceNormals
        || !Number.isInteger(pickedIndex)
        || pickedIndex < 0) {
        return null;
    }
    const offset = pickedIndex * 3;
    if (offset + 2 >= layerProps.surfaceNormals.length) {
        return null;
    }
    const normal: NavigationSurfaceNormal = [
        Number(layerProps.surfaceNormals[offset]),
        Number(layerProps.surfaceNormals[offset + 1]),
        Number(layerProps.surfaceNormals[offset + 2])
    ];
    const length = Math.hypot(normal[0], normal[1], normal[2]);
    return Number.isFinite(length) && length > 1e-6
        ? [normal[0] / length, normal[1] / length, normal[2] / length]
        : null;
}

/** Converts one local meter-offset coordinate into its layer's WGS84 frame. */
function meterOffsetAnchor(
    coordinateOrigin: NavigationAnchor,
    offset: NavigationAnchor
): NavigationAnchor | null {
    const position = addMetersToLngLat(coordinateOrigin, offset);
    if (position.length < 3 || !position.every(Number.isFinite)) {
        return null;
    }
    return [position[0], position[1], position[2]];
}

/**
 * Snaps a picked path ribbon point to its base centerline, choosing the segment
 * nearest the pointer in screen space and perspective-correcting its XYZ
 * interpolation. The tolerance is in CSS pixels.
 */
function nearestPathCenterlineAnchor(
    picked: PickingInfo,
    path: DeckFeaturePickLayerProps["pathCenterline"],
    maxScreenDistancePx: number
): NavigationAnchor | null {
    const viewport = picked.viewport;
    const pathIndex = Number(picked.index);
    const screenPosition: NavigationScreenPosition = [
        Number(picked.x) - Number(viewport?.x ?? 0),
        Number(picked.y) - Number(viewport?.y ?? 0)
    ];
    if (!path
        || !picked.layer
        || !viewport
        || !screenPosition.every(Number.isFinite)
        || !Number.isInteger(pathIndex)
        || pathIndex < 0
        || pathIndex + 1 >= path.startIndices.length) {
        return null;
    }

    const start = Number(path.startIndices[pathIndex]);
    const end = Number(path.startIndices[pathIndex + 1]);
    if (end - start < 2) {
        return null;
    }

    let bestDistanceSquared = Number.POSITIVE_INFINITY;
    let bestSegment: {
        first: NavigationAnchor;
        second: NavigationAnchor;
        fraction: number;
    } | null = null;
    for (let vertexIndex = start; vertexIndex + 1 < end; vertexIndex++) {
        const firstOffset = vertexIndex * 3;
        const secondOffset = firstOffset + 3;
        const firstLocal: NavigationAnchor = [
            Number(path.positions[firstOffset]),
            Number(path.positions[firstOffset + 1]),
            Number(path.positions[firstOffset + 2])
        ];
        const secondLocal: NavigationAnchor = [
            Number(path.positions[secondOffset]),
            Number(path.positions[secondOffset + 1]),
            Number(path.positions[secondOffset + 2])
        ];
        const firstCommon = picked.layer.projectPosition(firstLocal, { autoOffset: false });
        const secondCommon = picked.layer.projectPosition(secondLocal, { autoOffset: false });
        const nearest = closestVisibleProjectedSegmentPoint(
            viewport.pixelProjectionMatrix,
            firstCommon,
            secondCommon,
            screenPosition
        );
        if (nearest && nearest.distanceSquared < bestDistanceSquared) {
            bestDistanceSquared = nearest.distanceSquared;
            bestSegment = {
                first: firstLocal,
                second: secondLocal,
                fraction: nearest.fraction
            };
        }
    }
    if (!bestSegment
        || bestDistanceSquared > Math.max(0, maxScreenDistancePx) ** 2) {
        return null;
    }
    const fraction = bestSegment.fraction;
    const localPosition: NavigationAnchor = [
        bestSegment.first[0] + (bestSegment.second[0] - bestSegment.first[0]) * fraction,
        bestSegment.first[1] + (bestSegment.second[1] - bestSegment.first[1]) * fraction,
        bestSegment.first[2] + (bestSegment.second[2] - bestSegment.first[2]) * fraction
    ];
    return meterOffsetAnchor(path.coordinateOrigin, localPosition);
}
