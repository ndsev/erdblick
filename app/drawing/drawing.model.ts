export const UNTITLED_DRAWING = 'Untitled';

export const DRAWING_UNITS = {
    meters: {label: 'Meters', symbol: 'm', meters: 1},
    kilometers: {label: 'Kilometers', symbol: 'km', meters: 1000},
    miles: {label: 'Miles', symbol: 'mi', meters: 1609.344}
} as const;
export type DrawingUnit = keyof typeof DRAWING_UNITS;

/** Creation and edit modes shared by the toolbar and pending-input history. */
export type DrawingTool =
    | 'select'
    | 'polyline'
    | 'distance'
    | 'area'
    | 'angle'
    | 'pen'
    | 'point'
    | 'polygon'
    | 'ellipse'
    | 'annotation';

export const DRAWING_TOOLS: {id: DrawingTool; label: string; icon: string}[] = [
    {id: 'select', label: 'Select / inspect', icon: 'near_me'},
    {id: 'polyline', label: 'Polyline', icon: 'polyline'},
    {id: 'pen', label: 'Free drawing', icon: 'draw'},
    {id: 'point', label: 'Point', icon: 'add_location_alt'},
    {id: 'polygon', label: 'Polygon', icon: 'pentagon'},
    {id: 'ellipse', label: 'Ellipse', icon: 'circle'},
    {id: 'annotation', label: 'Text annotation', icon: 'title'}
];

/** The measurement presets use the same placement controls as their drawing tools. */
export function placementTool(mode: DrawingTool) {
    const id = mode === 'angle' || mode === 'distance' ? 'polyline' : mode === 'area' ? 'polygon' : mode;
    return DRAWING_TOOLS.find(tool => tool.id === id)!;
}

import type {MapInfoItem} from '../mapdata/source-catalog.model';

/** Import formats only. Every accepted document and datasource is GeoJSON. */
export type DrawingFileKind = 'coordinates' | 'geojson';
export const EMPTY_DRAWING = '{"type":"FeatureCollection","features":[]}\n';

/** Native document metadata; geographic positions always use longitude/latitude order. */
export interface DrawingSummary {
    revision: number;
    rowCount: number;
    bounds: [number, number, number, number] | null;
    projectionLimited: boolean;
    joined: boolean;
    missingColorCount: number;
    metadata: MapInfoItem;
}

/** A bounded page of native source rows, independent of mapget's property representation. */
export interface DrawingRow {
    id: string;
    featureId: string;
    ordinal: number;
    description: string;
    role: string;
    geometryType: string;
    longitude?: number;
    latitude?: number;
    heightCm?: number;
    position: [number, number, number?] | null;
    externalId?: string;
    visible?: boolean;
    measurements?: DrawingMeasurements;
    kind?: DrawingAuthoring['kind'];
    vertexCount?: number;
    heightState?: 'absent' | 'present' | 'mixed';
}

/** Authoritative mutations can be prepared in the worker before their publication is authorized. */
export type DrawingMutation =
    | {type: 'replace'; mapId: string; text: string; checkpoint?: string}
    | {type: 'description'; mapId: string; id: string; description: string}
    | {type: 'append'; mapId: string; longitude: number; latitude: number; description: string}
    | {type: 'join'; mapId: string; ids: string[]}
    | {type: 'objects'; mapId: string; request: {revision: number; operations: DrawingObjectEdit[]}};

/** Worker operations carry explicit document identity; removal is never a network fallback. */
export type DrawingOperation =
    | DrawingMutation
    | {type: 'ordinary'; text: string}
    | {type: 'normalize'; text: string}
    | {type: 'format'; text: string}
    | {type: 'convert-coordinates'; text: string}
    | {type: 'create'; mapId: string; text: string; checkpoint?: string; transient?: boolean}
    | {type: 'preview'; mapId: string; text: string; filters?: Record<string, unknown>[]}
    | {type: 'tool'; mapId: string; text: string; preview: boolean}
    | {type: 'prepare'; mapId: string; operation: DrawingMutation}
    | {type: 'commit'; mapId: string; filters?: Record<string, unknown>[]}
    | {type: 'cancel'; mapId: string}
    | {type: 'object'; mapId: string; id: string; measurementBasis?: DrawingMeasurementBasis | 'both'}
    | {
          type: 'branch';
          mapId: string;
          request: {
              id: string;
              identity?: string;
              path?: string;
              offset?: number;
              count?: number;
              revision?: number;
              editing?: boolean;
              controls?: boolean;
              measurements?: boolean;
              measurementSettings?: DrawingMeasurementSettings;
              targetPath?: string;
              measurementBasis?: DrawingMeasurementBasis | 'both';
          };
      }
    | {type: 'rows'; mapId: string; offset: number; count: number}
    | {type: 'export'; mapId: string; revision: number; completeGeometry: boolean}
    | {type: 'filter'; mapId: string; request: Record<string, unknown>}
    | {type: 'snapshot'; mapId: string; ids: string[]}
    | {type: 'remove'; mapId: string};

