import type {DeckGltfPlacement} from "./gltf-asset-frame.model";
import type {PointCloudRenderPolicy} from "../point-cloud-policy.model";
import type {MapSchemaArtifact} from "../../mapdata/source-catalog.model";

/** Installs one required map and its schema before any dependent render task is admitted. */
export interface TileSubsetLayerRenderCatalogInstall {
    type: "TileSubsetLayerRenderCatalogInstall";
    requestId: string;
    mapId: string;
    catalogRevision: number;
    dataSourceInfoBlob: Uint8Array;
    schemas: MapSchemaArtifact[];
}

/** Acknowledges native validation, not merely receipt of the catalog message. */
export interface TileSubsetLayerRenderCatalogInstalled {
    type: "TileSubsetLayerRenderCatalogInstalled";
    requestId: string;

    /** Authoritative retained parser keys after bounded cache eviction. */
    catalogKeys: string[];
    error?: string;
}

/** Scene-owned identity assigned to one subset before worker rendering starts. */
export interface TileSubsetGpuContribution {
    keyLow: number;
    keyHigh: number;
    revision: number;
    slot: number;
    activationToken: number;
}

/** Immutable atlas metadata installed in a worker when the catalog advances. */
export interface TileSubsetGpuIconCatalogEntry {
    uri: string;
    atlasPage: number;
    uv: [number, number, number, number];
    pixelSize: [number, number];
}

/** Immutable worker input for one bounded subset packet render pass. */
export interface TileSubsetLayerRenderTask {
    type: "TileSubsetLayerRenderTask";
    taskId: string;
    visualizationId: string;
    renderSignature: string;
    viewIndex: number;
    renderKey: string;
    mapTileKey: string;

    /** Omitted for object partitions so WASM uses the model's geometry anchor. */
    coordinateOrigin?: [number, number, number];
    sceneGeneration: number;
    packetSequence: number;
    iconCatalogVersion: number;

    /** Present only when this worker has not seen the catalog version yet. */
    iconCatalogEntries?: TileSubsetGpuIconCatalogEntry[];
    originSlot: number;
    originKeyLow: number;
    originKeyHigh: number;
    contribution: TileSubsetGpuContribution;
    mapId: string;
    catalogRevision: number;

    /** Present only when this worker has not seen the catalog revision yet. */
    dataSourceInfoBlob?: Uint8Array;
    stringPoolId: string;

    /** Present only when this worker needs a newer dictionary snapshot. */
    fieldDictBlob?: Uint8Array;
    subsetBlob: Uint8Array;

    /** Exact number of geometry vertices stored in the input subset. */
    inputGeometryVertexCount: number;
    styleKey: string;

    /** Present only when this worker has not compiled the style yet. */
    styleSource?: string;
    highlightModeValue: number;
    lod: number;

    /** World-space RDP tolerance selected from the current view's pixel scale. */
    lineSimplificationToleranceMeters: number;
    digitizationDirection?: boolean;
    pointCloud?: PointCloudRenderPolicy;

    /** Reuse the worker's single immutable point-cloud input, verified by cacheKey. */
    reusePointCloudInput?: boolean;
}

/** Handshake sent as soon as the worker module is loaded. */
export interface TileSubsetLayerRenderWorkerReady {
    type: "TileSubsetLayerRenderWorkerReady";

    /** Final bundled URL used by the browser, suitable for main-thread caching. */
    scriptUrl: string;
}

/** One-time worker initialization request. */
export interface TileSubsetLayerRenderWorkerInit {
    type: "TileSubsetLayerRenderWorkerInit";
}

/** Worker-side timing breakdown retained for diagnostics and tile statistics. */
export interface TileSubsetLayerRenderTimings {
    deserializeMs: number;
    runMs: number;
    packetMs: number;
    bridgeMs: number;
    renderMs: number;
    totalMs: number;
}

/** GLTF node material retained until GLTF rendering moves into persistent stores. */
export interface TileSubsetGltfBuffers {
    nodeIndices: Uint32Array;
    colors: Uint8Array;
    depthTests: Uint8Array;
    featureAddresses: Uint32Array;
}

