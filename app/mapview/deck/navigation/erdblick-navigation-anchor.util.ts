/** Renderer capabilities and physical-depth decoding for navigation and markers. */
import type {PickingInfo} from "@deck.gl/core";
import type {FeaturePickTarget} from "../../../inspection/feature-identity.model";
import type {NavigationAnchor, NavigationVisualTarget} from "./feature-navigation.model";
import {pickedSurfacePosition} from "../deck-geometry.util";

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
    drillPickEligible?: boolean;
}

/** Return the actual rendered physical hit of an eligible navigation layer. */
export function navigationTargetFromPickingInfo(picked: PickingInfo): NavigationVisualTarget | null {
    if (!(picked.layer?.props as DeckFeaturePickLayerProps | undefined)?.navigationAnchorEligible) return null;
    const position = pickedSurfacePosition(picked);
    return position ? {position, origin: "feature"} : null;
}

/** Return the physical hit only for a layer admitted to persistent marker placement. */
export function markerAnchorFromPickingInfo(picked: PickingInfo): NavigationAnchor | null {
    return (picked.layer?.props as DeckFeaturePickLayerProps | undefined)?.markerAnchorEligible
        ? pickedSurfacePosition(picked) : null;
}
