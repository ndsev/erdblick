import {
    COORDINATE_SYSTEM,
    fp64LowPart,
    Layer,
    picking,
    project32,
    type CoordinateSystem,
    type PickingInfo,
    type LayerProps,
    type UpdateParameters
} from "@deck.gl/core";
import type {Device, Texture} from "@luma.gl/core";
import {createScenegraphsFromGLTF, type GLTFScenegraphs} from "@luma.gl/gltf";
import {
    Geometry,
    GroupNode,
    Model,
    ModelNode
} from "@luma.gl/engine";
import {type ShaderModule, pbrMaterial} from "@luma.gl/shadertools";
import {Matrix4} from "@math.gl/core";
import type {DeckTileGltfAsset} from "./deck-tile-gltf-asset.adapter";
import type {SubsetPickResolver} from "./deck-subset-picking.util";
import type {DeckGltfPlacement} from "./gltf-asset-frame.model";
import {gltfFrameGLSL, gltfFrameUniform} from "./gltf-asset-frame.shaders";

const GLTF_NODE_UNIFORM_BLOCK = `\
uniform gltfNodeUniforms {
  vec3 tilePosition;
  vec3 tilePosition64Low;
  vec4 tangentFrame;
  vec4 tintColor;
  float tintMix;
  vec3 pickingColor;
  float flatTint;
} gltfNode;
`;

const SCENEGRAPH_UNIFORM_BLOCK = `\
uniform scenegraphUniforms {
  float sizeScale;
  float sizeMinPixels;
  float sizeMaxPixels;
  mat4 sceneModelMatrix;
  bool composeModelMatrix;
} scenegraph;
`;

const GLTF_NODE_VERTEX_SHADER = `\
#version 300 es

#define SHADER_NAME deck-gltf-node-layer-vertex-shader

in vec3 positions;
#ifdef HAS_UV
  in vec2 texCoords;
#endif
#ifdef LIGHTING_PBR
  #ifdef HAS_NORMALS
    in vec3 normals;
  #endif
#endif

out vec4 vColor;
#ifndef LIGHTING_PBR
  #ifdef HAS_UV
    out vec2 vTEXCOORD_0;
  #endif
#endif

${gltfFrameGLSL}

void main(void) {
  #if defined(HAS_UV) && !defined(LIGHTING_PBR)
    vTEXCOORD_0 = texCoords;
    geometry.uv = texCoords;
  #endif

  geometry.worldPosition = gltfNode.tilePosition;
  geometry.pickingColor = gltfNode.pickingColor;

  vec3 normal = vec3(0.0, 0.0, 1.0);
  #ifdef LIGHTING_PBR
    #ifdef HAS_NORMALS
      normal = (scenegraph.sceneModelMatrix * vec4(normals, 0.0)).xyz;
    #endif
  #endif

  float originalSize = project_size_to_pixel(scenegraph.sizeScale);
  float clampedSize = clamp(originalSize, scenegraph.sizeMinPixels, scenegraph.sizeMaxPixels);

  vec3 pos = (scenegraph.sceneModelMatrix * vec4(positions, 1.0)).xyz;
  pos = pos * scenegraph.sizeScale * (clampedSize / originalSize);

  if (gltfNode.tangentFrame.w > 0.0) {
    // The mesh and every ancestor translation share the asset unit. glTF Y is up
    // and Z is south. Deck applies the view's 2D flattening to the final position.
    vec3 enu = gltf_eastNorthUp(pos) * gltfNode.tangentFrame.w;
    vec3 location = gltf_geodetic(enu, gltfNode.tangentFrame, gltfNode.tilePosition.z + gltfNode.tilePosition64Low.z);
    vec2 lonLat = gltfNode.tilePosition.xy + location.xy;
    vec2 low = (gltfNode.tilePosition.xy - lonLat) + location.xy + gltfNode.tilePosition64Low.xy;
    geometry.worldPosition = vec3(lonLat, location.z);
    gl_Position = project_position_to_clipspace(geometry.worldPosition, vec3(low, 0.0), vec3(0.0), geometry.position);
    #if defined(LIGHTING_PBR) && defined(HAS_NORMALS)
      normal = gltf_placedNormal(mat3(scenegraph.sceneModelMatrix), normals);
    #endif
    geometry.normal = project_normal(normal);
  } else if (scenegraph.composeModelMatrix) {
    DECKGL_FILTER_SIZE(pos, geometry);
    geometry.normal = project_normal(normal);
    geometry.worldPosition += pos;
    gl_Position = project_position_to_clipspace(
      pos + gltfNode.tilePosition,
      gltfNode.tilePosition64Low,
      vec3(0.0),
      geometry.position
    );
  } else {
    pos = project_size(pos);
    DECKGL_FILTER_SIZE(pos, geometry);
    gl_Position = project_position_to_clipspace(
      gltfNode.tilePosition,
      gltfNode.tilePosition64Low,
      pos,
      geometry.position
    );
    geometry.normal = project_normal(normal);
  }
  DECKGL_FILTER_GL_POSITION(gl_Position, geometry);

  #ifdef LIGHTING_PBR
    pbr_vPosition = geometry.position.xyz;
    #ifdef HAS_NORMALS
      pbr_vNormal = geometry.normal;
    #endif
    #ifdef HAS_UV
      pbr_vUV = texCoords;
    #else
      pbr_vUV = vec2(0., 0.);
    #endif
    geometry.uv = pbr_vUV;
  #endif

  vColor = gltfNode.tintColor;
  DECKGL_FILTER_COLOR(vColor, geometry);
}
`;