/** Low-cost GLTF AABB triangles used only by the existing GLTF pick bridge. */
export interface TileSubsetGltfPickProxyBuffers {
    positions: Float32Array;
    startIndices: Uint32Array;
    nodeIndices: Uint32Array;
    featureAddresses: Uint32Array;
}

/** Semantic result of decoding a native subset row, including a shape point’s original position. */
export interface TileSubsetPickResult {
    scope?: string;
    featureId?: string;
    vertexPosition?: [number, number, number];
    /** Flat name, value, unit triples from the picked point, in source order. */
    pointValues?: readonly unknown[];
    geometryOrdinal?: number;
    pointIndex?: number;
    sampleLocator?: ShapePointSampleLocator;
    sourceId?: string;
    featureReference?: NamedFeatureReference;
    attributeIndex?: number;
    hasValidity?: boolean;
    validityIndex?: number;
    relationId?: string;
    relationSourceFeatureId?: string;
    relationSourceReference?: NamedFeatureReference;
    relationIndex?: number;
    memberFeatureIds?: string[];
    memberFeatureReferences?: NamedFeatureReference[];
}

/** One identity per emitted source row. A point cloud keeps its entry identity,
 * while an ordinary shape-point row in a mixed tile also carries its original XYZ. */
export interface PointCloudPickResult extends TileSubsetPickResult {
    channelOrdinal: number;
    entryOrdinal: number;
    endpointRole: number;
}

/** One contiguous native stream range; cardinality is per style/entry, never per sample. */
export interface PointCloudSampleRange {
    materialKey: string;
    firstRecord: number;
    recordCount: number;
    sourceCount: number;
    channelOrdinal: number;
    entryOrdinal: number;
    endpointRole: number;
    geometryName: string | null;
}
export interface PointCloudSampleLookup extends PointCloudSampleRange {
    ordinal: number;
}
export interface PointCloudSampleRequest {
    type: "PointCloudSampleRequest";
    requestId: string;
    cacheKey: string;
    lookup: PointCloudSampleLookup;
    input?: Pick<
        TileSubsetLayerRenderTask,
        "mapId" | "catalogRevision" | "stringPoolId" | "fieldDictBlob" | "subsetBlob"
    >;
}
export interface PointCloudSampleResult {
    type: "PointCloudSampleResult";
    requestId: string;
    cacheKey?: string;
    position?: [number, number, number];
    error?: string;
}

/** Small browser-owned payload that cannot yet be expressed as GPU records. */
export interface TileSubsetRenderBridge {
    gltfNodes: TileSubsetGltfBuffers;
    gltfPickProxies: TileSubsetGltfPickProxyBuffers;
    coordinateOrigin: Float64Array;
    pickResults: TileSubsetPickResult[];
    pointCloudPicks?: PointCloudPickResult[];
    pointCloudRanges?:string;
    glbAttachmentName?: string;
    gltfPlacement?: DeckGltfPlacement | null;
}

/**
 * Direct worker result: individually bounded packet fragments plus the GLTF bridge.
 * The render service drains `packets` during admission before resolving its caller.
 */
export interface TileSubsetLayerRenderBuffers {
    packets: Uint8Array[];
    bridge: TileSubsetRenderBridge;
    vertexCount: number;
    pointCloudDeliveredCount?: number;
    pointCloudRenderedCount?: number;
    wasmMemoryBytes?: number;
    timings: TileSubsetLayerRenderTimings;
}

/** Tagged worker result used to match a response to the bounded service queue. */
export interface TileSubsetLayerRenderResult extends Partial<TileSubsetLayerRenderBuffers> {
    type: "TileSubsetLayerRenderResult";
    taskId: string;
    visualizationId: string;
    renderSignature: string;
    error?: string;
}

export type TileSubsetLayerRenderWorkerInbound =
    PointCloudSampleRequest |
    TileSubsetLayerRenderCatalogInstall |
    TileSubsetLayerRenderTask |
    TileSubsetLayerRenderWorkerInit;

export type TileSubsetLayerRenderWorkerOutbound =
    PointCloudSampleResult |
    TileSubsetLayerRenderCatalogInstalled |
    TileSubsetLayerRenderResult |
    TileSubsetLayerRenderWorkerReady;
import type { NamedFeatureReference, ShapePointSampleLocator } from "../../inspection/feature-identity.model";
