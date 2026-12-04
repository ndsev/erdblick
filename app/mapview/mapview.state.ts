import { clampLod3TileThreshold, DEFAULT_LOD3_TILE_THRESHOLD } from "./presentation-lod.model";
import {
    DEFAULT_POINT_CLOUD_POLICY,
    pointCloudDetailSchema,
    pointCloudMaxPointsSchema,
    type PointCloudPolicy
} from "./point-cloud-policy.model";
import { clampTileSubsetRenderWorkerCount, DEFAULT_VISIBLE_TILE_LIMIT } from "./tile-render-policy.model";
import { Injectable } from "@angular/core";
import { Params } from "@angular/router";
import { z } from "zod";
import {
    BackgroundLayerConfig,
    clampBackgroundOpacity,
    DEFAULT_BACKGROUND_LAYER_ID,
    DEFAULT_BACKGROUND_OPACITY
} from "./background-layer.model";
import { roundCoordinateStateValue } from "../coordinates/coordinate-precision.util";
import { Cartographic, GeoMath } from "../integrations/geo.adapter";
import { Boolish, PerViewState } from "../appstate/appstate.model";
import { cloneStateValue } from "../appstate/appstate-values.model";
import { AppStateService } from "../appstate/appstate.service";
import {
    BackgroundLayerViewState,
    CameraViewState,
    clampFeatureZoomClearanceMeters,
    clampMapZoomStep,
    clampTileGridOpacity,
    DEFAULT_FEATURE_ZOOM_CLEARANCE_METERS,
    DEFAULT_MAP_ZOOM_STEP,
    DEFAULT_TILE_GRID_COLOR,
    DEFAULT_TILE_GRID_LEVEL,
    DEFAULT_TILE_GRID_OPACITY,
    normalizeMapColor,
    DEFAULT_MAP_BACKGROUND_COLOR,
    TileGridMode,
    VIEW_SYNC_LAYERS,
    VIEW_SYNC_MOVEMENT,
    VIEW_SYNC_POSITION,
    VIEW_SYNC_PROJECTION,
    viewIdSchema,
    ViewSyncOptionDescriptor
} from "./mapview.model";

/**
 * Logical map identity, allocated as a decimal integer. Keep its string form
 * distinct from positional numeric indices in per-view state APIs.
 */
export type ViewId = string;

export { viewIdSchema } from "./mapview.model";
export const viewCountSchema = z.coerce.number().int().min(1).max(32);
export const viewIdsSchema = z
    .array(viewIdSchema)
    .min(1)
    .max(32)
    .refine((ids) => new Set(ids).size === ids.length, "View IDs must be unique.");

/** Other owners participate in membership edits while keeping their own state and invariants. */
interface ViewMembershipOwner {
    seed(previousCount: number, nextCount: number, sourceIndex: number): void;
    retain(indices: readonly number[]): void;
    import?(previous: readonly ViewId[], ids: readonly ViewId[]): void;
}

/**
 * Durable view identities, committed cameras and rendering preferences.
 * Renderer quality and scheduling preferences share this owner with per-view settings;
 * renderers and workers can observe them without constructing MapViewService.
 * Membership edits keep all per-view values coherent during hydration, when no
 * renderer exists yet. Live camera previews, renderer teardown and navigation
 * are coordinated by MapViewService.
 */
@Injectable({ providedIn: "root" })
export class MapViewState {
    readonly viewIdsState = this.persistence.registerState<ViewId[]>({
        name: "viewIds",
        defaultValue: ["0"],
        schema: z.array(viewIdSchema),
        fromStorage: (value) => viewIdsSchema.parse(value),
        normalize: (value) => viewIdsSchema.parse(value),
        urlParamName: "vid"
    });

    get viewIds(): readonly ViewId[] {
        return this.viewIdsState.value;
    }

    /** Resolves presentation order to durable identity only at the UI/renderer boundary. */
    viewIdAt(index: number): ViewId {
        const id = this.viewIds[index];
        if (id === undefined) throw new Error(`View ${index} is unavailable.`);
        return id;
    }

    /** Resolve current presentation order; asynchronous callers also verify the renderer generation. */
    indexOfView(id: ViewId): number {
        const index = this.viewIds.indexOf(id);
        if (index < 0) throw new Error(`View ${id} is unavailable.`);
        return index;
    }

    /** Resolves one identity mapping for every legacy positional importer. */
    prepareImportedViews(count: unknown, rawIds: unknown, replaceAbsent: boolean): ViewId[] {
        const effectiveCount = viewCountSchema.parse(count);
        if (rawIds !== undefined) {
            const ids = viewIdsSchema.parse(rawIds);
            if (ids.length !== effectiveCount)
                throw new Error("View ID count does not match the number of views.");
            return ids;
        }
        return this.resizeViewIds(replaceAbsent ? [] : this.viewIds, effectiveCount);
    }

