import type {TileSubsetRenderBridge} from "./tile-subset-layer-render.worker.protocol";
import {readGltfPlacement} from "./gltf-asset-frame.model";
import {DEFAULT_POINT_CLOUD_MAX_POINTS} from "../point-cloud-policy.model";
import {
    coreLib,
    initializeLibrary,
    uint8ArrayToWasmOrThrow,
    type ErdblickCore_
} from "../../integrations/wasm.adapter";
import type {
    FeatureLayerStyle,
    TileLayerParser,
    TileSubsetLayerRenderer
} from "../../../build/libs/core/erdblick-core";
import type {
    TileSubsetLayerRenderResult,PointCloudSampleResult,
    TileSubsetLayerRenderCatalogInstall,
    TileSubsetLayerRenderCatalogInstalled,
    TileSubsetLayerRenderTask,
    TileSubsetLayerRenderWorkerInbound,
    TileSubsetLayerRenderWorkerReady
} from "./tile-subset-layer-render.worker.protocol";
import type {TileSubsetGpuIconCatalogEntry} from
    "./tile-subset-layer-render.worker.protocol";

declare const self: DedicatedWorkerGlobalScope;

const textEncoder = new TextEncoder();
interface ParserCacheEntry {
    mapId: string;
    parser: TileLayerParser;
    fieldDictSizes: Map<string, number>;
}

const parserCache = new Map<string, ParserCacheEntry>();
const maxParserCacheEntries = 8;
const styleCache = new Map<string, FeatureLayerStyle>();
const rendererCache = new Map<string, TileSubsetLayerRenderer>();
const maxRendererCacheEntries = 4;
const iconCatalog = new Map<string, TileSubsetGpuIconCatalogEntry>();
let iconCatalogVersion = -1;
let cachedPointCloudInput: {key: string; subset: ReturnType<TileLayerParser["readTileSubsetLayer"]>} | null = null;

/** Replace the icon catalog when supplied, then require its version to match the render task. */
function installIconCatalog(task: TileSubsetLayerRenderTask): void {
    if (task.iconCatalogEntries) {
        iconCatalog.clear();
        for (const entry of task.iconCatalogEntries) {
            iconCatalog.set(entry.uri, entry);
        }
        iconCatalogVersion = task.iconCatalogVersion;
    }
    if (iconCatalogVersion !== task.iconCatalogVersion) {
        throw new Error(
            `Subset render worker has no icon catalog version ` +
            `${task.iconCatalogVersion}.`
        );
    }
}

/**
 * Bind a new map/schema snapshot before retiring that map's previous parser.
 * Repeated installs for the same revision add schemas to its existing parser;
 * that path keeps earlier additions if a later artifact fails.
 */
function installCatalog(message: TileSubsetLayerRenderCatalogInstall): void {
    const key = `${message.catalogRevision}:${message.mapId}`;
    const existing = parserCache.get(key);
    if (existing) {
        for (const artifact of message.schemas) {
            uint8ArrayToWasmOrThrow(bytes => existing.parser.installMapSchema(bytes, artifact.schemaId), artifact.bytes);
        }
        return;
    }
    const parser: TileLayerParser = new coreLib.TileLayerParser();
    try {
        for (const artifact of message.schemas) {
            uint8ArrayToWasmOrThrow(
                bytes => parser.installMapSchema(bytes, artifact.schemaId), artifact.bytes
            );
        }
        uint8ArrayToWasmOrThrow(bytes => parser.setDataSourceInfo(bytes), message.dataSourceInfoBlob);
    } catch (error) {
        parser.delete();
        throw error;
    }
    // Keep the previous graph alive until the replacement is completely bound.
    // MapSchema's native cache shares owners when several maps use one artifact.
    for (const [existingKey, existing] of parserCache) {
        if (existing.mapId === message.mapId) {
            existing.parser.delete();
            parserCache.delete(existingKey);
        }
    }
    while (parserCache.size >= maxParserCacheEntries) {
        const [oldestKey, oldest] = parserCache.entries().next().value!;
        oldest.parser.delete();
        parserCache.delete(oldestKey);
    }
    parserCache.set(key, {mapId: message.mapId, parser, fieldDictSizes: new Map<string, number>()});
}