const GLTF_NODE_FRAGMENT_SHADER = `\
#version 300 es

#define SHADER_NAME deck-gltf-node-layer-fragment-shader

in vec4 vColor;
#ifndef LIGHTING_PBR
  #if defined(HAS_UV) && defined(HAS_BASECOLORMAP)
    in vec2 vTEXCOORD_0;
  #endif
#endif
out vec4 fragColor;

void main(void) {
  vec4 baseColor;
  #ifdef LIGHTING_PBR
    baseColor = pbr_filterColor(vec4(0));
    geometry.uv = pbr_vUV;
  #else
    #if defined(HAS_UV) && defined(HAS_BASECOLORMAP)
      baseColor = texture(pbr_baseColorSampler, vTEXCOORD_0);
      geometry.uv = vTEXCOORD_0;
    #else
      baseColor = vec4(1.0);
    #endif
  #endif
  if (gltfNode.flatTint > 0.5) {
    fragColor = vec4(
      mix(baseColor.rgb, vColor.rgb, clamp(gltfNode.tintMix, 0.0, 1.0)),
      baseColor.a * clamp(vColor.a, 0.0, 1.0)
    );
    DECKGL_FILTER_COLOR(fragColor, geometry);
    return;
  }
  fragColor = vColor * baseColor;
  DECKGL_FILTER_COLOR(fragColor, geometry);
  if (bool(picking.isActive) && bool(picking.isAttribute)) {
    // Deck unprojects the red channel as normalized device depth. Interpolating
    // vertex z/w as a varying applies perspective correction a second time on
    // sloping roofs. The rasterizer already computed the depth at this pixel.
    fragColor.r = gl_FragCoord.z * 2.0 - 1.0;
  }
}
`;

const GLTF_PICK_PROXY_UNIFORM_BLOCK = `\
uniform gltfPickProxyUniforms {
  vec3 coordinateOrigin;
  vec3 coordinateOrigin64Low;
} gltfPickProxy;
`;

const GLTF_PICK_PROXY_VERTEX_SHADER = `\
#version 300 es

#define SHADER_NAME deck-gltf-pick-proxy-layer-vertex-shader

in vec3 positions;
in vec3 pickingColors;

void main(void) {
  vec3 offset = project_size(positions);
  geometry.worldPosition = gltfPickProxy.coordinateOrigin;
  geometry.pickingColor = pickingColors;
  gl_Position = project_position_to_clipspace(
    gltfPickProxy.coordinateOrigin,
    gltfPickProxy.coordinateOrigin64Low,
    offset,
    geometry.position
  );
  vec4 color = vec4(1.0);
  DECKGL_FILTER_COLOR(color, geometry);
  DECKGL_FILTER_GL_POSITION(gl_Position, geometry);
}
`;

const GLTF_PICK_PROXY_FRAGMENT_SHADER = `\
#version 300 es

#define SHADER_NAME deck-gltf-pick-proxy-layer-fragment-shader

out vec4 fragColor;

void main(void) {
  if (picking.isActive < 0.5) {
    discard;
  }
  fragColor = picking_filterPickingColor(vec4(1.0));
}
`;