    /** A changed config-owned count keeps existing saved identities and adds only the new views. */
    resizeStoredViews(rawIds: unknown, count: unknown): ViewId[] {
        const ids = viewIdsSchema.parse(rawIds);
        const effectiveCount = viewCountSchema.parse(count);
        return this.resizeViewIds(ids, effectiveCount);
    }

    /**
     * Preserve surviving identities and fill the smallest unused nonnegative
     * integer for each added view. Scan the growing list so a multi-view resize
     * cannot allocate the same hole twice. Presentation order does not matter.
     */
    private resizeViewIds(current: readonly ViewId[], count: number): ViewId[] {
        const ids = current.slice(0, count);
        let candidate = 0;
        while (ids.length < count) {
            while (ids.includes(String(candidate))) candidate++;
            ids.push(String(candidate++));
        }
        return ids;
    }

    /** Installs import membership atomically, retaining live identities and omitted positional values. */
    importViews(ids: readonly ViewId[], inheritPositions = true): void {
        this.persistence.transaction(() => {
            viewIdsSchema.parse(ids);
            if (inheritPositions) {
                const previous = this.viewIds;
                for (const state of this.mapViewStates) state.rekey(previous, ids);
                for (const owner of this.membershipOwners) owner.import?.(previous, ids);
            }
            this.viewIdsState.next([...ids]);
            if (!ids.includes(this.focusedViewIdState.value)) this.focusedViewIdState.next(ids[0]);
        });
    }

    private readonly membershipOwners = new Set<ViewMembershipOwner>();

    /** Registers another owner's view-indexed values without a circular DI dependency. */
    registerMembershipOwner(owner: ViewMembershipOwner): () => void {
        this.membershipOwners.add(owner);
        return () => this.membershipOwners.delete(owner);
    }

    /** Only actual per-view values participate; positional splitter proportions belong to layout. */
    private get mapViewStates(): Array<PerViewState<unknown>> {
        return [
            this.cameraViewDataState,
            this.mode2dState,
            this.backgroundState,
            this.verticesState,
            this.showOccludedVerticesState,
            this.digitizationDirectionState,
            this.viewTileBordersState,
            this.viewScaleState,
            this.viewTileGridModeState,
            this.viewTileGridLevelState,
            this.viewTileGridAutoLevelState,
            this.viewTileGridColorState,
            this.viewTileGridOpacityState
        ] as Array<PerViewState<unknown>>;
    }

    constructor(private readonly persistence: AppStateService) {}

    /** The deployed numeric key is a projection of membership, never another source of truth. */
    readonly numViewsState = this.persistence.registerProjection<number>(
        {
            name: "numberOfViews",
            defaultValue: 1,
            schema: viewCountSchema,
            urlParamName: "n"
        },
        {
            sourceState: this.viewIdsState,
            read: () => this.viewIds.length,
            write: (count) => (this.numViews = count),
            changes: this.persistence.observe(() => this.viewIds.length)
        }
    );

    /** Focus follows a logical view through reorder; its storage/URL codec stays numeric. */
    readonly focusedViewIdState = this.persistence.registerState<ViewId>({
        name: "focus",
        defaultValue: this.viewIds[0],
        schema: z.coerce.number().int().nonnegative(),
        toStorage: (id) => Math.max(0, this.viewIds.indexOf(id)),
        fromStorage: (index) => this.viewIds[Number(index)] ?? this.viewIds[0],
        urlParamName: "f",
        urlIncludeInVisualizationOnly: false
    });
    readonly focusedViewChanges = this.persistence.observe(() => this.focusedView);

    readonly viewSyncState = this.persistence.registerState<string[]>({
        name: "viewSync",
        defaultValue: [],
        schema: z.array(
            z.union([
                z.literal(VIEW_SYNC_PROJECTION),
                z.literal(VIEW_SYNC_POSITION),
                z.literal(VIEW_SYNC_MOVEMENT),
                z.literal(VIEW_SYNC_LAYERS)
            ])
        ),
        urlParamName: "sync",
        urlIncludeInVisualizationOnly: false
    });