/** Transfer-owned outputs never contain native pointers or views into WASM memory. */
export interface DrawingReply {
    summary?: DrawingSummary;
    text?: string;
    formatLimited?: boolean;
    rows?: DrawingRow[];
    bytes?: Uint8Array;
    schema?: Uint8Array;
    dictionary?: Uint8Array;
    revision?: number;
    checkpoint?: string;
    object?: DrawingObject;
    branch?: DrawingBranch;
    controls?: DrawingControlPage;

    metrics?: DrawingMetrics & {tailMeters: number};
    stats?: {evaluatedSegments: number; reusedSegments: number; presentationLimited: boolean};
    filters?: Array<{bytes?: Uint8Array; error?: string}>;
}

export interface DrawingWorkerRequest {
    id: number;
    operation: DrawingOperation;
}
export interface DrawingWorkerResponse {
    id: number;
    result?: DrawingReply;
    error?: string;
}

/** Authoring controls augment standard sampled GeoJSON; decorations never enter source. */
export type DrawingPosition = [number, number, number?];
export type DrawingMeasurementBasis = 'ground' | 'physical';
/** Segment diamonds are actions; ordinary handles are draggable authored coordinates. */
export interface DrawingHandle {
    path: string;
    position: DrawingPosition;
    kind?: DrawingTargetKind | 'height';
    mapId?: string;
    objectId?: string;
    coordinatePath?: string;
    altitudePeers?: string[];
    endpoints?: [DrawingPosition, DrawingPosition];
    selected?: boolean;
    focused?: boolean;
}

/** Semantic selection addresses are ephemeral and checked after structural document edits. */
export type DrawingTargetKind = 'object' | 'vertex' | 'curve' | 'segment' | 'annotation';
export interface DrawingTarget {
    mapId: string;
    objectId: string;
    kind: DrawingTargetKind;
    path: string;
    position?: DrawingPosition;
}

/** Native exact coordinate text and numeric projection coordinates refer to one mutation path. */
export interface DrawingCoordinateField {
    path: string;
    label: string;
    position: DrawingPosition;
    values: string[];
    /** Native constant-height controls that must share an altitude edit atomically. */
    altitudePeers?: string[];
}

export interface DrawingMeasurementTag {
    key: string;
    value: string;
}

/** One reusable coordinate, curve-pair or annotation form row, including its map targets. */
export interface DrawingControlRow {
    kind: 'vertex' | 'segment' | 'annotation';
    path: string;
    label: string;
    position: DrawingPosition;
    fields: DrawingCoordinateField[];
    targets: DrawingHandle[];
    aliases?: string[];
    text?: string;
    curve?: {index: number; enabled: boolean};
    measurementTags?: DrawingMeasurementTag[];
    vertexEdit?: {path: string; index: number};
}

/** The native owner bounds the entire page to 64 KiB and at most 100 semantic rows. */
export interface DrawingControlPage {
    id: string;
    revision: number;
    name?: string;
    kind: DrawingAuthoring['kind'];
    curves: boolean;
    entries: DrawingControlRow[];
    nextOffset: number | null;
    geometryType?: string;
    measurementTags?: DrawingMeasurementTag[];
    measurementWarnings?: string[];
}
export interface DrawingMeasurements {
    enabled?: boolean;
    distances?: boolean;
    angles?: boolean;
    area?: boolean;
    perimeter?: boolean;
    ground?: boolean;
    physical?: boolean;
    heightDelta?: boolean;
    total?: boolean;
    ticks?: boolean;
    showSurfaceTriangles?: boolean;
    intervalMeters?: number;
    marker?: 'point' | 'tick';
}
export type DrawingMeasurementSettings = Omit<Required<DrawingMeasurements>, 'enabled'> & {
    unit: DrawingUnit;
};
export interface DrawingAuthoring {
    version: 2;
    kind: 'point' | 'polyline' | 'polygon' | 'ellipse' | 'annotation' | 'ordinary';
    points?: DrawingPosition[];
    curves?: Record<string, [DrawingPosition, DrawingPosition]>;
    text?: string;
    fontSize?: number;
    measurements?: {enabled: boolean};
    surfaceModel?: 'triangulated';
}