type GltfNodeUniformProps = {
    tilePosition: [number, number, number];
    tilePosition64Low: [number, number, number];
    tangentFrame: [number, number, number, number];
    tintColor: [number, number, number, number];
    tintMix: number;
    pickingColor: [number, number, number];
    flatTint: number;
};

const gltfNodeUniforms = {
    name: "gltfNode",
    vs: GLTF_NODE_UNIFORM_BLOCK,
    fs: GLTF_NODE_UNIFORM_BLOCK,
    uniformTypes: {
        tilePosition: "vec3<f32>",
        tilePosition64Low: "vec3<f32>",
        tangentFrame: "vec4<f32>",
        tintColor: "vec4<f32>",
        tintMix: "f32",
        pickingColor: "vec3<f32>",
        flatTint: "f32"
    }
} as const satisfies ShaderModule<GltfNodeUniformProps>;

type ScenegraphUniformProps = {
    sizeScale: number;
    sizeMinPixels: number;
    sizeMaxPixels: number;
    sceneModelMatrix: Matrix4;
    composeModelMatrix: boolean;
};

const scenegraphUniforms = {
    name: "scenegraph",
    vs: SCENEGRAPH_UNIFORM_BLOCK,
    fs: SCENEGRAPH_UNIFORM_BLOCK,
    uniformTypes: {
        sizeScale: "f32",
        sizeMinPixels: "f32",
        sizeMaxPixels: "f32",
        sceneModelMatrix: "mat4x4<f32>",
        composeModelMatrix: "f32"
    }
} as const satisfies ShaderModule<ScenegraphUniformProps>;

type GltfPickProxyUniformProps = {
    coordinateOrigin: [number, number, number];
    coordinateOrigin64Low: [number, number, number];
};

const gltfPickProxyUniforms = {
    name: "gltfPickProxy",
    vs: GLTF_PICK_PROXY_UNIFORM_BLOCK,
    fs: GLTF_PICK_PROXY_UNIFORM_BLOCK,
    uniformTypes: {
        coordinateOrigin: "vec3<f32>",
        coordinateOrigin64Low: "vec3<f32>"
    }
} as const satisfies ShaderModule<GltfPickProxyUniformProps>;

type ParseGLTFOptions = Parameters<typeof createScenegraphsFromGLTF>[2];

/** One resolved GLTF-node style record emitted by wasm for a feature/node pair. */
export interface DeckGltfNodeDatum {
    nodeIndex: number;
    featureAddress: number;
    color: [number, number, number, number];

    /** Texture-to-tint interpolation used only by flat interaction passes. */
    tintMix?: number;
    depthTest: boolean;
    flatTint: boolean;
    renderPriority: number;
}

/** One style contribution pushed into the shared visible GLTF layer. */
export interface DeckGltfNodeStyleContribution {
    sourceId: string;
    pickResolver?: SubsetPickResolver;
    priority: number;
    styleOrder: number;
    data: DeckGltfNodeDatum[];
}

/** Simplified box proxy used only for deck picking of GLTF-backed features. */
export interface DeckGltfPickProxyDatum {
    nodeIndex: number;
    featureAddress: number;
    positions: Float32Array;
}

/** One style contribution pushed into the shared invisible GLTF pick-proxy layer. */
export interface DeckGltfPickProxyStyleContribution {
    sourceId: string;
    data: DeckGltfPickProxyDatum[];
}

/** Shared visible GLTF layer props fed by all style contributions for one tile asset. */
export type DeckGltfNodeLayerProps = LayerProps & {
    contributions: DeckGltfNodeStyleContribution[];
    asset: DeckTileGltfAsset;
    placement: DeckGltfPlacement;
    navigationAnchorEligible?: boolean;
    markerAnchorEligible?: boolean;
    hoverIdentityEligible?: boolean;
};

interface DeckGltfNodeBucketDatum {
    nodeIndex: number;
    pickingColor: [number, number, number];
    color: [number, number, number, number];
    tintMix?: number;
}

type DeckGltfNodeBucket = {
    depthTest: boolean;
    flatTint: boolean;
    maxPriority: number;
    data: DeckGltfNodeBucketDatum[];
    models: Model[];
};