    readonly cameraViewDataState = this.persistence.registerPerViewState<CameraViewState>(
        {
            name: "cameraView",
            defaultValue: {
                destination: { lon: 22.837473, lat: 38.490817, alt: 16000000 },
                orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
                position: [0, 0, 0]
            },
            schema: z.object({
                lon: z.coerce.number().optional(),
                lat: z.coerce.number().optional(),
                alt: z.coerce.number().optional(),
                h: z.coerce.number().optional(),
                p: z.coerce.number().optional(),
                r: z.coerce.number().optional(),
                px: z.coerce.number().optional(),
                py: z.coerce.number().optional(),
                pz: z.coerce.number().optional()
            }),
            toStorage: (value: any) => ({
                lon: roundCoordinateStateValue(value.destination.lon),
                lat: roundCoordinateStateValue(value.destination.lat),
                alt: roundCoordinateStateValue(value.destination.alt),
                h: roundCoordinateStateValue(value.orientation.heading),
                p: roundCoordinateStateValue(value.orientation.pitch),
                r: roundCoordinateStateValue(value.orientation.roll),
                px: roundCoordinateStateValue(value.position?.[0] ?? 0),
                py: roundCoordinateStateValue(value.position?.[1] ?? 0),
                pz: roundCoordinateStateValue(value.position?.[2] ?? 0)
            }),
            fromStorage: (payload: any, currentValue: CameraViewState) => ({
                destination: {
                    lon: roundCoordinateStateValue(payload.lon ?? currentValue.destination.lon),
                    lat: roundCoordinateStateValue(payload.lat ?? currentValue.destination.lat),
                    alt: roundCoordinateStateValue(payload.alt ?? currentValue.destination.alt)
                },
                orientation: {
                    heading: roundCoordinateStateValue(payload.h ?? currentValue.orientation.heading),
                    pitch: roundCoordinateStateValue(payload.p ?? currentValue.orientation.pitch),
                    roll: roundCoordinateStateValue(payload.r ?? currentValue.orientation.roll)
                },
                // Older URLs, local-storage entries, and snapshots have no map-centre offset.
                position: [
                    roundCoordinateStateValue(payload.px ?? 0),
                    roundCoordinateStateValue(payload.py ?? 0),
                    roundCoordinateStateValue(payload.pz ?? 0)
                ]
            }),
            urlFormEncode: true
        },
        () => this.viewIds
    );

    readonly mode2dState = this.persistence.registerPerViewState<boolean>(
        {
            name: "mode2d",
            defaultValue: false,
            schema: Boolish,
            urlParamName: "m2d",
            urlIncludeInVisualizationOnly: false
        },
        () => this.viewIds
    );

    readonly mapZoomStepState = this.persistence.registerState<number>({
        name: "mapZoomStep",
        defaultValue: DEFAULT_MAP_ZOOM_STEP,
        schema: z.coerce.number(),
        fromStorage: (value) => clampMapZoomStep(Number(value))
    });

    readonly featureZoomClearanceMetersState = this.persistence.registerState<number>({
        name: "featureZoomClearanceMeters",
        defaultValue: DEFAULT_FEATURE_ZOOM_CLEARANCE_METERS,
        schema: z.coerce.number(),
        fromStorage: (value) => clampFeatureZoomClearanceMeters(Number(value))
    });

    readonly backgroundState = this.persistence.registerPerViewState<BackgroundLayerViewState>(
        {
            name: "background",
            defaultValue: {
                layerId: DEFAULT_BACKGROUND_LAYER_ID,
                opacity: DEFAULT_BACKGROUND_OPACITY,
                color: DEFAULT_MAP_BACKGROUND_COLOR
            },
            schema: z.string(),
            toStorage: ({layerId, opacity, color}) => {
                const imagery = `${encodeURIComponent(layerId ?? "").replace(/~/g, "%7E")}~${clampBackgroundOpacity(opacity)}`;
                return color === DEFAULT_MAP_BACKGROUND_COLOR ? imagery : `${imagery}~${color}`;
            },
            fromStorage: (payload: any, currentValue: BackgroundLayerViewState): BackgroundLayerViewState => {
                const parts = String(payload).split("~");
                const layerId = parts[0] ? decodeURIComponent(parts[0]) : null;
                const opacity =
                    parts[1] === undefined ? currentValue.opacity : clampBackgroundOpacity(Number(parts[1]));
                return { layerId, opacity, color: normalizeMapColor(parts[2], DEFAULT_MAP_BACKGROUND_COLOR) };
            },
            urlParamName: "bg"
        },
        () => this.viewIds
    );

    readonly verticesState = this.persistence.registerPerViewState<boolean>(
        {name: "vertices", defaultValue: false, schema: Boolish, urlParamName: "vx"}, () => this.viewIds
    );

    /** See-through handles help locate coincident geometry. Turn this off to inspect only exposed vertices. */
    readonly showOccludedVerticesState = this.persistence.registerPerViewState<boolean>(
        {name: "showOccludedVertices", defaultValue: true, schema: Boolish, urlParamName: "vo"}, () => this.viewIds
    );

    /** Display preference for this browser. Shared links keep the recipient's own screen scale. */
    readonly mapSymbolScaleState = this.persistence.registerState<number>({
        name: "mapSymbolScale", defaultValue: 1, schema: z.coerce.number().min(0.5).max(2.5)
    });