/** Rendering only consumes catalogs whose installation has been acknowledged. */
function parserFor(task: Pick<TileSubsetLayerRenderTask,'mapId'|'catalogRevision'>): ParserCacheEntry {
    const key = `${task.catalogRevision}:${task.mapId}`;
    const cached = parserCache.get(key);
    if (!cached) throw new Error(`Subset render worker has no installed catalog '${key}'.`);
    parserCache.delete(key);
    parserCache.set(key, cached);
    return cached;
}

/**
 * Installs the main-thread dictionary snapshot before parsing an isolated
 * subset payload. A datasource dictionary is append-only within one catalog
 * revision, so byte size is a sufficient cheap high-watermark here.
 */
function installFieldDict(
    entry: ParserCacheEntry,
    task: Pick<TileSubsetLayerRenderTask,'stringPoolId'|'fieldDictBlob'>
): void {
    const previousSize = entry.fieldDictSizes.get(task.stringPoolId);
    if (!task.fieldDictBlob) {
        if (previousSize !== undefined) {
            return;
        }
        throw new Error(
            `Subset render worker has no field dictionary '${task.stringPoolId}'.`
        );
    }
    if (previousSize === task.fieldDictBlob.byteLength) {
        return;
    }
    uint8ArrayToWasmOrThrow(
        data => entry.parser.addFieldDict(data),
        task.fieldDictBlob
    );
    entry.fieldDictSizes.set(
        task.stringPoolId,
        task.fieldDictBlob.byteLength
    );
}

/**
 * Resolve a compiled stylesheet, requiring source on first use of its key.
 * Keys must identify immutable source: later supplied text is ignored on a hit.
 * Compiled styles remain cached for the worker's lifetime.
 */
function styleFor(key: string, source?: string): FeatureLayerStyle {
    const cached = styleCache.get(key);
    if (cached) {
        return cached;
    }
    if (source === undefined) {
        throw new Error(
            `Subset render worker has no stylesheet '${key}'.`
        );
    }
    const style = uint8ArrayToWasmOrThrow(
        data => new coreLib.FeatureLayerStyle(data) as FeatureLayerStyle,
        textEncoder.encode(source)
    );
    if (!style) {
        throw new Error("Failed to parse the stylesheet in the subset render worker.");
    }
    styleCache.set(key, style);
    return style;
}

/**
 * Reuse native scratch and packet storage by style, highlight mode, LOD and
 * point-cloud revision, evicting least-recently used renderers.
 */
function rendererFor(task: TileSubsetLayerRenderTask): TileSubsetLayerRenderer {
    const key = JSON.stringify([
        task.styleKey,
        task.highlightModeValue,
        task.lod,
        task.pointCloud?.cacheKey
    ]);
    const cached = rendererCache.get(key);
    if (cached) {
        rendererCache.delete(key);
        rendererCache.set(key, cached);
        return cached;
    }
    while (rendererCache.size >= (task.pointCloud ? 1 : maxRendererCacheEntries)) {
        const oldest = rendererCache.entries().next().value as
            [string, TileSubsetLayerRenderer] | undefined;
        if (oldest) {
            oldest[1].delete();
            rendererCache.delete(oldest[0]);
        }
    }
    const module: ErdblickCore_ = coreLib;
    const renderer = new module.TileSubsetLayerRenderer(
        task.viewIndex,
        task.renderKey,
        styleFor(task.styleKey, task.styleSource),
        task.highlightModeValue,
        task.lod
    );
    rendererCache.set(key, renderer);
    return renderer;
}

/**
 * Deserialize and render one tile contribution, returning packets/bridge data or
 * a task error. Point-cloud input remains native-owned for reuse by matching
 * revisions; other subset handles are released after rendering, and renderer
 * scratch is reset.
 */