export type DeckGltfPickProxyLayerProps = LayerProps & {
    contributions: DeckGltfPickProxyStyleContribution[];
    coordinateOrigin: [number, number, number];
    tileKey: string;
    subsetPickResolver?: (pickIndex: number) => unknown;
    hoverIdentityEligible?: boolean;
    navigationAnchorEligible?: boolean;
    markerAnchorEligible?: boolean;
    drillPickEligible?: boolean;
};

const ZERO_PICKING_COLOR: [number, number, number] = [0, 0, 0];

function normalizeColor(color: [number, number, number, number]): [number, number, number, number] {
    return [
        color[0] / 255,
        color[1] / 255,
        color[2] / 255,
        color[3] / 255
    ];
}

function tilePosition64Low(position: [number, number, number]): [number, number, number] {
    return [
        fp64LowPart(position[0]),
        fp64LowPart(position[1]),
        fp64LowPart(position[2])
    ];
}

/**
 * Mirrors deck's scenegraph transform behavior so we only compose the node-local matrix
 * when the layer is rendered in a local Cartesian or meter-offset frame.
 */
function shouldComposeModelMatrix(coordinateSystem: CoordinateSystem, isGeospatial: boolean): boolean {
    return coordinateSystem === COORDINATE_SYSTEM.CARTESIAN
        || coordinateSystem === COORDINATE_SYSTEM.METER_OFFSETS
        || (coordinateSystem === COORDINATE_SYSTEM.DEFAULT && !isGeospatial);
}

/** Builds the scenegraph `Model` options shared by every visible GLTF node draw. */
function buildModelOptions(layerId: string): ParseGLTFOptions {
    return {
        modelOptions: {
            id: layerId,
            isInstanced: false,
            vs: GLTF_NODE_VERTEX_SHADER,
            fs: GLTF_NODE_FRAGMENT_SHADER,
            modules: [project32, picking, scenegraphUniforms, gltfNodeUniforms, pbrMaterial]
        },
        useTangents: false
    };
}

type GltfDrawRecord = {model: Model; worldMatrix: Matrix4};

/**
 * Map original GLB node indices to draws reachable from a scene. Luma attaches
 * each node's own mesh to gltfMesh, including when the mesh is instanced by
 * another node. A source node can also have child nodes with their own meshes.
 */
export function collectGltfNodeDraws(
    graph: Pick<GLTFScenegraphs, "scenes" | "gltfNodeIndexToNodeMap">,
    selection: DeckGltfPlacement["nodeSelection"]
): Map<number, GltfDrawRecord[]> {
    const indices = new Map<GroupNode, number>();
    for (const [index, node] of graph.gltfNodeIndexToNodeMap) indices.set(node, index);
    const records = new Map<number, GltfDrawRecord[]>();

    function visit(node: GroupNode, parentWorld: Matrix4): void {
        const index = indices.get(node);
        if (index === undefined || records.has(index)) return;
        const world = new Matrix4(parentWorld).multiplyRight(node.matrix);
        const draws: GltfDrawRecord[] = [];
        records.set(index, draws);
        const root = selection === "mesh" ? node.userData["gltfMesh"] : node;
        if (root instanceof GroupNode) {
            // traverse applies the root's own matrix. An owned mesh starts below
            // the source node, whereas a subtree starts at the source node itself.
            root.traverse((leaf, context) => {
                if (leaf instanceof ModelNode) {
                    draws.push({model: leaf.model, worldMatrix: new Matrix4(context.worldMatrix).multiplyRight(leaf.matrix)});
                }
            }, {worldMatrix: selection === "mesh" ? world : parentWorld});
        }
        for (const child of node.children) {
            if (child instanceof GroupNode && indices.has(child)) visit(child, world);
        }
    }
    for (const scene of graph.scenes) {
        for (const root of scene.children) {
            if (root instanceof GroupNode) visit(root, scene.matrix);
        }
    }
    return records;
}

/** An ordinary mesh keeps the resolver of the subset which supplied its feature address. */
type ResolvedGltfNode = DeckGltfNodeDatum & {pickResolver?: SubsetPickResolver};

type LayerScenegraphState = {
    resolvedData: ResolvedGltfNode[];
    assetCacheKey: string | null;
    nodeSelection: DeckGltfPlacement["nodeSelection"];
    graph: GLTFScenegraphs | null;
    nodeDrawRecords: Map<number, GltfDrawRecord[]>;
    buckets: DeckGltfNodeBucket[];
    models: Model[];
};