    readonly digitizationDirectionState = this.persistence.registerPerViewState<boolean>(
        {name: "digitizationDirection", defaultValue: false, schema: Boolish, urlParamName: "dd"}, () => this.viewIds
    );
    readonly viewScaleState = this.persistence.registerPerViewState<boolean>({
        name: 'mapScale', defaultValue: false, schema: Boolish, urlParamName: 'scale'
    }, () => this.viewIds);

    readonly viewTileBordersState = this.persistence.registerPerViewState<boolean>(
        {
            name: "tileBorders",
            defaultValue: true,
            schema: Boolish,
            urlParamName: "tb"
        },
        () => this.viewIds
    );

    readonly viewTileGridModeState = this.persistence.registerPerViewState<TileGridMode>(
        {
            name: "tileGridMode",
            defaultValue: "nds",
            schema: z.enum(["xyz", "nds"]),
            urlParamName: "tgm"
        },
        () => this.viewIds
    );

    readonly viewTileGridLevelState = this.persistence.registerPerViewState<number>(
        {
            name: "tileGridLevel",
            defaultValue: DEFAULT_TILE_GRID_LEVEL,
            schema: z.coerce.number().int().min(0).max(22),
            urlParamName: "tgl"
        },
        () => this.viewIds
    );

    readonly viewTileGridAutoLevelState = this.persistence.registerPerViewState<boolean>(
        {
            name: "tileGridAutoLevel",
            defaultValue: false,
            schema: Boolish,
            urlParamName: "tga"
        },
        () => this.viewIds
    );

    readonly viewTileGridColorState = this.persistence.registerPerViewState<string>(
        {
            name: "tileGridColor",
            defaultValue: DEFAULT_TILE_GRID_COLOR,
            schema: z.string(),
            toStorage: (value: string) => normalizeMapColor(value, DEFAULT_TILE_GRID_COLOR),
            fromStorage: (payload: unknown) => normalizeMapColor(payload, DEFAULT_TILE_GRID_COLOR),
            urlParamName: "tgc"
        },
        () => this.viewIds
    );

    readonly viewTileGridOpacityState = this.persistence.registerPerViewState<number>(
        {
            name: "tileGridOpacity",
            defaultValue: DEFAULT_TILE_GRID_OPACITY,
            schema: z.coerce.number().min(0).max(100),
            toStorage: (value: number) => clampTileGridOpacity(value),
            fromStorage: (payload: unknown) => clampTileGridOpacity(payload),
            urlParamName: "tgo"
        },
        () => this.viewIds
    );

    /** Immutable view-sync option descriptors consumed by the split-view UI. */
    readonly syncOptions: readonly ViewSyncOptionDescriptor[] = [
        {
            name: "Position",
            code: VIEW_SYNC_POSITION,
            icon: "location_on",
            tooltip: "Sync camera position/orientation across views"
        },
        {
            name: "Movement",
            code: VIEW_SYNC_MOVEMENT,
            icon: "drag_pan",
            tooltip: "Sync camera movement delta across views"
        },
        {
            name: "Projection",
            code: VIEW_SYNC_PROJECTION,
            icon: "3d_rotation",
            tooltip: "Sync projection mode across views"
        },
        {
            name: "Layers",
            code: VIEW_SYNC_LAYERS,
            icon: "layers",
            tooltip: "Sync layer activation/style/background settings across views"
        }
    ];

    /** Copies synchronized view properties from the focused view to the others. */
    syncViews(): void {
        this.persistence.transaction(() => {
            if (this.numViews < 2) {
                return;
            }
            if (this.viewSync.includes(VIEW_SYNC_POSITION)) {
                const camState = this.cameraViewDataState.getValue(this.focusedView);
                this.setView(
                    this.focusedView,
                    Cartographic.fromDegrees(
                        camState.destination.lon,
                        camState.destination.lat,
                        camState.destination.alt
                    ),
                    camState.orientation,
                    camState.position
                );
            }
            if (this.viewSync.includes(VIEW_SYNC_PROJECTION)) {
                this.setProjectionMode(this.focusedView, this.mode2dState.getValue(this.focusedView));
            }
        });
    }

    /** Seeds every new view from the explicitly selected source, or the preceding last view. */
    private seedAdditionalViews(
        previousViewCount: number,
        nextViewCount: number,
        sourceIndex = previousViewCount - 1
    ): void {
        for (let target = previousViewCount; target < nextViewCount; target++) {
            for (const state of this.mapViewStates)
                state.next(target, cloneStateValue(state.getValue(sourceIndex)));
        }
        for (const owner of this.membershipOwners) owner.seed(previousViewCount, nextViewCount, sourceIndex);
    }