function render(task: TileSubsetLayerRenderTask): TileSubsetLayerRenderResult {
    const startedAt = performance.now();
    let subset: ReturnType<TileLayerParser["readTileSubsetLayer"]> | null = null;
    let renderer: TileSubsetLayerRenderer | null = null;
    let result: TileSubsetLayerRenderResult | null = null;
    try {
        const parserEntry = parserFor(task);
        installFieldDict(parserEntry, task);
        installIconCatalog(task);
        const parser = parserEntry.parser;
        const deserializeStartedAt = performance.now();
        if (task.reusePointCloudInput) {
            if (!task.pointCloud || cachedPointCloudInput?.key !== task.pointCloud.cacheKey)
                throw new Error("Point-cloud input cache does not match the requested revision.");
            subset = cachedPointCloudInput.subset;
        } else {
            cachedPointCloudInput?.subset.delete();
            cachedPointCloudInput = null;
            subset = uint8ArrayToWasmOrThrow(
                data => parser.readTileSubsetLayer(data), task.subsetBlob);
            if (!subset) throw new Error("Failed to deserialize TileSubsetLayer.");
            if (task.pointCloud) cachedPointCloudInput = {key: task.pointCloud.cacheKey, subset};
        }
        const deserializeMs = performance.now() - deserializeStartedAt;

        const renderStartedAt = performance.now();
        renderer = rendererFor(task);
        if (task.coordinateOrigin) {
            renderer.setCoordinateOrigin(
                task.coordinateOrigin[0],
                task.coordinateOrigin[1],
                task.coordinateOrigin[2]
            );
        }
        renderer.setDigitizationDirection(task.digitizationDirection ?? false);
        renderer.setLineSimplificationTolerance(
            task.lineSimplificationToleranceMeters
        );
        renderer.setPointCloudPolicy(task.pointCloud?.enabled ?? true, task.pointCloud?.maxPoints ?? DEFAULT_POINT_CLOUD_MAX_POINTS,
            task.pointCloud?.spacingMeters ?? 0, task.pointCloud?.cacheKey ?? task.taskId);
        renderer.configureGpuPacket(
            task.sceneGeneration,
            task.packetSequence,
            task.iconCatalogVersion,
            task.originSlot,
            task.originKeyLow,
            task.originKeyHigh
        );
        for (const entry of iconCatalog.values()) {
            renderer.addGpuIconResource(
                entry.uri,
                entry.atlasPage,
                entry.uv[0],
                entry.uv[1],
                entry.uv[2],
                entry.uv[3],
                entry.pixelSize[0],
                entry.pixelSize[1]
            );
        }
        renderer.addTileSubsetContribution(
            subset,
            task.contribution.keyLow,
            task.contribution.keyHigh,
            task.contribution.revision,
            task.contribution.slot,
            task.contribution.activationToken
        );
        const runStartedAt = performance.now();
        renderer.run();
        const runMs = performance.now() - runStartedAt;

        // Materialize the packet and bridge buffers before resetting native renderer scratch.
        const packetStartedAt = performance.now();
        const packets = Array.from(
            renderer.renderPackets() as ArrayLike<Uint8Array>
        );
        const packetMs = performance.now() - packetStartedAt;
        const bridgeStartedAt = performance.now();
        const bridge: TileSubsetRenderBridge = renderer.renderBridgeResult();
        if (bridge.glbAttachmentName && bridge.gltfNodes.nodeIndices.length) {
            // The routing prefix contains only numeric statistics. Read the source's
            // nested frame from the exact subset that supplied these node indices.
            bridge.gltfPlacement = readGltfPlacement(subset.info(), bridge.coordinateOrigin);
        }
        const bridgeMs = performance.now() - bridgeStartedAt;
        const renderMs = performance.now() - renderStartedAt;
        result = {
            type: "TileSubsetLayerRenderResult",
            taskId: task.taskId,
            visualizationId: task.visualizationId,
            renderSignature: task.renderSignature,
            packets,
            bridge,
            vertexCount: Number(renderer.vertexCount()),
            pointCloudDeliveredCount: Number(renderer.pointCloudDeliveredCount()),
            pointCloudRenderedCount: Number(renderer.pointCloudRenderedCount()),
            wasmMemoryBytes: Number(coreLib.getTotalMemory()),
            timings: {
                deserializeMs,
                runMs,
                packetMs,
                bridgeMs,
                renderMs,
                totalMs: performance.now() - startedAt
            }
        };
        return result;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = {
            type: "TileSubsetLayerRenderResult",
            taskId: task.taskId,
            visualizationId: task.visualizationId,
            renderSignature: task.renderSignature,
            error: `${message} [${task.mapTileKey}; ` +
                `${task.inputGeometryVertexCount} vertices; ` +
                `${task.subsetBlob.byteLength} subset bytes]`
        };
        return result;
    } finally {
        renderer?.resetForNextTile();
        if (subset !== cachedPointCloudInput?.subset) subset?.delete();
        if (result) result.wasmMemoryBytes = Number(coreLib.getTotalMemory());
        if (result?.timings) {
            result.timings.totalMs = performance.now() - startedAt;
        }
    }
}