/** Create a detached scenegraph state with no acquired models, textures or device. */
function createEmptyLayerScenegraphState(): LayerScenegraphState {
    return {
        resolvedData: [],
        assetCacheKey: null,
        nodeSelection: "subtree",
        graph: null,
        nodeDrawRecords: new Map(),
        buckets: [],
        models: []
    };
}

/** Orders contributions deterministically so later resolution is stable across rerenders. */
function sortContributions(
    left: DeckGltfNodeStyleContribution,
    right: DeckGltfNodeStyleContribution
): number {
    const priorityDiff = left.priority - right.priority;
    if (priorityDiff !== 0) {
        return priorityDiff;
    }
    const styleOrderDiff = left.styleOrder - right.styleOrder;
    if (styleOrderDiff !== 0) {
        return styleOrderDiff;
    }
    return left.sourceId.localeCompare(right.sourceId);
}

function makeResolvedDatumKey(datum: Pick<DeckGltfNodeDatum, "featureAddress" | "nodeIndex">): string {
    return `${datum.featureAddress}:${datum.nodeIndex}`;
}

/**
 * Resolves the contribution stack for one shared GLTF layer.
 *
 * Base contributions replace earlier base styling for the same feature/node, while flat-tint
 * contributions stay in a separate overlay stream so hover/selection can draw on top.
 */
function resolveContributionData(contributions: DeckGltfNodeStyleContribution[]): ResolvedGltfNode[] {
    const baseByKey = new Map<string, ResolvedGltfNode>();
    const overlayByKey = new Map<string, DeckGltfNodeDatum>();
    for (const contribution of [...contributions].sort(sortContributions)) {
        for (const datum of contribution.data) {
            const key = makeResolvedDatumKey(datum);
            if (datum.flatTint) {
                overlayByKey.set(key, datum);
            } else {
                baseByKey.set(key, {...datum, pickResolver: contribution.pickResolver});
            }
        }
    }
    return [...baseByKey.values(), ...overlayByKey.values()].sort((left, right) => {
        const priorityDiff = left.renderPriority - right.renderPriority;
        if (priorityDiff !== 0) {
            return priorityDiff;
        }
        const featureAddressDiff = left.featureAddress - right.featureAddress;
        if (featureAddressDiff !== 0) {
            return featureAddressDiff;
        }
        return left.nodeIndex - right.nodeIndex;
    });
}

function gltfCullMode(flatTint: boolean): "back" | "none" {
    // Selection/hover highlight meshes should stay visible even when imported winding is inconsistent.
    // For the textured base pass we still cull backfaces to avoid drawing both sides.
    return flatTint ? "none" : "back";
}

/**
 * Groups resolved feature/node draws into buckets with identical GL state and shared models.
 *
 * This keeps per-frame draw submission cheap while still allowing highlights to sort above
 * the textured base pass.
 */
function resolveBuckets(
    resolvedData: ResolvedGltfNode[],
    encodePickingColor: (index: number) => [number, number, number],
    nodeDrawRecords: Map<number, GltfDrawRecord[]>
): {buckets: DeckGltfNodeBucket[]; models: Model[]} {
    const buckets = new Map<string, DeckGltfNodeBucket & {modelSet: Set<Model>}>();
    const models: Model[] = [];
    const seenModels = new Set<Model>();

    for (const [index, datum] of resolvedData.entries()) {
        const bucketKey = `${datum.renderPriority}:${datum.depthTest ? 1 : 0}:${datum.flatTint ? 1 : 0}`;
        let bucket = buckets.get(bucketKey);
        if (!bucket) {
            bucket = {
                depthTest: datum.depthTest,
                flatTint: datum.flatTint,
                maxPriority: datum.renderPriority,
                data: [],
                models: [],
                modelSet: new Set<Model>()
            };
            buckets.set(bucketKey, bucket);
        }
        bucket.data.push({
            nodeIndex: datum.nodeIndex,
            pickingColor: datum.pickResolver ? encodePickingColor(index) : ZERO_PICKING_COLOR,
            color: datum.color,
            tintMix: datum.tintMix
        });
        const drawRecords = nodeDrawRecords.get(datum.nodeIndex);
        if (!drawRecords) {
            continue;
        }
        for (const drawRecord of drawRecords) {
            if (!bucket.modelSet.has(drawRecord.model)) {
                bucket.modelSet.add(drawRecord.model);
                bucket.models.push(drawRecord.model);
            }
            if (!seenModels.has(drawRecord.model)) {
                seenModels.add(drawRecord.model);
                models.push(drawRecord.model);
            }
        }
    }

    return {
        buckets: [...buckets.values()]
            .sort((left, right) =>
                left.maxPriority - right.maxPriority
                || Number(right.depthTest) - Number(left.depthTest)
            )
            .map(({modelSet: _modelSet, ...bucket}) => bucket),
        models
    };
}