    /** Compacts surviving views after their renderers have stopped publishing state. */
    retainViews(indices: readonly number[], cameras: ReadonlyMap<number, CameraViewState>): void {
        if (
            !indices.length ||
            new Set(indices).size !== indices.length ||
            indices.some((index) => !Number.isInteger(index) || index < 0 || index >= this.numViews)
        ) {
            throw new Error("Invalid retained view order.");
        }
        this.persistence.transaction(() => {
            const ids = indices.map((index) => this.viewIdAt(index));
            for (const [index, camera] of cameras) this.cameraViewDataState.next(index, camera);
            for (const owner of this.membershipOwners) owner.retain(indices);
            for (const state of this.mapViewStates) state.retain(ids);
            this.importViews(ids, false);
        });
    }

    // -----------------
    // Public API below
    // -----------------

    get numViews(): number {
        return this.viewIds.length;
    }

    set numViews(count: number) {
        count = z.number().int().min(1).max(32).parse(count);
        const previous = this.numViews;
        if (count === previous) return;
        if (count < previous) {
            this.retainViews(
                Array.from({ length: count }, (_, index) => index),
                new Map()
            );
            return;
        }
        this.persistence.transaction(() => {
            this.viewIdsState.next(this.resizeViewIds(this.viewIds, count));
            this.seedAdditionalViews(previous, count);
        });
    }

    /** Adds one logical view and seeds every participating owner in the same commit. */
    addView(sourceId: ViewId): ViewId {
        const sourceIndex = this.indexOfView(sourceId);
        const previous = this.numViews;
        if (previous >= 32) throw new Error("The viewer supports at most 32 views.");
        const ids = this.resizeViewIds(this.viewIds, previous + 1);
        const id = ids[previous];
        this.persistence.transaction(() => {
            this.viewIdsState.next(ids);
            this.seedAdditionalViews(previous, previous + 1, sourceIndex);
        });
        return id;
    }

    get mapZoomStep() {
        return this.mapZoomStepState.getValue();
    }

    set mapZoomStep(val: number) {
        this.mapZoomStepState.next(clampMapZoomStep(Number(val)));
    }

    get featureZoomClearanceMeters() {
        return this.featureZoomClearanceMetersState.getValue();
    }

    set featureZoomClearanceMeters(val: number) {
        this.featureZoomClearanceMetersState.next(clampFeatureZoomClearanceMeters(Number(val)));
    }

    get focusedView(): number {
        return Math.max(0, this.viewIds.indexOf(this.focusedViewIdState.value));
    }

    set focusedView(index: number) {
        this.focusedViewIdState.next(this.viewIdAt(index));
    }

    get viewSync() {
        return this.viewSyncState.getValue();
    }

    set viewSync(val: string[]) {
        const previous = new Set(this.viewSyncState.getValue());
        const uniqueValues = Array.from(new Set(val));
        const hasMovement = uniqueValues.includes(VIEW_SYNC_MOVEMENT);
        const hasPosition = uniqueValues.includes(VIEW_SYNC_POSITION);
        let sanitized = uniqueValues;

        if (hasMovement && hasPosition) {
            if (!previous.has(VIEW_SYNC_MOVEMENT)) {
                sanitized = uniqueValues.filter((value) => value !== VIEW_SYNC_POSITION);
            } else if (!previous.has(VIEW_SYNC_POSITION)) {
                sanitized = uniqueValues.filter((value) => value !== VIEW_SYNC_MOVEMENT);
            } else {
                sanitized = uniqueValues.filter((value) => value !== VIEW_SYNC_POSITION);
            }
        }

        this.viewSyncState.next(sanitized);
    }

    /** Returns the persisted background-layer state for the given view. */
    getBackgroundState(viewIndex: number): BackgroundLayerViewState {
        const value = this.backgroundState.getValue(viewIndex);
        return {
            layerId: value.layerId,
            opacity: clampBackgroundOpacity(value.opacity),
            color: value.color
        };
    }

    /** Returns the effective background-layer state after missing ids are mapped to the configured default. */
    resolveBackgroundState(
        viewIndex: number,
        availableLayers: readonly BackgroundLayerConfig[],
        defaultBackgroundLayerId: string | null
    ): BackgroundLayerViewState {
        const rawState = this.getBackgroundState(viewIndex);
        if (rawState.layerId === null) {
            return rawState;
        }

        const availableLayerIds = new Set(availableLayers.map((layer) => layer.id));
        if (availableLayerIds.has(rawState.layerId)) {
            return rawState;
        }

        const defaultLayer = defaultBackgroundLayerId
            ? availableLayers.find((layer) => layer.id === defaultBackgroundLayerId)
            : undefined;
        if (defaultLayer) {
            return {
                layerId: defaultLayer.id,
                opacity: defaultLayer.defaultOpacity,
                color: rawState.color
            };
        }

        return {
            layerId: null,
            opacity: rawState.opacity,
            color: rawState.color
        };
    }