/** Acknowledge module loading before lazily initializing WASM for the first render. */
self.onmessage = async (event: MessageEvent<TileSubsetLayerRenderWorkerInbound>) => {
    if (event.data.type === "TileSubsetLayerRenderWorkerInit") {
        const ready: TileSubsetLayerRenderWorkerReady = {
            type: "TileSubsetLayerRenderWorkerReady",
            scriptUrl: self.location.href
        };
        self.postMessage(ready);
        return;
    }
    if (event.data.type === "TileSubsetLayerRenderCatalogInstall") {
        const installed: TileSubsetLayerRenderCatalogInstalled = {
            type: "TileSubsetLayerRenderCatalogInstalled", requestId: event.data.requestId, catalogKeys: []
        };
        try {
            await initializeLibrary();
            installCatalog(event.data);
        } catch (error) {
            installed.error = error instanceof Error ? error.message : String(error);
        }
        installed.catalogKeys = [...parserCache.keys()];
        self.postMessage(installed);
        return;
    }
    if(event.data.type==='PointCloudSampleRequest'){
        const request=event.data,result:PointCloudSampleResult={type:'PointCloudSampleResult',requestId:request.requestId};
        try{
            await initializeLibrary();
            if(cachedPointCloudInput?.key!==request.cacheKey){
                if(!request.input)throw new Error('Point-cloud input changed before acquisition.');
                const parser=parserFor(request.input);installFieldDict(parser,request.input);
                cachedPointCloudInput?.subset.delete();cachedPointCloudInput=null;
                const subset=uint8ArrayToWasmOrThrow(data=>parser.parser.readTileSubsetLayer(data),request.input.subsetBlob);
                if(!subset)throw new Error('Point-cloud source is unavailable.');
                cachedPointCloudInput={key:request.cacheKey,subset};
            }
            const source=cachedPointCloudInput.subset;
            result.position=JSON.parse(source.pointCloudPoint(JSON.stringify(request.lookup)))??undefined;
        }catch(error){result.error=String(error);}
        result.cacheKey=cachedPointCloudInput?.key;self.postMessage(result);return;
    }
    let result: TileSubsetLayerRenderResult;
    try {
        await initializeLibrary();
        result = render(event.data);
    } catch (error) {
        // Initialization failures must return the task's admission credit too.
        result = {
            type: "TileSubsetLayerRenderResult",
            taskId: event.data.taskId,
            visualizationId: event.data.visualizationId,
            renderSignature: event.data.renderSignature,
            error: error instanceof Error ? error.message : String(error)
        };
    }

    // Transfer each backing buffer once; the worker relinquishes ownership to the main thread.
    const transferables = result.packets && result.bridge
        ? [
            ...result.packets.map(packet => packet.buffer),
            result.bridge.gltfNodes.nodeIndices.buffer,
            result.bridge.gltfNodes.colors.buffer,
            result.bridge.gltfNodes.depthTests.buffer,
            result.bridge.gltfNodes.featureAddresses.buffer,
            result.bridge.gltfPickProxies.positions.buffer,
            result.bridge.gltfPickProxies.startIndices.buffer,
            result.bridge.gltfPickProxies.nodeIndices.buffer,
            result.bridge.gltfPickProxies.featureAddresses.buffer,
            result.bridge.coordinateOrigin.buffer
        ].filter(
            (buffer, index, buffers): buffer is ArrayBuffer =>
                buffer instanceof ArrayBuffer && buffers.indexOf(buffer) === index
        )
        : [];
    self.postMessage(result, transferables);
};