/**
 * Send controls and scalar display policy to the preview worker, where sampled geometry is
 * produced.
 */
export interface DrawingPreviewRequest {
    measurementSettings?: DrawingMeasurementSettings;
    authoring: DrawingAuthoring;
    measurementBasis: DrawingMeasurementBasis;
    cursor?: DrawingPosition;
    feature?: DrawingFeature;
    edit?: {path: string; position: DrawingPosition};
    visible: boolean;
    color: string;
    toleranceMeters: number;
    strokeToleranceMeters?: number;
}
export interface DrawingFeature {
    type: 'Feature';
    geometry: unknown;
    properties: Record<string, unknown> | null;
    'erdblick:drawing'?: DrawingAuthoring;
    'erdblick:object'?: string;
    [key: string]: unknown;
}
export interface DrawingObject {
    id: string;
    revision: number;
    feature: DrawingFeature;
    handles?: DrawingHandle[];
    presentation?: {
        bounds: [number, number, number, number] | null;
        heightBounds?: [number, number] | null;
        projectionLimited: boolean;
    };
    metrics: DrawingMetrics | null;
    measurementBasis?: DrawingMeasurementBasis | 'both';
    metricsByBasis?: Record<DrawingMeasurementBasis, DrawingMetrics>;
}

/** Unavailable is distinct from a genuine zero in every UI and integration surface. */
export interface DrawingMetrics {
    measurementBasis?: DrawingMeasurementBasis;
    lengthMeters?: number | null;
    areaSquareMeters?: number | null;
    perimeterMeters?: number | null;
    anglesDegrees?: (number | null)[];
    angleCount?: number;
    markerLimit?: boolean;
    warning?: string;
    availability?: Record<string, {available: boolean; reason?: string}>;
}

/** A branch descriptor carries exact JSON leaf text; expanding a branch never transfers its descendants. */
export interface DrawingValueNode {
    key: string;
    path: string;
    type: string;
    size?: number;
    text?: string;
    limited?: boolean;
}

/** Bounded native property read with a small object summary only at the root. */
export interface DrawingBranch extends DrawingValueNode {
    id: string;
    revision: number;
    entries: DrawingValueNode[];
    nextOffset: number | null;
    object?: DrawingObject;
    row?: DrawingRow;
    controlCount?: number;
    curveSegments?: string[];
    curveCount?: number;
}

/** Capture one document's accepted and raw revisions before awaited work. */
export interface DrawingDocumentTarget {
    mapId: string;
    revision: number;
    draftRevision: number;
}
export type DrawingObjectEdit =
    | {type: 'insert'; feature: DrawingFeature; strokeToleranceMeters?: number}
    | {type: 'delete' | 'convert'; id: string}
    | {type: 'visibility'; id: string; visible: boolean}
    | {type: 'author'; id: string; value: Partial<DrawingAuthoring>; strokeToleranceMeters?: number}
    | {type: 'set'; id: string; path: string; value: unknown; preserveGeometry?: boolean}
    | {type: 'setExact'; id: string; path: string; text: string}
    | {type: 'height'; id: string; meters: number}
    | {type: 'curve'; id: string; index: number; enabled: boolean}
    | {type: 'remove'; id: string; path: string}
    | {type: 'insertVertex'; id: string; path: string; index: number; value?: DrawingPosition}
    | {type: 'deleteVertex'; id: string; path: string; index: number};

/** Unknown extension versions remain ordinary GeoJSON, including in the source editor. */
export function recognizedDrawingAuthoring(value: unknown): DrawingAuthoring | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const author = value as DrawingAuthoring;
    return author.version === 2 &&
        ['point', 'annotation', 'polyline', 'polygon', 'ellipse', 'ordinary'].includes(author.kind)
        ? author
        : undefined;
}