    /** Writes the selected background-layer id and opacity for one view. */
    setBackgroundState(viewIndex: number, layerId: string | null, opacity: number,
                       color = this.backgroundState.getValue(viewIndex).color): void {
        this.backgroundState.next(viewIndex, {
            layerId,
            opacity: clampBackgroundOpacity(opacity),
            color: normalizeMapColor(color, DEFAULT_MAP_BACKGROUND_COLOR)
        });
    }

    /** Returns the configured background opacity for the given view. */
    getBackgroundOpacity(viewIndex: number): number {
        return this.getBackgroundState(viewIndex).opacity;
    }

    /** Returns the persisted orientation for the given view. */
    getCameraOrientation(viewIndex: number) {
        return this.cameraViewDataState.getValue(viewIndex).orientation;
    }

    /** Returns the persisted camera destination for the given view. */
    getCameraPosition(viewIndex: number) {
        const destination = this.cameraViewDataState.getValue(viewIndex).destination;
        return Cartographic.fromDegrees(destination.lon, destination.lat, destination.alt);
    }

    /** Internal helper that writes a complete camera pose without extra synchronization policy. */
    private _setView(
        viewIndex: number,
        destination: Cartographic,
        orientation?: { heading: number; pitch: number; roll: number },
        position: readonly [number, number, number] = [0, 0, 0]
    ) {
        // Fall back to the current orientation if none was passed.
        orientation = orientation ?? this.cameraViewDataState.getValue(viewIndex).orientation;
        const view: CameraViewState = {
            destination: {
                lon: roundCoordinateStateValue(GeoMath.toDegrees(destination.longitude)),
                lat: roundCoordinateStateValue(GeoMath.toDegrees(destination.latitude)),
                alt: roundCoordinateStateValue(destination.height)
            },
            orientation: {
                heading: roundCoordinateStateValue(orientation.heading),
                pitch: roundCoordinateStateValue(orientation.pitch),
                roll: roundCoordinateStateValue(orientation.roll)
            },
            position: position.map(roundCoordinateStateValue) as [number, number, number]
        };
        this.cameraViewDataState.next(viewIndex, view);
    }

    /** Persists a camera pose and applies the configured cross-view synchronization policy. */
    setView(
        viewIndex: number,
        destination: Cartographic,
        orientation?: { heading: number; pitch: number; roll: number },
        position: readonly [number, number, number] = [0, 0, 0]
    ) {
        this.persistence.transaction(() => {
            const syncPosition = this.viewSync.includes(VIEW_SYNC_POSITION);
            const syncMovement = this.viewSync.includes(VIEW_SYNC_MOVEMENT);

            if (syncPosition || syncMovement) {
                // Unfocused view is trying to update itself when the views are synchronized
                if (viewIndex !== this.focusedView) {
                    return;
                }

                if (syncPosition) {
                    for (let i = 0; i < this.numViews; i++) {
                        this._setView(i, destination, orientation, position);
                    }
                    return;
                }

                if (syncMovement) {
                    const previous = this.cameraViewDataState.getValue(viewIndex).destination;
                    const destLon = GeoMath.toDegrees(destination.longitude);
                    const destLat = GeoMath.toDegrees(destination.latitude);
                    const deltaLon = destLon - previous.lon;
                    const deltaLat = destLat - previous.lat;

                    this._setView(viewIndex, destination, orientation, position);

                    for (let i = 0; i < this.numViews; i++) {
                        if (i === viewIndex) {
                            continue;
                        }
                        const target = this.cameraViewDataState.getValue(i);
                        const newDestination = Cartographic.fromDegrees(
                            target.destination.lon + deltaLon,
                            target.destination.lat + deltaLat,
                            target.destination.alt
                        );
                        this._setView(i, newDestination, undefined, target.position);
                    }
                    return;
                }
            }

            this._setView(viewIndex, destination, orientation, position);
        });
    }

    /** Switches one view between 2D and 3D projection mode. */
    setProjectionMode(viewIndex: number, is2DMode: boolean) {
        this.persistence.transaction(() => {
            if (this.viewSync.includes(VIEW_SYNC_PROJECTION)) {
                // Unfocused view is trying to update itself when the views are synchronized
                if (viewIndex !== this.focusedView) {
                    return;
                }

                for (let i = 0; i < this.numViews; i++) {
                    this.mode2dState.next(i, is2DMode);
                }
                return;
            }
            this.mode2dState.next(viewIndex, is2DMode);
        });
    }