/**
 * Luma requests the same decoded image for multiple materials and primitives.
 * Upload it once per image and sampler within this GPU scene. All styles and
 * interaction tints for this placement already draw from that same scene.
 * The scene owns its textures, including images on unreachable nodes, so luma's
 * normal destructor can release them along with all models and materials.
 */
function buildLayerScenegraphState(
    device: Device,
    asset: DeckTileGltfAsset,
    layerId: string,
    selection: DeckGltfPlacement["nodeSelection"]
): LayerScenegraphState {
    const images = new Map<object, Map<string, Texture>>();
    const createTexture = device.createTexture;
    device.createTexture = function (props) {
        const image = props.data;
        if (!image || typeof image !== "object" || ArrayBuffer.isView(image) || image instanceof ArrayBuffer ||
            !Number.isFinite(props.width) || !Number.isFinite(props.height)) {
            return createTexture.call(device, props);
        }
        let variants = images.get(image);
        if (!variants) {
            variants = new Map();
            images.set(image, variants);
        }
        const key = JSON.stringify([props.width, props.height, props.format, props.mipLevels, props.usage, props.sampler]);
        let texture = variants.get(key);
        if (!texture) {
            texture = createTexture.call(device, props);
            variants.set(key, texture);
        }
        return texture;
    };

    let graph: GLTFScenegraphs;
    try {
        graph = createScenegraphsFromGLTF(
            device, asset.processedGltf, buildModelOptions(`deck-gltf:${layerId}:${asset.cacheKey}`)
        );
    } catch (error) {
        for (const variants of images.values()) {
            for (const texture of variants.values()) texture.destroy();
        }
        throw error;
    } finally {
        device.createTexture = createTexture;
    }

    return {
        resolvedData: [],
        assetCacheKey: asset.cacheKey,
        nodeSelection: selection,
        graph,
        nodeDrawRecords: collectGltfNodeDraws(graph, selection),
        buckets: [],
        models: []
    };
}

/**
 * Shared GLTF layer that resolves per-feature style contributions once, buckets them by stable render
 * state, and renders them inside one primitive layer. This avoids sharing the same Model instances
 * across multiple deck sublayers while still applying GL state per bucket instead of per model.
 */
export class DeckGltfNodeLayer extends Layer<Required<DeckGltfNodeLayerProps>> {
    static override layerName = "DeckGltfNodeLayer";

    override initializeState(): void {
        this.setState(createEmptyLayerScenegraphState());
    }

    override finalizeState(): void {
        (this.state as LayerScenegraphState).graph?.destroy();
    }

    override getModels(): Model[] {
        return (this.state as LayerScenegraphState).models;
    }

    /** Placement uniforms can change without rebuilding the asset or its node draw table. */
    override updateState({props}: UpdateParameters<this>): void {
        const device = this.context.device;
        if (!device) {
            const emptyState = createEmptyLayerScenegraphState();
            (this.state as LayerScenegraphState).graph?.destroy();
            this.setState(emptyState);
            return;
        }

        const currentState = this.state as LayerScenegraphState;
        let nextState = currentState;
        if (currentState.assetCacheKey !== props.asset.cacheKey || currentState.nodeSelection !== props.placement.nodeSelection) {
            currentState.graph?.destroy();
            nextState = buildLayerScenegraphState(device, props.asset, String(this.props.id), props.placement.nodeSelection);
        }
        const resolvedData = resolveContributionData(props.contributions);
        const {buckets, models} = resolveBuckets(resolvedData, index => this.encodePickingColor(index), nextState.nodeDrawRecords);
        this.setState({
            ...nextState,
            resolvedData,
            buckets,
            models
        });
    }