    /** Migrates legacy `osm` URL/storage payloads into the generic background-layer state once on startup. */
    migrateLegacyOsmState(params: Params): void {
        const hasBackgroundStorage = localStorage.getItem(this.backgroundState.appState.name) !== null;
        const hasBackgroundUrl =
            params[this.backgroundState.appState.urlParamName ?? this.backgroundState.appState.name] !==
            undefined;
        if (hasBackgroundStorage || hasBackgroundUrl) {
            return;
        }

        const legacyStorage = localStorage.getItem("osm");
        const legacyUrl = params["osm"];
        const legacyPayload = legacyUrl ?? legacyStorage;
        if (legacyPayload === undefined || legacyPayload === null) {
            return;
        }

        const serializedStates =
            typeof legacyPayload === "string" && legacyPayload.trim().startsWith("[")
                ? this.parseLegacyOsmStorage(legacyPayload)
                : this.parseLegacyOsmUrl(String(legacyPayload));
        if (!serializedStates.length) {
            return;
        }

        this.persistence.transaction(() => {
            // Old links/storage can retain a second positional entry while only one
            // view is active. Migration must not create or address retired views.
            serializedStates.slice(0, this.numViews).forEach((state, viewIndex) => {
                this.setBackgroundState(viewIndex, state.layerId, state.opacity);
            });
        });
    }

    /** Parses the JSON-encoded local-storage payload used by the removed `osm` state slot. */
    private parseLegacyOsmStorage(rawPayload: string): BackgroundLayerViewState[] {
        try {
            const parsed = JSON.parse(rawPayload);
            if (!Array.isArray(parsed)) {
                return [];
            }
            return parsed.map((token) => this.parseLegacyOsmToken(String(token)));
        } catch {
            return [];
        }
    }

    /** Parses the compact CSV URL form used by the removed `osm` query parameter. */
    private parseLegacyOsmUrl(rawPayload: string): BackgroundLayerViewState[] {
        if (!rawPayload.length) {
            return [];
        }
        return rawPayload.split(",").map((token) => this.parseLegacyOsmToken(token));
    }

    /** Converts one legacy `enabled~opacity` token into the new background-layer state shape. */
    private parseLegacyOsmToken(rawToken: string): BackgroundLayerViewState {
        const parts = rawToken.split("~");
        const enabled = parts[0] === "1" || parts[0].toLowerCase() === "true";
        const opacity = parts[1] === undefined ? 6 : clampBackgroundOpacity(Number(parts[1]));
        return {
            layerId: enabled ? "osm" : null,
            color: DEFAULT_MAP_BACKGROUND_COLOR,
            opacity
        };
    }

    /** Applies the selection emitted by the view-sync toggle UI and mirrors it into state. */
    updateSelectedSyncOptions(selectedCodes: string[]) {
        this.persistence.transaction(() => {
            const previousSelection = new Set(this.viewSync);
            let nextSelection = Array.from(new Set(selectedCodes));
            const hasMovement = nextSelection.includes(VIEW_SYNC_MOVEMENT);
            const hasPosition = nextSelection.includes(VIEW_SYNC_POSITION);

            if (hasMovement && hasPosition) {
                let valueToRemove = VIEW_SYNC_POSITION;
                if (!previousSelection.has(VIEW_SYNC_POSITION) && previousSelection.has(VIEW_SYNC_MOVEMENT)) {
                    valueToRemove = VIEW_SYNC_MOVEMENT;
                } else if (
                    !previousSelection.has(VIEW_SYNC_MOVEMENT) &&
                    previousSelection.has(VIEW_SYNC_POSITION)
                ) {
                    valueToRemove = VIEW_SYNC_POSITION;
                } else if (!previousSelection.has(VIEW_SYNC_MOVEMENT)) {
                    valueToRemove = VIEW_SYNC_POSITION;
                } else if (!previousSelection.has(VIEW_SYNC_POSITION)) {
                    valueToRemove = VIEW_SYNC_MOVEMENT;
                }
                nextSelection = nextSelection.filter((code) => code !== valueToRemove);
            }

            this.viewSync = nextSelection;
            this.syncViews();
        });
    }

    /** Removes retired dictionary entries without changing live membership or presentation order. */
    pruneRetiredViews(): void {
        this.persistence.transaction(() => {
            for (const state of this.mapViewStates) state.retain(this.viewIds);
        });
    }

    /**
     * These rendering choices are shared by all views. They retain their deployed
     * keys, while renderer and worker observers only need this state container.
     * Compound point-cloud sampling edits are validated by MapViewService.
     */
    readonly deckAntialiasingEnabledState = this.persistence.registerState<boolean>({
        name: "deckAntialiasingEnabled",
        defaultValue: true,
        schema: Boolish
    });

    readonly semanticCompositingEnabledState = this.persistence.registerState<boolean>({
        name: "semanticCompositingEnabled",
        defaultValue: true,
        schema: Boolish
    });

    readonly contactShadingEnabledState = this.persistence.registerState<boolean>({
        name: "contactShadingEnabled",
        defaultValue: true,
        schema: Boolish
    });

    readonly lod3TileThresholdState = this.persistence.registerState<number>({
        name: "lod3TileThreshold",
        defaultValue: DEFAULT_LOD3_TILE_THRESHOLD,
        schema: z.coerce.number().int(),
        toStorage: (value) => clampLod3TileThreshold(value, DEFAULT_LOD3_TILE_THRESHOLD),
        fromStorage: (value) => clampLod3TileThreshold(value, DEFAULT_LOD3_TILE_THRESHOLD)
    });

    readonly tileSubsetRenderWorkerCountState = this.persistence.registerState<number>({
        name: "tileSubsetRenderWorkerCount",
        defaultValue: 0,
        schema: z.coerce.number().int(),
        toStorage: (value) => clampTileSubsetRenderWorkerCount(value),
        fromStorage: (value) => clampTileSubsetRenderWorkerCount(value)
    });

    readonly pointCloudDownsamplingEnabledState = this.persistence.registerState<boolean>({
        name: "pointCloudDownsamplingEnabled",
        defaultValue: DEFAULT_POINT_CLOUD_POLICY.enabled,
        schema: Boolish
    });

    readonly pointCloudDetailPixelsState = this.persistence.registerState<number>({
        name: "pointCloudDetailPixels",
        defaultValue: DEFAULT_POINT_CLOUD_POLICY.detailPixels,
        schema: pointCloudDetailSchema
    });

    readonly pointCloudMaxPointsState = this.persistence.registerState<number>({
        name: "pointCloudMaxPoints",
        defaultValue: DEFAULT_POINT_CLOUD_POLICY.maxPoints,
        schema: pointCloudMaxPointsSchema
    });

    /** Read the same sampling preferences for the UI and rendering. */
    get pointCloudPolicy(): PointCloudPolicy {
        return {
            enabled: this.pointCloudDownsamplingEnabledState.getValue(),
            maxPoints: this.pointCloudMaxPointsState.getValue(),
            detailPixels: this.pointCloudDetailPixelsState.getValue()
        };
    }

    /** Publish sampling preferences from one completed edit. */
    readonly pointCloudPolicyChanges = this.persistence.observe(
        () => this.pointCloudPolicy,
        (left, right) =>
            left.enabled === right.enabled &&
            left.maxPoints === right.maxPoints &&
            left.detailPixels === right.detailPixels
    );

    readonly tilesLoadLimitState = this.persistence.registerState<number>({
        name: "tilesLoadLimit",
        defaultValue: DEFAULT_VISIBLE_TILE_LIMIT,
        schema: z.coerce.number().nonnegative(),
        urlParamName: "tll"
    });

    get deckAntialiasingEnabled() {
        return this.deckAntialiasingEnabledState.getValue();
    }

    set deckAntialiasingEnabled(val: boolean) {
        this.deckAntialiasingEnabledState.next(!!val);
    }

    get semanticCompositingEnabled() {
        return this.semanticCompositingEnabledState.getValue();
    }

    set semanticCompositingEnabled(val: boolean) {
        this.semanticCompositingEnabledState.next(!!val);
    }

    get contactShadingEnabled() {
        return this.contactShadingEnabledState.getValue();
    }

    set contactShadingEnabled(val: boolean) {
        this.contactShadingEnabledState.next(!!val);
    }

    get lod3TileThreshold() {
        return this.lod3TileThresholdState.getValue();
    }

    set lod3TileThreshold(val: number) {
        this.lod3TileThresholdState.next(clampLod3TileThreshold(val, DEFAULT_LOD3_TILE_THRESHOLD));
    }

    get tileSubsetRenderWorkerCount() {
        return this.tileSubsetRenderWorkerCountState.getValue();
    }

    set tileSubsetRenderWorkerCount(val: number) {
        this.tileSubsetRenderWorkerCountState.next(clampTileSubsetRenderWorkerCount(val));
    }

    get tilesLoadLimit() {
        return this.tilesLoadLimitState.getValue();
    }

    set tilesLoadLimit(val: number) {
        this.tilesLoadLimitState.next(val);
    }

    get renderingPreferences() {
        return {
            antialiasing: this.deckAntialiasingEnabled,
            semanticCompositing: this.semanticCompositingEnabled,
            contactShading: this.contactShadingEnabled,
            symbolScale: this.mapSymbolScaleState.value,
            tileLimit: this.tilesLoadLimit,
            renderWorkers: this.tileSubsetRenderWorkerCount
        };
    }
}