    /** Resolves a depth hit using the feature address of the original styled mesh. */
    resolveSurfaceFeatures(index: number) {
        const node = (this.state as LayerScenegraphState).resolvedData[index];
        return node?.pickResolver?.(node.featureAddress) ?? [];
    }

    /** The navigation depth pass draws the same placed triangles as the visible base mesh. */
    override draw({renderPass, shaderModuleProps}: {
        renderPass: unknown;
        shaderModuleProps?: {picking?: {isActive?: number}}
    }): void {
        const pickingSurface = Boolean(shaderModuleProps?.picking?.isActive);
        const state = this.state as LayerScenegraphState;
        const {asset, coordinateSystem = COORDINATE_SYSTEM.DEFAULT, modelMatrix} = this.props;
        if (state.assetCacheKey !== asset.cacheKey || !state.buckets.length) {
            return;
        }

        const {origin: tilePosition, metersPerUnit} = this.props.placement;
        const tangentFrame = gltfFrameUniform(tilePosition[1], metersPerUnit);
        const tilePositionLow = tilePosition64Low(tilePosition);
        const composeTransforms = shouldComposeModelMatrix(
            coordinateSystem,
            Boolean(this.context.viewport?.isGeospatial)
        );
        const pbrProjectionProps = {
            camera: this.context.viewport.cameraPosition as [number, number, number]
        };
        const layerOpacity = Math.max(0, Math.min(1, Number(this.props.opacity ?? 1)));
        const device = this.context.device;

        for (const bucket of state.buckets) {
            if (pickingSurface && bucket.flatTint) continue;
            // Highlights intentionally bypass depth writes/testing so they remain visible on top of
            // the textured base pass even when imported winding or coplanar triangles are messy.
            const parameters = {
                ...(this.props.parameters ?? {}),
                depthTest: pickingSurface || bucket.depthTest,
                depthMask: pickingSurface || bucket.depthTest,
                cullMode: gltfCullMode(bucket.flatTint)
            };
            device.withParametersWebGL(parameters, () => {
                for (const item of bucket.data) {
                    if (pickingSurface && item.pickingColor === ZERO_PICKING_COLOR) continue;
                    const drawRecords = state.nodeDrawRecords.get(item.nodeIndex);
                    if (!drawRecords || drawRecords.length === 0) {
                        continue;
                    }
                    const tintColor = normalizeColor(item.color);

                    for (const drawRecord of drawRecords) {
                        const node = drawRecord.model;
                        const worldMatrix = drawRecord.worldMatrix;
                        const sceneModelMatrix = modelMatrix && metersPerUnit === null
                            ? new Matrix4(modelMatrix).multiplyRight(worldMatrix)
                            : worldMatrix;

                        node.shaderInputs.setProps({
                            pbrProjection: pbrProjectionProps,
                            scenegraph: {
                                sizeScale: 1,
                                sizeMinPixels: 0,
                                sizeMaxPixels: Number.MAX_SAFE_INTEGER,
                                sceneModelMatrix,
                                composeModelMatrix: composeTransforms
                            },
                            gltfNode: {
                                tilePosition,
                                tilePosition64Low: tilePositionLow,
                                tangentFrame,
                                tintColor: [tintColor[0], tintColor[1], tintColor[2], tintColor[3] * layerOpacity],
                                tintMix: item.tintMix ?? 1,
                                pickingColor: item.pickingColor,
                                flatTint: bucket.flatTint ? 1 : 0
                            }
                        });
                        if (!node.draw(renderPass as never)) {
                            this.setNeedsRedraw();
                        }
                    }
                }
            });
        }
    }
}

type GltfPickProxyState = {
    model: Model | null;
    resolvedData: DeckGltfPickProxyDatum[];
};

/** Returns the empty pick-proxy state used before the first contribution arrives. */
function createEmptyGltfPickProxyState(): GltfPickProxyState {
    return {
        model: null,
        resolvedData: []
    };
}

/** Resolves overlapping pick-proxy contributions to one deterministic feature/node record set. */
function resolvePickProxyData(contributions: DeckGltfPickProxyStyleContribution[]): DeckGltfPickProxyDatum[] {
    const resolved = new Map<string, DeckGltfPickProxyDatum>();
    for (const contribution of [...contributions].sort((left, right) => left.sourceId.localeCompare(right.sourceId))) {
        for (const datum of contribution.data) {
            resolved.set(makeResolvedDatumKey(datum), datum);
        }
    }
    return [...resolved.values()].sort((left, right) => {
        const featureAddressDiff = left.featureAddress - right.featureAddress;
        if (featureAddressDiff !== 0) {
            return featureAddressDiff;
        }
        return left.nodeIndex - right.nodeIndex;
    });
}

/** Builds the invisible triangle mesh used exclusively for cheap GLTF picking. */
function buildGltfPickProxyModel(
    layer: DeckGltfPickProxyLayer,
    resolvedData: DeckGltfPickProxyDatum[]
): Model | null {
    if (!resolvedData.length) {
        return null;
    }

    let vertexCount = 0;
    for (const datum of resolvedData) {
        vertexCount += Math.floor(datum.positions.length / 3);
    }
    if (vertexCount <= 0) {
        return null;
    }

    const positions = new Float32Array(vertexCount * 3);
    const pickingColors = new Float32Array(vertexCount * 3);
    let vertexOffset = 0;
    for (let itemIndex = 0; itemIndex < resolvedData.length; itemIndex++) {
        const datum = resolvedData[itemIndex];
        const pickingColorBytes = layer.encodePickingColor(itemIndex);
        const vertexBase = vertexOffset * 3;
        positions.set(datum.positions, vertexBase);
        const datumVertexCount = Math.floor(datum.positions.length / 3);
        for (let vertexIndex = 0; vertexIndex < datumVertexCount; vertexIndex++) {
            const colorOffset = vertexBase + vertexIndex * 3;
            pickingColors[colorOffset] = pickingColorBytes[0];
            pickingColors[colorOffset + 1] = pickingColorBytes[1];
            pickingColors[colorOffset + 2] = pickingColorBytes[2];
        }
        vertexOffset += datumVertexCount;
    }

    return new Model(layer.context.device, {
        id: String(layer.props.id),
        vs: GLTF_PICK_PROXY_VERTEX_SHADER,
        fs: GLTF_PICK_PROXY_FRAGMENT_SHADER,
        modules: [project32, picking, gltfPickProxyUniforms],
        geometry: new Geometry({
            topology: "triangle-list",
            attributes: {
                positions: {value: positions, size: 3},
                pickingColors: {value: pickingColors, size: 3}
            }
        })
    });
}

export class DeckGltfPickProxyLayer extends Layer<Required<DeckGltfPickProxyLayerProps>> {
    static override layerName = "DeckGltfPickProxyLayer";

    override initializeState(): void {
        this.setState(createEmptyGltfPickProxyState());
    }

    override finalizeState(): void {
        const state = this.state as GltfPickProxyState;
        state.model?.destroy();
    }

    override getModels(): Model[] {
        const model = (this.state as GltfPickProxyState).model;
        return model ? [model] : [];
    }

    /** Rebuilds the pick mesh whenever the resolved proxy geometry changes. */
    override updateState({props}: UpdateParameters<this>): void {
        const state = this.state as GltfPickProxyState;
        const resolvedData = resolvePickProxyData(props.contributions);
        const nextModel = buildGltfPickProxyModel(this, resolvedData);
        state.model?.destroy();
        this.setState({
            model: nextModel,
            resolvedData
        });
    }

    /** Reattaches the resolved datum so deck picking can map proxy hits back to feature ids. */
    override getPickingInfo({info}: {
        info: PickingInfo<DeckGltfPickProxyDatum>;
        mode: string;
    }): PickingInfo<DeckGltfPickProxyDatum> {
        const resolvedData = (this.state as GltfPickProxyState).resolvedData;
        const pickedDatum = info.index >= 0 ? resolvedData[info.index] : undefined;
        return {
            ...info,
            object: pickedDatum,
            sourceLayer: this
        };
    }

    /** Draws the invisible pick proxy only during deck's picking pass. */
    override draw({renderPass}: {renderPass: unknown}): void {
        const state = this.state as GltfPickProxyState;
        const model = state.model;
        if (!model || !state.resolvedData.length) {
            return;
        }

        const coordinateOrigin = this.props.coordinateOrigin;
        model.shaderInputs.setProps({
            gltfPickProxy: {
                coordinateOrigin,
                coordinateOrigin64Low: tilePosition64Low(coordinateOrigin)
            }
        });
        if (!model.draw(renderPass as never)) {
            this.setNeedsRedraw();
        }
    }
}
