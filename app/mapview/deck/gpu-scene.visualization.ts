import type {PointCloudSampleRange,PointCloudSampleLookup} from './tile-subset-layer-render.worker.protocol';
/**
 * Retained render contributions and their GPU representation for one scene.
 * The current Deck view owns the scene lifetime; contribution replacement
 * coordinates uploaded buffers, picking records, labels and retirement.
 */
import { Texture, type Device } from "@luma.gl/core";
import type { HoveredFeature, TileFeatureId } from "../../inspection/inspection.model";
import { featurePickIdentityKey, stripFeatureInspectionTarget, type FeaturePickIdentity, type FeaturePickTarget } from "../../inspection/feature-identity.model";
import { sipHash64Hex } from "../../utils/hash.util";
import {
    GpuMaterialFlag,
    GpuRenderPacketView,
    type GpuLabelRecordView,
    type GpuPickRecordView,
    type GpuRetainedPickTable,
    type GpuRuntimeIssueView,
    type GpuZIndexEntryView
} from "./gpu-render-packet.model";
import {
  GpuPrimitiveStore,
  type GpuPrimitiveStoreSnapshot,
} from "./gpu-primitive-store.util";
import { GpuRangeAllocator, type GpuRecordRange } from "./gpu-range-allocator.model";
import { GpuSceneOrder, type GpuLookupUpdate } from "./gpu-scene-order.model";

/** All scene lookup textures grow vertically. Vertex programs use this same fixed row stride. */
export const GPU_SCENE_LOOKUP_WIDTH = 1024;
const MAX_PICKING_INDEX = 0x00ff_fffe;
const MAX_ACTIVATION_TOKEN = 0x00ff_ffff;

interface OriginEntry {
  identity: string;
  key: bigint;
  slot: number;
  position: [number, number, number];
  resolved: boolean;
  inFlightReferences: number;
  activeReferences: number;
}

interface ContributionEntry {
  identity: string;
  key: bigint;
  nextRevision: number;
  expectedRevision: number;
  inFlightReferences: number;
  desired: boolean;
  lod: number;
  active: InstalledContribution | null;
}

interface InstalledSpan {
  store: GpuPrimitiveStore;
  range: GpuRecordRange;
  sourceFirstRecord:number;
  sourceMaterialKey:string;
}

interface InstalledContribution {
  presentationDomain: GpuPresentationDomain;
  identity: string;
  revision: number;
  contributionSlot: number;
  activationToken: number;
  mapTileKey: string;
  styleOrder: number;
  lod: number;
  origin: OriginEntry;
  spans: InstalledSpan[];
  pickingRange: GpuRecordRange | null;
  zIndexRange: GpuRecordRange | null;
  zIndices: GpuZIndexEntryView[];
  labels: GpuSceneLabel[];
  pickTables: GpuRetainedPickTable[];
  resolvedPickIndices: number[];
  /** Targets whose marker, label and other matching rows have all been looked up in this revision. */
  indexedInteractionTargets?: Set<string>;
  snapGeometry?: (reference: GpuScenePickReference) => string;
  cloudRanges?:()=>readonly PointCloudSampleRange[];
  cloudPoint?:(lookup:PointCloudSampleLookup)=>Promise<[number,number,number]|undefined>;
  resolvePick: GpuScenePickResolver;
  findPickReferences: GpuScenePickFinder;
}

interface StagedContribution {
  entry: ContributionEntry;
  reserved: ReservedContribution;
  installed: InstalledContribution;
  totalPickCount: number;
  pickCount: number;
  labels: GpuLabelRecordView[];
}

interface StagedRender {
  fragmentCount: number;
  nextFragmentIndex: number;
  seenContributionKeys: Set<bigint>;
  contributions: Map<bigint, StagedContribution>;
  issues: GpuRuntimeIssueView[];
  resourceRequests: GpuRenderPacketView["resourceRequests"];
}

interface ReservedContribution {
  presentationDomain: GpuPresentationDomain;
  identity: string;
  key: bigint;
  slot: number;
  activationToken: number;
  revision: number;
  mapTileKey: string;
  styleOrder: number;
  snapGeometry?: (reference: GpuScenePickReference) => string;
  cloudRanges?:()=>readonly PointCloudSampleRange[];
  cloudPoint?:(lookup:PointCloudSampleLookup)=>Promise<[number,number,number]|undefined>;
  resolvePick: GpuScenePickResolver;
  findPickReferences: GpuScenePickFinder;
  installed: boolean;
}

/** Worker-task reservation that fixes packet slots and revisions before C++ runs. */
export interface GpuSceneRenderReservation {
  sceneGeneration: number;
  packetSequence: number;
  origin: {
    identity: string;
    key: bigint;
    slot: number;
    position: [number, number, number];
  };
  contributions: ReservedContribution[];
  released: boolean;
}

/** One independently replaceable subset/style input prepared for a render task. */
export interface GpuSceneContributionInput {
  presentationDomain?: GpuPresentationDomain;
  identity: string;
  mapTileKey: string;
  styleOrder: number;
  lod: number;
  snapGeometry?: (reference: GpuScenePickReference) => string;
  cloudRanges?:()=>readonly PointCloudSampleRange[];
  cloudPoint?:(lookup:PointCloudSampleLookup)=>Promise<[number,number,number]|undefined>;
  resolvePick?: GpuScenePickResolver;
  findPickReferences?: GpuScenePickFinder;
}

/** Stable source-row identity transported instead of eagerly formatted feature ids. */
export interface GpuScenePickReference {
  channelOrdinal: number;
  entryOrdinal: number;
  endpointRole: number;
}

/** A vertex carries its original coordinate even when the picked glyph is an offset label or tangent. */
export interface GpuVertexPick {
  vertexId: string;
  pointValues?: HoveredFeature["pointValues"];
  position: NonNullable<HoveredFeature["vertexPosition"]>;
}

/** Resolve one picked source row against the exact immutable subset which produced it. */
export type GpuScenePickResolver = (
  reference: GpuScenePickReference,
) => FeaturePickIdentity | readonly FeaturePickIdentity[] | GpuVertexPick | undefined;

/** Find source rows corresponding to one persisted semantic inspection target. */
export type GpuScenePickFinder = (
  targetFeatureId: string,
) => readonly GpuScenePickReference[];

const NO_RESOLVED_PICK: GpuScenePickResolver = () => undefined;
const NO_PICK_REFERENCES: GpuScenePickFinder = () => [];

/** Deck text datum retained outside the direct vector-buffer upload path. */
export interface GpuSceneLabel extends GpuLabelRecordView {
  presentationDomain?: GpuPresentationDomain;
  globalPickIndex: number | null;
  styleOrder: number;
}

/** A transient contribution replaces one accepted feature's text in this view. */
export interface GpuLabelReplacement {
  target: TileFeatureId;
  previewMapTileKey: string;
}

/** Small result returned after atomically installing a validated packet. */
export interface GpuSceneApplyResult {
  appliedContributions: number;
  labelsChanged: boolean;
  issues: GpuRuntimeIssueView[];
  resourceRequests: GpuRenderPacketView["resourceRequests"];
}

/** Renderer diagnostics whose cardinality is independent of source geometry. */
export interface GpuSceneSnapshot {
  generation: number;
  revision: number;
  materialCount: number;
  activeContributionCount: number;
  activeOriginCount: number;
  pickingHighWater: number;
  pickingFragmentation: number;
  zIndexHighWater: number;
  zIndexUpdateMs: number;
  lastContributionLookupRows: number;
  /** Distinct shared depth rows written at the last publication. */
  lastZIndexLookupRows: number;
  lookupUploadedBytes: number;
  lookupUploadCount: number;
  lookupGrowthCount: number;
  fatalPresentationFailures: number;
  labels: number;
  stores: GpuPrimitiveStoreSnapshot[];
}

/** One persistent primitive/material buffer consumed by the vector layer. */
export interface GpuSceneMaterialStore {
  presentationDomain?: GpuPresentationDomain;
  kind: number;
  flags: number;
  styleOrder: number;
  renderOrder: number;
  glowColor: [number, number, number, number];
  glowRadius: number;
  atlasPage: number;
  store: GpuPrimitiveStore;
}

/** Browser presentation ownership; packet/model formats remain unchanged. */
export type GpuPresentationDomain = "map" | "drawing";

/** One exact semantic scene object selected for a transient GPU mask. */
export interface GpuSceneInteractionPick {
  globalPickIndex: number;
  identityKey: string;
}

/** Semantic metadata associated with one Deck-compatible scene object index. */
interface ScenePickRecord {
  contributionIdentity: string;
  mapTileKey: string;
  featureIds: readonly FeaturePickIdentity[];
  vertexPosition?: HoveredFeature["vertexPosition"];
  pointValues?: HoveredFeature["pointValues"];

  /** Canonical target-map identities learned after an interacted foreign pick was located. */
  locatedTargets?: Map<string, TileFeatureId[]>;

  /** Exact persisted targets which resolve to this canonical merged scene row. */
  interactionAliases?: Set<string>;
}

interface OwnedPackedPick {
  installed: InstalledContribution;
  record: GpuPickRecordView;
}

type ScenePickIndices = number | Set<number>;

/** Coalesce independently dirtied one-texel rows into contiguous uploads. */
function coalesceLookupRows(
  rows: ReadonlyMap<number, Float32Array>,
): GpuLookupUpdate[] {
  const slots = [...rows.keys()].sort((left, right) => left - right);
  const updates: GpuLookupUpdate[] = [];
  for (let firstIndex = 0; firstIndex < slots.length; ) {
    let lastIndex = firstIndex;
    while (
      lastIndex + 1 < slots.length &&
      slots[lastIndex + 1] === slots[lastIndex] + 1
    ) {
      lastIndex += 1;
    }
    const values = new Float32Array((lastIndex - firstIndex + 1) * 4);
    for (let index = firstIndex; index <= lastIndex; ++index) {
      values.set(rows.get(slots[index])!, (index - firstIndex) * 4);
    }
    updates.push({ firstSlot: slots[firstIndex], values });
    firstIndex = lastIndex + 1;
  }
  return updates;
}

/**
 * Small CPU mirror for a float lookup texture addressed by compact scene slots.
 *
 * Origin, contribution, and exact-order tables are the only retained numeric
 * mirrors. Their size scales with active contributions/origins, never vertices.
 */
class FloatLookupTable {
  private capacitySlots = 0;
  private values = new Float32Array();
  private gpuTexture: Texture | null = null;
  private renderTexture: Texture | null = null;
  private readonly retiredTextures: Texture[] = [];
  private _revision = 0;
  private _uploadedBytes = 0;
  private _uploadCount = 0;
  private _growthCount = 0;

  /** Create a lazily allocated lookup with a fixed texel layout per scene slot. */
  constructor(
    private readonly device: Device,
    private readonly id: string,
    readonly texelsPerSlot: number,
    private readonly componentsPerTexel: 1 | 4 = 4,
  ) {}

  /** Replace one slot and upload only its tightly packed texels when possible. */
  set(slot: number, values: readonly number[]): void {
    if (values.length !== this.texelsPerSlot * this.componentsPerTexel) {
      throw new Error(`Lookup slot '${this.id}' has an invalid value count.`);
    }
    this.setRange(slot, values);
  }

  /** Replace contiguous slots with bounded row-wise texture uploads. */
  setRange(firstSlot: number, values: ArrayLike<number>): void {
    this.setRanges([{ firstSlot, values }]);
  }

  /** Validate a batch before its first potentially visible texture write. */
  validateRanges(updates: readonly GpuLookupUpdate[]): void {
    const valuesPerSlot = this.texelsPerSlot * this.componentsPerTexel;
    for (const { firstSlot, values } of updates) {
      if (!Number.isSafeInteger(firstSlot) || firstSlot < 0) {
        throw new Error(`Lookup range '${this.id}' has an invalid first slot.`);
      }
      if (values.length % valuesPerSlot !== 0) {
        throw new Error(
          `Lookup range '${this.id}' has an invalid value count.`,
        );
      }
      const slotCount = values.length / valuesPerSlot;
      if (!Number.isSafeInteger(firstSlot + slotCount)) {
        throw new Error(`Lookup range '${this.id}' exceeds its slot space.`);
      }
    }
  }

  /** Apply validated ranges directly, growing the allocation only when needed. */
  setRanges(updates: readonly GpuLookupUpdate[]): void {
    if (!updates.length) {
      return;
    }
    this.validateRanges(updates);
    const valuesPerSlot = this.texelsPerSlot * this.componentsPerTexel;
    let requiredSlots = this.capacitySlots;
    for (const { firstSlot, values } of updates) {
      requiredSlots = Math.max(requiredSlots, firstSlot + values.length / valuesPerSlot);
    }
    this.ensureCapacity(requiredSlots);

    // Updating the CPU mirror in submission order preserves overlapping writes.
    // Upload nearby spans together: luma and the browser both pay per call,
    // even for a single four-byte order address. Intervening texels stay intact.
    for (const { firstSlot, values } of updates) {
      this.values.set(values, firstSlot * valuesPerSlot);
    }
    const sorted = updates.length > 1
      ? [...updates].sort((a, b) => a.firstSlot - b.firstSlot)
      : updates;
    const maxGap = 64 / this.componentsPerTexel; // At most 256 extra bytes per join.
    let first = 0;
    let end = 0;
    for (const { firstSlot, values } of sorted) {
      if (!values.length) continue;
      const start = firstSlot * this.texelsPerSlot;
      if (end && start > end + maxGap) {
        this.uploadTexels(first, end);
        first = start;
      } else if (!end) {
        first = start;
      }
      end = Math.max(end, start + values.length / this.componentsPerTexel);
    }
    if (end) this.uploadTexels(first, end);
    this._revision += 1;
  }

  /** Send a contiguous interval in at most three writes: head, full rows, tail. */
  private uploadTexels(first: number, end: number): void {
    while (first < end) {
      const x = first % GPU_SCENE_LOOKUP_WIDTH;
      const width = Math.min(end - first, GPU_SCENE_LOOKUP_WIDTH - x);
      const height = width === GPU_SCENE_LOOKUP_WIDTH
        ? Math.floor((end - first) / GPU_SCENE_LOOKUP_WIDTH)
        : 1;
      const next = first + width * height;
      const data = this.values.subarray(first * this.componentsPerTexel, next * this.componentsPerTexel);
      this.gpuTexture!.writeData(data, {
        x, y: Math.floor(first / GPU_SCENE_LOOKUP_WIDTH), width, height,
      });
      this._uploadedBytes += data.byteLength;
      this._uploadCount += 1;
      first = next;
    }
  }

  /** Mark a recycled slot inactive while preserving the texture allocation. */
  clear(slot: number): void {
    if (slot >= this.capacitySlots) {
      return;
    }
    this.set(slot, new Array(this.texelsPerSlot * this.componentsPerTexel).fill(0));
  }

  /** Destroy the context-owned texture and all small CPU lookup state. */
  destroy(): void {
    const textures = new Set<Texture>();
    if (this.gpuTexture) {
      textures.add(this.gpuTexture);
    }
    if (this.renderTexture) {
      textures.add(this.renderTexture);
    }
    this.retiredTextures.forEach((texture) => textures.add(texture));
    textures.forEach((texture) => texture.destroy());
    this.gpuTexture = null;
    this.renderTexture = null;
    this.retiredTextures.length = 0;
    this.values = new Float32Array();
    this.capacitySlots = 0;
    this._uploadedBytes = 0;
    this._uploadCount = 0;
    this._growthCount = 0;
    this._revision += 1;
  }

  get texture(): Texture | null {
    return this.renderTexture;
  }

  get revision(): number {
    return this._revision;
  }

  /** Cumulative bytes accepted by texture uploads in this allocation lifetime. */
  get uploadedBytes(): number {
    return this._uploadedBytes;
  }

  /** Cumulative successful texture write calls in this allocation lifetime. */
  get uploadCount(): number {
    return this._uploadCount;
  }

  /** Number of geometrically amortized allocation growths. */
  get growthCount(): number {
    return this._growthCount;
  }

  /** Publish the latest staging allocation without invalidating the displayed one. */
  publish(): void {
    this.renderTexture = this.gpuTexture;
  }

  /** Destroy allocations after every model has rebound to the published lookup. */
  releaseRetiredTextures(): void {
    this.retiredTextures.forEach((texture) => texture.destroy());
    this.retiredTextures.length = 0;
  }

  /** Geometrically grow a two-dimensional table and upload its compact mirror. */
  private ensureCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.capacitySlots) {
      return;
    }
    const requiredTexels = requiredSlots * this.texelsPerSlot;
    let height = Math.max(1, this.gpuTexture?.height ?? 1);
    while (height * GPU_SCENE_LOOKUP_WIDTH < requiredTexels) {
      height *= 2;
    }
    const nextValues = new Float32Array(height * GPU_SCENE_LOOKUP_WIDTH * this.componentsPerTexel);
    nextValues.set(this.values);
    const nextTexture = this.device.createTexture({
      id: this.id,
      dimension: "2d",
      format: this.componentsPerTexel === 1 ? "r32float" : "rgba32float",
      width: GPU_SCENE_LOOKUP_WIDTH,
      height,
      usage: Texture.SAMPLE | Texture.COPY_DST,
      sampler: {
        minFilter: "nearest",
        magFilter: "nearest",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
      },
    });
    try {
      nextTexture.writeData(nextValues, {
        width: GPU_SCENE_LOOKUP_WIDTH,
        height,
      });
      this._uploadedBytes += nextValues.byteLength;
      this._uploadCount += 1;
      this._growthCount += 1;
    } catch (error) {
      nextTexture.destroy();
      throw error;
    }
    this.retireOrDestroy(this.gpuTexture);
    this.gpuTexture = nextTexture;
    this.values = nextValues;
    this.capacitySlots = Math.floor(
      (height * GPU_SCENE_LOOKUP_WIDTH) / this.texelsPerSlot,
    );
    this._revision += 1;
  }

  /** Keep only a texture visible to the current presentation alive until rebinding. */
  private retireOrDestroy(texture: Texture | null): void {
    if (!texture) {
      return;
    }
    if (texture === this.renderTexture) {
      this.retiredTextures.push(texture);
    } else {
      texture.destroy();
    }
  }
}

/**
 * Persistent per-view GPU scene shared by every ordinary styled mapget layer.
 *
 * It validates worker packets, performs bulk stream uploads, and atomically
 * replaces contribution ownership. It never walks primitive records or keeps
 * a CPU geometry mirror; only compact origin, picking, and text metadata stay
 * on the main thread.
 */
export class GpuScene {
  /** Per-view policy for generic vertex marks, applied equally to screen and pick passes. */
  showOccludedVertices = true;

  private static nextGeneration = 0;

  readonly generation = ++GpuScene.nextGeneration;
  private readonly storesByMaterial = new Map<bigint, GpuPrimitiveStore>();
  private readonly streamLayoutByMaterial = new Map<
    bigint,
    {
      kind: number;
      flags: number;
      styleOrder: number;
      presentationDomain: GpuPresentationDomain;
      renderOrder: number;
      stride: number;
      glowColor: [number, number, number, number];
      glowRadius: number;
      atlasPage: number;
    }
  >();
  private readonly originsByIdentity = new Map<string, OriginEntry>();
  private readonly originsByKey = new Map<bigint, OriginEntry>();
  private readonly contributionByIdentity = new Map<
    string,
    ContributionEntry
  >();
  private readonly contributionByKey = new Map<bigint, ContributionEntry>();
  private readonly originSlots = new GpuRangeAllocator();
  private readonly contributionSlots = new GpuRangeAllocator();
  private readonly pickingRanges = new GpuRangeAllocator();
  private readonly zIndexRanges = new GpuRangeAllocator();
  private readonly sceneOrder = new GpuSceneOrder();
  private readonly pendingContributionLookupRows = new Map<
    number,
    Float32Array
  >();
  private pickOwnerSlots = new Uint32Array();
  private readonly activeContributionBySlot = new Map<
    number,
    InstalledContribution
  >();
  // Only picks touched by interaction become JavaScript objects and strings.
  private readonly picks = new Map<number, ScenePickRecord>();
  private readonly pickIndicesByTileAndFeature = new Map<
    string,
    Map<string, ScenePickIndices>
  >();
  private readonly originLookup: FloatLookupTable;
  private readonly contributionLookup: FloatLookupTable;
  private readonly zIndexLookup: FloatLookupTable;
  private readonly orderAddressLookup: FloatLookupTable;
  private readonly stagedRenderByReservation = new WeakMap<
    GpuSceneRenderReservation,
    StagedRender
  >();
  private readonly presentationReleases: InstalledContribution[] = [];
  // Worker packets echo these opaque keys alongside the scene generation.
  // Tiles share an owner while it is retained. Reopening a retired identity
  // gets a fresh key, even if the allocator reuses its previous physical slot.
  private nextOwnerKey = 0n;
  private packetSequence = 0;
  private nextActivationToken = 0;
  private _revision = 0;
  private _presentationRevision = 0;
  private presentedMaterialFlags = 0;
  private labelCount = 0;
  private lastZIndexUpdateMs = 0;
  private lastContributionLookupRows = 0;
  private lastZIndexLookupRows = 0;
  private fatalPresentationFailures = 0;
  private poisoned = false;
  private destroyed = false;

  /** Own all persistent vector buffers and semantic lookup tables for one view. */
  constructor(
    private readonly device: Device,
    private readonly requestRedraw: (reason: string) => void,
    private readonly reportFatalError: (error: unknown) => void = () => {},
  ) {
    this.originLookup = new FloatLookupTable(
      device,
      "erdblick-gpu-origin-table",
      2,
    );
    this.contributionLookup = new FloatLookupTable(
      device,
      "erdblick-gpu-contribution-table",
      1,
    );
    this.orderAddressLookup = new FloatLookupTable(
      device, "erdblick-gpu-order-addresses", 1, 1,
    );
    this.zIndexLookup = new FloatLookupTable(
      device,
      "erdblick-gpu-z-index-table",
      1,
    );
  }

  /**
   * Reserve one stable origin and isolated revision slots before worker dispatch.
   * The revisions make superseded packets rejectable before any GPU upload.
   */
  prepareRender(
    originIdentity: string,
    originPosition: [number, number, number] | null,
    inputs: readonly GpuSceneContributionInput[],
  ): GpuSceneRenderReservation {
    this.ensureAlive();
    if (inputs.length !== 1) {
      throw new Error(
        "A GPU render reservation must own exactly one contribution.",
      );
    }
    if (
      inputs.some(
        (input) =>
          !Number.isSafeInteger(input.styleOrder) ||
          input.styleOrder < 0 ||
          input.styleOrder > 0xffff_ffff,
      )
    ) {
      throw new Error("GPU scene style order is outside its uint32 range.");
    }
    if (
      inputs.some(
        (input) =>
          !Number.isFinite(input.lod) || input.lod < 0 || input.lod > 7,
      )
    ) {
      throw new Error("GPU scene LOD is outside its 0..7 range.");
    }
    const origin = this.reserveOrigin(originIdentity, originPosition);
    origin.inFlightReferences += 1;
    const contributions: ReservedContribution[] = [];
    const previousStates: Array<{
      entry: ContributionEntry;
      nextRevision: number;
      expectedRevision: number;
      desired: boolean;
    }> = [];
    try {
      for (const input of inputs) {
        const entry = this.reserveContribution(input.identity);
        let slotRange: GpuRecordRange | null = null;
        let activationToken: number;
        try {
          slotRange = this.contributionSlots.allocate(1);
          activationToken = this.allocateActivationToken();
        } catch (error) {
          if (slotRange) {
            this.contributionSlots.release(slotRange);
          }
          this.releaseContributionIfUnused(entry);
          throw error;
        }
        const slot = slotRange.firstRecord;
        previousStates.push({
          entry,
          nextRevision: entry.nextRevision,
          expectedRevision: entry.expectedRevision,
          desired: entry.desired,
        });
        entry.inFlightReferences += 1;
        entry.desired = true;
        this.setContributionLod(input.identity, input.lod);
        entry.expectedRevision = ++entry.nextRevision;
        contributions.push({
          identity: entry.identity,
          key: entry.key,
          slot,
          activationToken,
          revision: entry.expectedRevision,
          mapTileKey: input.mapTileKey,
          styleOrder: input.styleOrder,
          presentationDomain: input.presentationDomain ?? "map",
          snapGeometry: input.snapGeometry,cloudRanges:input.cloudRanges,cloudPoint:input.cloudPoint,
          resolvePick: input.resolvePick ?? NO_RESOLVED_PICK,
          findPickReferences: input.findPickReferences ?? NO_PICK_REFERENCES,
          installed: false,
        });
      }
    } catch (error) {
      for (let index = 0; index < contributions.length; ++index) {
        const reserved = contributions[index];
        const previous = previousStates[index];
        this.contributionSlots.release({
          firstRecord: reserved.slot,
          recordCount: 1,
        });
        previous.entry.inFlightReferences = Math.max(
          0,
          previous.entry.inFlightReferences - 1,
        );
        previous.entry.nextRevision = previous.nextRevision;
        previous.entry.expectedRevision = previous.expectedRevision;
        previous.entry.desired = previous.desired;
        this.releaseContributionIfUnused(previous.entry);
      }
      origin.inFlightReferences = Math.max(0, origin.inFlightReferences - 1);
      this.releaseOriginIfUnused(origin);
      throw error;
    }
    return {
      sceneGeneration: this.generation,
      packetSequence: ++this.packetSequence,
      origin: {
        identity: origin.identity,
        key: origin.key,
        slot: origin.slot,
        position: origin.position,
      },
      contributions,
      released: false,
    };
  }

  /**
   * Resolve a native-selected geometry anchor before the first packet is
   * admitted. Only an uninstalled placeholder origin may change; subsequent
   * revisions must reproduce the same physical coordinate exactly.
   */
  resolveRenderOrigin(
    reservation: GpuSceneRenderReservation,
    position: [number, number, number],
  ): void {
    this.ensureAlive();
    if (!this.accepts(reservation) || reservation.released) {
      throw new Error("Cannot resolve an inactive GPU render origin.");
    }
    if (this.stagedRenderByReservation.has(reservation)) {
      throw new Error("GPU render origin was resolved after packet admission.");
    }
    if (position.some(value => !Number.isFinite(value))) {
      throw new Error("GPU render origin contains a non-finite coordinate.");
    }
    const entry = this.originsByIdentity.get(reservation.origin.identity);
    if (!entry || entry.key !== reservation.origin.key ||
      entry.slot !== reservation.origin.slot) {
      throw new Error("GPU render origin reservation is no longer current.");
    }
    if (entry.resolved &&
      entry.position.every((value, index) => value === position[index])) {
      reservation.origin.position = [...position];
      return;
    }
    if (entry.resolved || entry.activeReferences > 0) {
      throw new Error("A resolved GPU origin identity changed coordinates.");
    }
    this.updateOriginPosition(entry, position);
    reservation.origin.position = [...position];
  }

  /**
   * Stage one bounded packet fragment and atomically publish its revision only
   * after the explicit final fragment supplies complete semantic metadata.
   */
  applyPacket(
    bytes: Uint8Array,
    reservation: GpuSceneRenderReservation,
  ): GpuSceneApplyResult | null {
    this.ensureAlive();
    const packet = new GpuRenderPacketView(bytes);
    this.validatePacketContext(packet, reservation);
    let staged = this.stagedRenderByReservation.get(reservation);
    if (!staged) {
      if (packet.fragmentIndex !== 0) {
        throw new Error("GPU render revision starts with a nonzero fragment.");
      }
      staged = {
        fragmentCount: packet.fragmentCount,
        nextFragmentIndex: 0,
        seenContributionKeys: new Set<bigint>(),
        contributions: new Map<bigint, StagedContribution>(),
        issues: [],
        resourceRequests: [],
      };
      this.stagedRenderByReservation.set(reservation, staged);
    }
    if (
      packet.fragmentCount !== staged.fragmentCount ||
      packet.fragmentIndex !== staged.nextFragmentIndex
    ) {
      this.abortStagedRender(reservation, staged);
      throw new Error(
        "GPU render packet fragments are missing or out of order.",
      );
    }
    const reservedByKey = new Map(
      reservation.contributions.map((item) => [item.key, item]),
    );
    try {
      for (
        let contributionIndex = 0;
        contributionIndex < packet.contributions.length;
        ++contributionIndex
      ) {
        const descriptor = packet.contributions[contributionIndex];
        const reserved = reservedByKey.get(descriptor.key);
        const entry = this.contributionByKey.get(descriptor.key);
        if (
          !reserved ||
          !entry ||
          descriptor.slot !== reserved.slot ||
          descriptor.activationToken !== reserved.activationToken ||
          descriptor.revision !== reserved.revision
        ) {
          throw new Error(
            "GPU packet contribution does not match its reservation.",
          );
        }
        staged.seenContributionKeys.add(descriptor.key);
        if (!entry.desired || entry.expectedRevision !== descriptor.revision) {
          continue;
        }
        let item = staged.contributions.get(descriptor.key);
        if (!item) {
          const origin = this.originsByKey.get(packet.origin.key);
          if (!origin) {
            throw new Error(
              "GPU packet references an origin which is no longer reserved.",
            );
          }
          if (!origin.resolved) {
            throw new Error(
              "GPU packet references an unresolved geometry origin.",
            );
          }
          item = {
            entry,
            reserved,
            installed: {
              identity: entry.identity,
              revision: descriptor.revision,
              contributionSlot: descriptor.slot,
              activationToken: descriptor.activationToken,
              mapTileKey: reserved.mapTileKey,
              styleOrder: reserved.styleOrder,
              presentationDomain: reserved.presentationDomain,
              lod: entry.lod,
              origin,
              spans: [],
              pickingRange: null,
              zIndexRange: null,
              zIndices: [],
              labels: [],
              pickTables: [],
              resolvedPickIndices: [],
              snapGeometry: reserved.snapGeometry,cloudRanges:reserved.cloudRanges,cloudPoint:reserved.cloudPoint,
              resolvePick: reserved.resolvePick,
              findPickReferences: reserved.findPickReferences,
            },
            totalPickCount: descriptor.totalPickCount,
            pickCount: 0,
            labels: [],
          };
          staged.contributions.set(descriptor.key, item);
        } else if (item.totalPickCount !== descriptor.totalPickCount) {
          throw new Error(
            "GPU render fragments disagree about their picking cardinality.",
          );
        }
        for (const span of descriptor.spans) {
          const stream = packet.streams[span.streamIndex];
          const store = this.storeFor(stream, reserved.styleOrder, reserved.presentationDomain);
          const previousBufferRevision = store.bufferRevision;
          const range = store.allocate(span.recordCount);
          if (store.bufferRevision !== previousBufferRevision) {
            // Growing a shared store replaces its luma buffer before this
            // fragment becomes active. Advance the presentation generation so
            // existing models rebind on the next draw; activation remains
            // guarded by the contribution token until the final fragment.
            this._revision += 1;
            this.requestRedraw("GPU material buffer replaced");
          }
          const sourceFirstRecord=item.installed.spans.filter(span=>span.store===store).reduce((sum,span)=>sum+span.range.recordCount,0);
          item.installed.spans.push({store,range,sourceFirstRecord,sourceMaterialKey:stream.materialKey.toString()});
          const firstByte = span.firstRecord * stream.recordStride;
          store.write(
            range,
            stream.records.subarray(
              firstByte,
              firstByte + span.recordCount * stream.recordStride,
            ),
          );
        }
        if (descriptor.zIndices.length) {
          if (
            item.installed.zIndices.length &&
            (item.installed.zIndices.length !== descriptor.zIndices.length ||
              item.installed.zIndices.some(
                (entry, index) =>
                  entry.value !== descriptor.zIndices[index].value ||
                  entry.tieBreaker !== descriptor.zIndices[index].tieBreaker ||
                  entry.semanticGroup !==
                    descriptor.zIndices[index].semanticGroup,
              ))
          ) {
            throw new Error(
              "GPU render fragments disagree about z-index data.",
            );
          }
          item.installed.zIndices = [...descriptor.zIndices];
        }
        if (descriptor.pickCount > 0) {
          const picks = packet.picks.retainRange(
            descriptor.firstPick,
            descriptor.pickCount,
          );
          if (picks.firstLocalPickIndex !== item.pickCount) {
            throw new Error(
              "GPU render fragments contain a picking gap or overlap.",
            );
          }
          item.installed.pickTables.push(picks);
          item.pickCount += picks.count;
        }
        for (
          let index = descriptor.firstLabel;
          index < descriptor.firstLabel + descriptor.labelCount;
          ++index
        ) {
          item.labels.push(packet.labels[index]);
        }
      }
      staged.issues.push(...packet.issues);
      staged.resourceRequests.push(...packet.resourceRequests);
      staged.nextFragmentIndex += 1;
      if (!packet.revisionComplete) {
        return null;
      }
      if (
        staged.nextFragmentIndex !== staged.fragmentCount ||
        reservation.contributions.some(
          (item) => !staged.seenContributionKeys.has(item.key),
        )
      ) {
        throw new Error(
          "GPU render revision completed without every reserved contribution.",
        );
      }

      for (const [key, item] of staged.contributions) {
        if (
          !item.entry.desired ||
          item.entry.expectedRevision !== item.installed.revision
        ) {
          this.discardStaged(item.installed);
          staged.contributions.delete(key);
        }
      }
      const ready = [...staged.contributions.values()];
      for (const item of ready) {
        if (item.pickCount !== item.totalPickCount) {
          throw new Error(
            "GPU render revision completed with incomplete picking metadata.",
          );
        }
        item.installed.pickingRange =
          item.totalPickCount > 0
            ? this.allocatePickingRange(item.totalPickCount)
            : null;
        item.installed.zIndexRange = item.installed.zIndices.length
          ? this.zIndexRanges.allocate(item.installed.zIndices.length)
          : null;
        item.installed.labels = item.labels.map((label) => ({
          ...label,
          styleOrder: item.reserved.styleOrder,
          presentationDomain: item.reserved.presentationDomain,
          globalPickIndex:
            item.installed.pickingRange &&
            label.localPickIndex < item.installed.pickingRange.recordCount
              ? item.installed.pickingRange.firstRecord + label.localPickIndex
              : null,
        }));
      }
      let labelsChanged = false;
      for (const item of ready) {
        item.installed.lod = item.entry.lod;
        // Take the new references first. Identical orders survive a tile refresh
        // even when that tile was their only owner.
        if (item.installed.zIndexRange) {
          this.sceneOrder.add(item.installed.zIndexRange.firstRecord, item.installed.zIndices, item.installed.presentationDomain);
        }
        const previous = item.entry.active;
        if (previous) {
          // Keep the predecessor active until the same publication that raises
          // the model's draw bound to include its replacement. Clearing this
          // slot during admission would create a tile-shaped hole in unrelated
          // Deck frames that still draw the previous buffer generation.
          this.presentationReleases.push(previous);
          if (previous.zIndexRange) {
            this.sceneOrder.remove(previous.zIndexRange.firstRecord);
          }
          this.queueContributionLookupClear(previous.contributionSlot);
        }
        this.queueContributionLookupUpdate(item.installed);
        item.reserved.installed = true;
        item.entry.active = item.installed;
        this.publishPickOwner(item.installed);
        item.installed.origin.activeReferences += 1;
        this.labelCount += item.installed.labels.length;
        if (previous) {
          labelsChanged ||=
            previous.labels.length > 0 || item.installed.labels.length > 0;
        } else {
          labelsChanged ||= item.installed.labels.length > 0;
        }
      }
      this.stagedRenderByReservation.delete(reservation);
      if (ready.length) {
        this.pruneEmptyStores();
        this._revision += 1;
        this.requestRedraw("GPU scene revision installed");
      }
      return {
        appliedContributions: ready.length,
        labelsChanged,
        issues: staged.issues,
        resourceRequests: staged.resourceRequests,
      };
    } catch (error) {
      this.abortStagedRender(reservation, staged);
      throw error;
    }
  }

  /** Test whether an asynchronous worker result still belongs to this scene. */
  accepts(reservation: GpuSceneRenderReservation): boolean {
    return (
      !this.destroyed &&
      !this.poisoned &&
      !reservation.released &&
      reservation.sceneGeneration === this.generation
    );
  }

  /** Release in-flight slot references after success, staleness, or failure. */
  finishRender(reservation: GpuSceneRenderReservation): void {
    if (reservation.released) {
      return;
    }
    const staged = this.stagedRenderByReservation.get(reservation);
    if (staged) {
      this.abortStagedRender(reservation, staged);
    }
    reservation.released = true;
    const origin = this.originsByKey.get(reservation.origin.key);
    if (origin) {
      origin.inFlightReferences = Math.max(0, origin.inFlightReferences - 1);
      this.releaseOriginIfUnused(origin);
    }
    for (const reserved of reservation.contributions) {
      if (!reserved.installed) {
        if (!this.poisoned) {
          this.contributionLookup.clear(reserved.slot);
        }
        this.contributionSlots.release({
          firstRecord: reserved.slot,
          recordCount: 1,
        });
      }
      const entry = this.contributionByKey.get(reserved.key);
      if (!entry) {
        continue;
      }
      entry.inFlightReferences = Math.max(0, entry.inFlightReferences - 1);
      this.releaseContributionIfUnused(entry);
    }
  }

  /**
   * Remove one producer's active ranges while allowing an in-flight task to
   * retire safely, and report whether the shared text snapshot changed.
   */
  removeContribution(identity: string): boolean {
    return this.removeContributions([identity]);
  }

  /** Remove many producers as one store-prune, revision, and redraw transaction. */
  removeContributions(identities: Iterable<string>): boolean {
    this.ensureAlive();
    let labelsChanged = false;
    let sceneChanged = false;
    for (const identity of new Set(identities)) {
      const entry = this.contributionByIdentity.get(identity);
      if (!entry) {
        continue;
      }
      entry.desired = false;
      entry.expectedRevision = ++entry.nextRevision;
      if (entry.active) {
        labelsChanged ||= entry.active.labels.length > 0;
        this.presentationReleases.push(entry.active);
        if (entry.active.zIndexRange) {
          this.sceneOrder.remove(entry.active.zIndexRange.firstRecord);
        }
        this.queueContributionLookupClear(entry.active.contributionSlot);
        entry.active = null;
        sceneChanged = true;
      }
      this.releaseContributionIfUnused(entry);
    }
    if (sceneChanged) {
      this.pruneEmptyStores();
      this._revision += 1;
      this.requestRedraw("GPU scene contributions removed");
    }
    return labelsChanged;
  }

  /** Change one active producer's GPU and label LOD without regenerating geometry. */
  setContributionLod(identity: string, lod: number): boolean {
    this.ensureAlive();
    if (!Number.isFinite(lod) || lod < 0 || lod > 7) {
      throw new Error("GPU scene LOD is outside its 0..7 range.");
    }
    const entry = this.contributionByIdentity.get(identity);
    if (!entry || entry.lod === lod) {
      return false;
    }
    entry.lod = lod;
    if (!entry.active) {
      return false;
    }
    entry.active.lod = lod;
    this.queueContributionLookupUpdate(entry.active);
    this._revision += 1;
    this.requestRedraw("GPU contribution LOD changed");
    return true;
  }

  /** Resolve one Deck scene index into exact feature/validity/relation targets. */
  resolvePick(globalPickIndex: number): FeaturePickTarget[] {
    if (!Number.isInteger(globalPickIndex) || globalPickIndex < 0) {
      return [];
    }
    const selected = this.scenePick(globalPickIndex);
    if (!selected) {
      return [];
    }
    return selected.featureIds.map(identity => typeof identity === "string"
      ? {mapTileKey: selected.mapTileKey, featureId: identity, ...(selected.vertexPosition && {vertexPosition: selected.vertexPosition, pointValues: selected.pointValues})}
      : {mapTileKey: selected.mapTileKey, ...identity});
  }

  /** Attach target-map aliases only after locate succeeds; no schema lookup runs inside GPU picking. */
  rememberLocatedPick(pick: FeaturePickTarget, targets: TileFeatureId[]): void {
    if (!pick.featureReference) return;
    const key = featurePickIdentityKey(pick);
    for (const [index, selected] of this.picks) {
      if (selected.mapTileKey !== pick.mapTileKey || !selected.featureIds.some(identity =>
        typeof identity !== "string" && featurePickIdentityKey(identity) === key)) continue;
      const located = selected.locatedTargets ??= new Map<string, TileFeatureId[]>();
      const previous = located.get(key) ?? [];
      if (previous.length === targets.length && previous.every((value, i) =>
        value.mapTileKey === targets[i].mapTileKey && value.featureId === targets[i].featureId)) continue;
      located.set(key, targets);
      // Several group members can resolve to the same target. Replacing one
      // member's location must not remove an alias retained by another member.
      for (const retired of previous) {
        const local = selected.mapTileKey === retired.mapTileKey &&
          (selected.featureIds.includes(retired.featureId) || selected.interactionAliases?.has(retired.featureId));
        const retained = [...located.values()].some(group => group.some(value =>
          value.mapTileKey === retired.mapTileKey && value.featureId === retired.featureId));
        if (!local && !retained) this.removePickIndex(retired.mapTileKey, retired.featureId, index);
      }
      for (const target of targets)
        this.addPickIndex(target.mapTileKey, target.featureId, index);
    }
  }

  /** Original subset geometry from the still-installed owner; no requests or stylized offsets. */
  snapGeometry(globalPickIndex: number): string {
    const owned = this.ownedSnapPick(globalPickIndex);
    return owned?.installed.snapGeometry?.(owned.record) ?? '{"parts":[],"surface":false,"surfaceHasHeight":false}';
  }

  /** Small material windows for a second, sample-ordinal pick pass. */
  cloudSampleStores(globalPickIndex:number):{key:bigint;first:number;end:number}[]{
    const owned=this.ownedSnapPick(globalPickIndex);if(!owned)return [];
    const ranges=owned.installed.cloudRanges?.().filter(range=>range.channelOrdinal===owned.record.channelOrdinal&&range.entryOrdinal===owned.record.entryOrdinal&&range.endpointRole===owned.record.endpointRole)??[];
    const stores=new Map<bigint,{key:bigint;first:number;end:number}>();
    for(const span of owned.installed.spans){
      if(!ranges.some(range=>range.materialKey===span.sourceMaterialKey&&range.firstRecord<span.sourceFirstRecord+span.range.recordCount&&range.firstRecord+range.recordCount>span.sourceFirstRecord))continue;
      const key=span.store.materialKey,previous=stores.get(key),first=span.range.firstRecord,end=first+span.range.recordCount;
      stores.set(key,{key,first:Math.min(previous?.first??first,first),end:Math.max(previous?.end??end,end)});
    }
    return [...stores.values()];
  }

  /** Resolve one GPU ordinal against the still-installed contribution and source generation. */
  async cloudSample(
    globalPickIndex: number,
    materialKey: bigint,
    record: number
  ): Promise<[number, number, number] | undefined> {
    const owned = this.ownedSnapPick(globalPickIndex);
    if (!owned) return undefined;
    const span = owned.installed.spans.find(
      span =>
        span.store.materialKey === materialKey &&
        record >= span.range.firstRecord &&
        record < span.range.firstRecord + span.range.recordCount
    );
    if (!span) return undefined;
    const sourceRecord = span.sourceFirstRecord + record - span.range.firstRecord;
    const range = owned.installed
      .cloudRanges?.()
      .find(
        range =>
          range.materialKey === span.sourceMaterialKey &&
          range.channelOrdinal === owned.record.channelOrdinal &&
          range.entryOrdinal === owned.record.entryOrdinal &&
          range.endpointRole === owned.record.endpointRole &&
          sourceRecord >= range.firstRecord &&
          sourceRecord < range.firstRecord + range.recordCount
      );
    if (!range) return undefined;
    const position = await owned.installed.cloudPoint?.({
      ...range,
      ordinal: sourceRecord - range.firstRecord
    });
    return this.ownedSnapPick(globalPickIndex)?.installed === owned.installed ? position : undefined;
  }

  /**
   * Key snap geometry by immutable publication identity so it survives unrelated preview updates.
   */
  snapGeometryOwner(globalPickIndex: number): object | undefined {
    return this.ownedSnapPick(globalPickIndex)?.installed;
  }

  /** Retired buffers can outlive their logical source until the next GPU publication. */
  private ownedSnapPick(index: number): OwnedPackedPick | undefined {
    const owned=this.ownedPackedPick(index);
    return owned && this.contributionByIdentity.get(owned.installed.identity)?.active===owned.installed ? owned : undefined;
  }

  /** Return the authored z-index and fixed primitive pass of one rendered pick. */
  pickOrder(
    globalPickIndex: number,
  ): { zIndex: number; primitiveOrder: number; styleOrder: number; presentationOrder?: number } | undefined {
    const owned = this.ownedPackedPick(globalPickIndex);
    if (!owned) {
      return undefined;
    }
    const { installed, record } = owned;
    if (
      record.presentationPrimitiveOrder === 0 ||
      record.presentationZIndexSlot === 0xffff_ffff
    ) {
      return undefined;
    }
    const zIndex = installed.zIndices[record.presentationZIndexSlot]?.value;
    if (zIndex === undefined) {
      return undefined;
    }
    return {
      zIndex: Number.isFinite(zIndex) ? (zIndex === 0 ? 0 : zIndex) : 0,
      primitiveOrder: record.presentationPrimitiveOrder,
      styleOrder: installed.styleOrder,
      ...(installed.presentationDomain === "drawing" ? {presentationOrder: 1} : {}),
    };
  }

  /** Test whether selected contributions already retain an exact local target. */
  hasInteractionTarget(
    contributionIdentities: ReadonlySet<string>,
    target: TileFeatureId,
  ): boolean {
    let indices = this.pickIndicesByTileAndFeature
      .get(target.mapTileKey)
      ?.get(target.featureId);
    if (
      indices === undefined ||
      !this.pickIndicesIncludeContribution(indices, contributionIdentities)
    ) {
      this.findInteractionTarget(contributionIdentities, target);
      indices = this.pickIndicesByTileAndFeature
        .get(target.mapTileKey)
        ?.get(target.featureId);
    }
    return (
      indices !== undefined &&
      this.pickIndicesIncludeContribution(indices, contributionIdentities)
    );
  }

  /** Resolve sparse overlay targets and collect the materials that could draw them. */
  interactionPicks(
    contributionIdentities: ReadonlySet<string>,
    targets: readonly TileFeatureId[],
    materialKeys?: Set<bigint>,
  ): GpuSceneInteractionPick[] {
    const result = new Map<number, GpuSceneInteractionPick>();
    for (const target of targets) {
      // A pointer pick may already have indexed one marker. A separate style
      // channel or contribution can draw another marker or label for it.
      this.findInteractionTarget(contributionIdentities, target);
      const indices = this.pickIndicesByTileAndFeature
        .get(target.mapTileKey)
        ?.get(target.featureId);
      if (indices === undefined) {
        continue;
      }
      for (const globalPickIndex of this.pickIndices(indices)) {
        const selected = this.currentContributionPick(
          globalPickIndex,
          contributionIdentities,
          materialKeys,
        );
        if (!selected) {
          continue;
        }
        result.set(globalPickIndex, {
          globalPickIndex,
          identityKey: this.pickIdentityKey(selected, globalPickIndex),
        });
      }
    }
    return [...result.values()];
  }

  /** Decode and cache one Deck-selected record while leaving all peers packed. */
  private scenePick(globalPickIndex: number): ScenePickRecord | undefined {
    const cached = this.picks.get(globalPickIndex);
    if (cached) {
      return cached;
    }
    const ownedPick = this.ownedPackedPick(globalPickIndex);
    if (!ownedPick) {
      return undefined;
    }
    const { installed, record } = ownedPick;
    return this.cacheScenePick(
      globalPickIndex,
      installed,
      installed.resolvePick(record),
    );
  }

  /** Resolve one scene-global index to its contribution-owned packed tuple. */
  private ownedPackedPick(
    globalPickIndex: number,
  ): OwnedPackedPick | undefined {
    if (!Number.isInteger(globalPickIndex) || globalPickIndex < 0) {
      return undefined;
    }
    const encodedSlot = this.pickOwnerSlots[globalPickIndex] ?? 0;
    if (encodedSlot === 0) {
      return undefined;
    }
    const installed = this.activeContributionBySlot.get(encodedSlot - 1);
    const range = installed?.pickingRange;
    if (
      !installed ||
      !range ||
      globalPickIndex < range.firstRecord ||
      globalPickIndex >= range.firstRecord + range.recordCount
    ) {
      return undefined;
    }
    return {
      installed,
      record: this.packedPick(installed, globalPickIndex - range.firstRecord),
    };
  }

  /** Find one local record across the fragment sequence and decode only it. */
  private packedPick(
    installed: InstalledContribution,
    localPickIndex: number,
  ): GpuPickRecordView {
    for (const table of installed.pickTables) {
      const first = table.firstLocalPickIndex;
      if (localPickIndex >= first && localPickIndex < first + table.count) {
        return table.record(localPickIndex - first);
      }
    }
    throw new Error("GPU scene pick metadata is incomplete.");
  }

  /** Publish one decoded semantic result and its sparse reverse target index. */
  private cacheScenePick(
    globalPickIndex: number,
    installed: InstalledContribution,
    resolved: ReturnType<GpuScenePickResolver>,
  ): ScenePickRecord | undefined {
    let vertexPosition: HoveredFeature["vertexPosition"];
    let pointValues: HoveredFeature["pointValues"];
    if (typeof resolved === "object" && "vertexId" in resolved) {
      vertexPosition = resolved.position;
      pointValues = resolved.pointValues;
      resolved = resolved.vertexId;
    }
    const featureIds = resolved;
    if (featureIds === undefined || featureIds === "") {
      return undefined;
    }
    const identities: readonly FeaturePickIdentity[] = Array.isArray(featureIds)
      ? featureIds : [featureIds as FeaturePickIdentity];
    if (identities.length === 0) return undefined;
    const selected: ScenePickRecord = {
      contributionIdentity: installed.identity,
      mapTileKey: installed.mapTileKey,
      featureIds: [...new Map(identities.map(identity => [featurePickIdentityKey(identity), identity])).values()],
      ...(vertexPosition && {vertexPosition, pointValues}),
    };
    this.picks.set(globalPickIndex, selected);
    installed.resolvedPickIndices.push(globalPickIndex);
    for (const featureId of selected.featureIds) {
      if (typeof featureId === "string")
        this.addPickIndex(selected.mapTileKey, featureId, globalPickIndex);
    }
    return selected;
  }

  /**
   * Resolve all matching pick references once per target and installed revision.
   * A replacement contribution starts with its own empty lookup cache, even if it
   * uses the same tile identity. Unrequested rows keep their packed representation.
   */
  private findInteractionTarget(
    contributionIdentities: ReadonlySet<string>,
    target: TileFeatureId,
  ): void {
    for (const identity of contributionIdentities) {
      const installed = this.contributionByIdentity.get(identity)?.active;
      const range = installed?.pickingRange;
      if (!installed || !range || installed.mapTileKey !== target.mapTileKey ||
          installed.indexedInteractionTargets?.has(target.featureId)) {
        continue;
      }
      for (const reference of installed.findPickReferences(target.featureId)) {
        for (const table of installed.pickTables) {
          for (const record of table.matchingRecords(reference)) {
            this.indexInteractionPick(installed, range.firstRecord + record.localPickIndex, record, target.featureId);
          }
        }
      }
      (installed.indexedInteractionTargets ??= new Set()).add(target.featureId);
    }
  }

  /** Index a rendered primitive under its canonical identity and any matched relation endpoint. */
  private indexInteractionPick(
    installed: InstalledContribution,
    globalPickIndex: number,
    record: GpuPickRecordView,
    targetFeatureId: string,
  ): void {
    // A source row can match the filter and still draw nothing. Only emitted
    // primitives, labels and glTF proxies can contribute a highlight.
    if (record.presentationPrimitiveOrder === 0 && !record.hasNonVectorPresentation) {
      return;
    }
    const selected = this.picks.get(globalPickIndex) ??
      this.cacheScenePick(globalPickIndex, installed, installed.resolvePick(record));
    if (selected && !selected.featureIds.includes(targetFeatureId) && !selected.interactionAliases?.has(targetFeatureId)) {
      (selected.interactionAliases ??= new Set()).add(targetFeatureId);
      this.addPickIndex(selected.mapTileKey, targetFeatureId, globalPickIndex);
    }
  }

  private readonly labelExclusions = new WeakMap<InstalledContribution, {featureId: string; indices: Set<number>}>();

  /** Resolve one replacement per accepted contribution, never once per pointer/preview revision. */
  private excludedLabels(active: InstalledContribution, target: TileFeatureId): Set<number> {
    let cached = this.labelExclusions.get(active);
    if (cached?.featureId !== target.featureId) {
      const indices = new Set<number>();
      // Resolve decorations through attribute-validity picks. Decode accepted labels once and reuse
      // the set across preview revisions.
      for (const label of active.labels) {
        const index = label.globalPickIndex;
        if (index !== null && this.scenePick(index)?.featureIds.some(id =>
          typeof id === 'string' && stripFeatureInspectionTarget(id) === target.featureId)) indices.add(index);
      }
      cached = {featureId: target.featureId, indices};
      this.labelExclusions.set(active, cached);
    }
    return cached.indices;
  }

  /** One snapshot replaces accepted text only while its preview is actually admitted. */
    labels(domain?: GpuPresentationDomain, replacement?: GpuLabelReplacement): GpuSceneLabel[] {
        const result: GpuSceneLabel[] = [];
        const replacing = replacement && [...this.contributionByIdentity.values()].some(entry =>
            entry.active?.mapTileKey === replacement.previewMapTileKey && (!domain || entry.active.presentationDomain === domain));
        for (const entry of this.contributionByIdentity.values()) {
            const active = entry.active;
            if (active && (!domain || active.presentationDomain === domain)) {
                const excluded = replacing && active.mapTileKey === replacement.target.mapTileKey
                    ? this.excludedLabels(active, replacement.target) : undefined;
                result.push(
                    ...active.labels.filter(
                        (label) => label.minLod <= Math.ceil(active.lod) && !excluded?.has(label.globalPickIndex ?? -1),
                    ),
                );
            }
    }
    return result;
  }

  /** Destroy every graphics resource owned by this scene generation. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.presentedMaterialFlags = 0;
    for (const store of this.storesByMaterial.values()) {
      store.destroy();
    }
    this.storesByMaterial.clear();
    this.originLookup.destroy();
    this.contributionLookup.destroy();
    this.zIndexLookup.destroy();
    this.orderAddressLookup.destroy();
    this.sceneOrder.clear();
    this.originsByIdentity.clear();
    this.originsByKey.clear();
    this.contributionByIdentity.clear();
    this.contributionByKey.clear();
    this.pendingContributionLookupRows.clear();
    this.activeContributionBySlot.clear();
    this.presentationReleases.length = 0;
    this.pickOwnerSlots = new Uint32Array();
    this.pickIndicesByTileAndFeature.clear();
    this.picks.clear();
  }

  get revision(): number {
    return this._revision;
  }

  /** Revision of the material-buffer generation currently visible to Deck models. */
  get presentationRevision(): number {
    return this._presentationRevision;
  }

  /**
   * An overlay can contribute a visible or pickable pixel only if its support
   * surface is also drawn. Keep this in step with the published buffer bounds
   * so every screen and picking pass can answer it without walking the tiles.
   */
  get hasSemanticOverlays(): boolean {
    const pair = GpuMaterialFlag.SemanticSupport | GpuMaterialFlag.SemanticOverlay;
    return (this.presentedMaterialFlags & pair) === pair;
  }

  /** Publish admitted material buffers as one coherent model-visible scene revision. */
  publishPresentation(): boolean {
    if (this.poisoned) {
      return false;
    }
    this.ensureAlive();
    if (this._presentationRevision === this._revision) {
      return false;
    }
    try {
      this.updateSceneOrderLookups();
      for (const installed of this.presentationReleases) {
        this.releaseInstalled(installed);
      }
      this.presentationReleases.length = 0;
      let flags = 0;
      for (const [key, store] of this.storesByMaterial) {
        store.publish();
        if (store.presentedHighWaterRecord > 0) {
          flags |= this.streamLayoutByMaterial.get(key)!.flags;
        }
      }
      this.originLookup.publish();
      this.contributionLookup.publish();
      this.zIndexLookup.publish();
      this.orderAddressLookup.publish();
      this.presentedMaterialFlags = flags;
      this._presentationRevision = this._revision;
      return true;
    } catch (error) {
      this.poison(error);
      return false;
    }
  }

  /** Release superseded GPU allocations after visible and mask models have rebound. */
  releaseRetiredPresentationResources(): void {
    this.ensureAlive();
    // An older frame countdown may finish while a newer publication is queued.
    // Its buffers must survive until that publication and its own rebind frames.
    if (this._revision !== this._presentationRevision) return;
    for (const store of this.storesByMaterial.values()) {
      store.releaseRetiredBuffers();
    }
    this.originLookup.releaseRetiredTextures();
    this.contributionLookup.releaseRetiredTextures();
    this.zIndexLookup.releaseRetiredTextures();
    this.orderAddressLookup.releaseRetiredTextures();
    // Contribution ranges are released during publication, after the earlier
    // removal-time prune. Reclaim empty stores only once models have rebound.
    if (this.pruneEmptyStores()) {
      this._revision += 1;
      this.requestRedraw("Empty GPU stores reclaimed");
    }
  }

  get originTexture(): Texture | null {
    return this.originLookup.texture;
  }

  get contributionTexture(): Texture | null {
    return this.contributionLookup.texture;
  }

  get orderAddressTexture(): Texture | null {
    return this.orderAddressLookup.texture;
  }

  get zIndexTexture(): Texture | null {
    return this.zIndexLookup.texture;
  }

  /** Exclusive scene-global picking bound required by sparse target textures. */
  get pickingHighWater(): number {
    return this.pickingRanges.highWaterRecord;
  }

  /** Expose live material stores and immutable layouts to the vector layer. */
  materialStores(domain?: GpuPresentationDomain): readonly GpuSceneMaterialStore[] {
    const result: GpuSceneMaterialStore[] = [];
    for (const [materialKey, store] of this.storesByMaterial) {
      const layout = this.streamLayoutByMaterial.get(materialKey);
      if (!layout) {
        throw new Error("GPU material store has no stream layout.");
      }
      if (domain && layout.presentationDomain !== domain) continue;
      result.push({
        presentationDomain: layout.presentationDomain,
        kind: layout.kind,
        flags: layout.flags,
        styleOrder: layout.styleOrder,
        renderOrder: layout.renderOrder,
        glowColor: layout.glowColor,
        glowRadius: layout.glowRadius,
        atlasPage: layout.atlasPage,
        store,
      });
    }
    return result;
  }

  /** Return a low-cardinality diagnostic snapshot without touching GPU memory. */
  snapshot(): GpuSceneSnapshot {
    return {
      generation: this.generation,
      revision: this._revision,
      materialCount: this.storesByMaterial.size,
      activeContributionCount: [...this.contributionByIdentity.values()].filter(
        (entry) => !!entry.active,
      ).length,
      activeOriginCount: [...this.originsByIdentity.values()].filter(
        (entry) => entry.activeReferences > 0,
      ).length,
      pickingHighWater: this.pickingRanges.highWaterRecord,
      pickingFragmentation: this.pickingRanges.fragmentedRecords,
      zIndexHighWater: this.zIndexRanges.highWaterRecord,
      zIndexUpdateMs: this.lastZIndexUpdateMs,
      lastContributionLookupRows: this.lastContributionLookupRows,
      lastZIndexLookupRows: this.lastZIndexLookupRows,
      lookupUploadedBytes:
        this.originLookup.uploadedBytes +
        this.contributionLookup.uploadedBytes +
        this.zIndexLookup.uploadedBytes + this.orderAddressLookup.uploadedBytes,
      lookupUploadCount:
        this.originLookup.uploadCount +
        this.contributionLookup.uploadCount +
        this.zIndexLookup.uploadCount + this.orderAddressLookup.uploadCount,
      lookupGrowthCount:
        this.originLookup.growthCount +
        this.contributionLookup.growthCount +
        this.zIndexLookup.growthCount + this.orderAddressLookup.growthCount,
      fatalPresentationFailures: this.fatalPresentationFailures,
      labels: this.labelCount,
      stores: [...this.storesByMaterial.values()].map((store) =>
        store.snapshot(),
      ),
    };
  }

  /** Reject corrupt or stale packet-level metadata before allocating GPU ranges. */
  private validatePacketContext(
    packet: GpuRenderPacketView,
    reservation: GpuSceneRenderReservation,
  ): void {
    if (
      reservation.released ||
      reservation.sceneGeneration !== this.generation ||
      packet.sceneGeneration !== this.generation ||
      packet.packetSequence !== reservation.packetSequence
    ) {
      throw new Error("GPU render packet belongs to a stale scene task.");
    }
    if (
      packet.origin.slot !== reservation.origin.slot ||
      packet.origin.key !== reservation.origin.key
    ) {
      throw new Error(
        "GPU render packet origin does not match its reservation.",
      );
    }
  }

  /** Resolve or create one immutable physical stream layout for a material key. */
  private storeFor(
    stream: GpuRenderPacketView["streams"][number],
    styleOrder: number,
    presentationDomain: GpuPresentationDomain,
  ): GpuPrimitiveStore {
    if (
      !Number.isSafeInteger(styleOrder) ||
      styleOrder < 0 ||
      styleOrder > 0xffff_ffff
    ) {
      throw new Error("GPU scene style order is outside its uint32 range.");
    }
    // The packet material describes a shader/pipeline configuration. Style
    // order is a separate bounded draw bucket: unlike tiles, it must remain a
    // model boundary because no-depth and translucent records cannot recover
    // authored paint order from clip-space bias alone.
    // A physical store cannot mix records consumed by different visible hosts.
    // The additional bit is browser-local, above the native uint64 material key.
    const drawMaterialKey = (stream.materialKey << 32n) | BigInt(styleOrder) |
      (presentationDomain === "drawing" ? 1n << 96n : 0n);
    const existingLayout = this.streamLayoutByMaterial.get(drawMaterialKey);
    if (
      existingLayout &&
      (existingLayout.kind !== stream.kind ||
        existingLayout.flags !== stream.flags ||
        existingLayout.renderOrder !== stream.renderOrder ||
        existingLayout.stride !== stream.recordStride ||
        existingLayout.glowRadius !== stream.glowRadius ||
        existingLayout.atlasPage !== stream.atlasPage ||
        existingLayout.glowColor.some(
          (component, index) => component !== stream.glowColor[index],
        ))
    ) {
      throw new Error(
        "GPU material key was reused with a different record layout.",
      );
    }
    let store = this.storesByMaterial.get(drawMaterialKey);
    if (!store) {
      store = new GpuPrimitiveStore(
        this.device,
        drawMaterialKey,
        stream.recordStride,
      );
      this.storesByMaterial.set(drawMaterialKey, store);
      this.streamLayoutByMaterial.set(drawMaterialKey, {
        kind: stream.kind,
        flags: stream.flags,
        styleOrder,
        presentationDomain,
        renderOrder: stream.renderOrder,
        stride: stream.recordStride,
        glowColor: [...stream.glowColor],
        glowRadius: stream.glowRadius,
        atlasPage: stream.atlasPage,
      });
    }
    return store;
  }

  /** Allocate and bounds-check one contiguous range in Deck's 24-bit pick space. */
  private allocatePickingRange(recordCount: number): GpuRecordRange {
    const range = this.pickingRanges.allocate(recordCount);
    if (range.firstRecord + range.recordCount - 1 > MAX_PICKING_INDEX) {
      this.pickingRanges.release(range);
      throw new Error("GPU scene exhausted Deck's 24-bit picking index space.");
    }
    return range;
  }

  /** Publish one dense pick range through a compact numeric owner lookup. */
  private publishPickOwner(installed: InstalledContribution): void {
    const range = installed.pickingRange;
    if (!range) {
      return;
    }
    const required = range.firstRecord + range.recordCount;
    if (required > this.pickOwnerSlots.length) {
      let capacity = Math.max(64, this.pickOwnerSlots.length);
      while (capacity < required) {
        capacity *= 2;
      }
      const grown = new Uint32Array(capacity);
      grown.set(this.pickOwnerSlots);
      this.pickOwnerSlots = grown;
    }
    if (this.activeContributionBySlot.has(installed.contributionSlot)) {
      throw new Error("GPU contribution pick owner is already active.");
    }
    this.activeContributionBySlot.set(installed.contributionSlot, installed);
    this.pickOwnerSlots.fill(
      installed.contributionSlot + 1,
      range.firstRecord,
      required,
    );
  }

  /** Clear one retired dense range without walking or decoding its records. */
  private unpublishPickOwner(installed: InstalledContribution): void {
    const range = installed.pickingRange;
    if (!range) {
      return;
    }
    this.activeContributionBySlot.delete(installed.contributionSlot);
    this.pickOwnerSlots.fill(
      0,
      range.firstRecord,
      range.firstRecord + range.recordCount,
    );
  }

  /** Release all ranges and semantic metadata owned by one old revision. */
  private releaseInstalled(installed: InstalledContribution): void {
    this.contributionSlots.release({
      firstRecord: installed.contributionSlot,
      recordCount: 1,
    });
    for (const span of installed.spans) {
      span.store.release(span.range);
    }
    if (installed.pickingRange) {
      this.unpublishPickOwner(installed);
      for (const index of installed.resolvedPickIndices) {
        this.removePick(index);
      }
      this.pickingRanges.release(installed.pickingRange);
    }
    if (installed.zIndexRange) {
      this.zIndexRanges.release(installed.zIndexRange);
    }
    this.labelCount -= installed.labels.length;
    installed.origin.activeReferences = Math.max(
      0,
      installed.origin.activeReferences - 1,
    );
    this.releaseOriginIfUnused(installed.origin);
  }

  /** Roll back ranges which were uploaded but never published as active. */
  private discardStaged(installed: InstalledContribution): void {
    if (!this.poisoned) {
      this.contributionLookup.clear(installed.contributionSlot);
    }
    if (
      this.activeContributionBySlot.get(installed.contributionSlot) ===
      installed
    ) {
      this.unpublishPickOwner(installed);
    }
    for (const span of installed.spans) {
      span.store.release(span.range);
    }
    if (!installed.pickingRange) {
      if (installed.zIndexRange) {
        this.zIndexRanges.release(installed.zIndexRange);
      }
      return;
    }
    for (const index of installed.resolvedPickIndices) {
      this.removePick(index);
    }
    this.pickingRanges.release(installed.pickingRange);
    if (installed.zIndexRange) {
      this.zIndexRanges.release(installed.zIndexRange);
    }
  }

  /** Roll back every inactive range accumulated by an incomplete revision. */
  private abortStagedRender(
    reservation: GpuSceneRenderReservation,
    staged: StagedRender,
  ): void {
    if (this.stagedRenderByReservation.get(reservation) !== staged) {
      return;
    }
    this.stagedRenderByReservation.delete(reservation);
    for (const item of staged.contributions.values()) {
      this.discardStaged(item.installed);
    }
    if (this.pruneEmptyStores()) {
      this._revision += 1;
      this.requestRedraw("GPU staged material removed");
    }
  }

  /** Destroy material buffers once their last independently owned range is gone. */
  private pruneEmptyStores(): boolean {
    let removed = false;
    for (const [materialKey, store] of this.storesByMaterial) {
      if (store.highWaterRecord > 0) {
        continue;
      }
      store.destroy();
      this.storesByMaterial.delete(materialKey);
      this.streamLayoutByMaterial.delete(materialKey);
      removed = true;
    }
    return removed;
  }

  /** Queue one contribution row for the next coherent scene publication. */
  private queueContributionLookupUpdate(
    installed: InstalledContribution,
  ): void {
    this.pendingContributionLookupRows.set(
      installed.contributionSlot,
      new Float32Array([
        installed.pickingRange?.firstRecord ?? -1,
        installed.lod,
        installed.activationToken,
        installed.zIndexRange?.firstRecord ?? -1,
      ]),
    );
  }

  /** Queue one retired contribution slot to become inert at publication. */
  private queueContributionLookupClear(slot: number): void {
    this.pendingContributionLookupRows.set(slot, new Float32Array(4));
  }

  /** Publish activation tokens, packet-local addresses and shared depths together. */
  private updateSceneOrderLookups(): void {
    const startedAt = performance.now();
    const contributions = coalesceLookupRows(this.pendingContributionLookupRows);
    const { addresses, ranks } = this.sceneOrder.takeUpdates();
    const rankUpdates = coalesceLookupRows(ranks);
    this.contributionLookup.validateRanges(contributions);
    this.orderAddressLookup.validateRanges(addresses);
    this.zIndexLookup.validateRanges(rankUpdates);

    this.contributionLookup.setRanges(contributions);
    this.orderAddressLookup.setRanges(addresses);
    this.zIndexLookup.setRanges(rankUpdates);
    this.lastContributionLookupRows = this.pendingContributionLookupRows.size;
    this.lastZIndexLookupRows = ranks.size;
    this.pendingContributionLookupRows.clear();
    if (ranks.size || addresses.length) {
      this.lastZIndexUpdateMs = performance.now() - startedAt;
    }
  }

  /** Remove one semantic pick from both sparse target and dense index tables. */
  private removePick(globalPickIndex: number): void {
    const selected = this.picks.get(globalPickIndex);
    if (!selected) {
      return;
    }
    for (const identity of selected.featureIds) {
      if (typeof identity === "string")
        this.removePickIndex(selected.mapTileKey, identity, globalPickIndex);
    }
    for (const alias of selected.interactionAliases ?? [])
      this.removePickIndex(selected.mapTileKey, alias, globalPickIndex);
    for (const targets of selected.locatedTargets?.values() ?? []) {
      for (const target of targets)
        this.removePickIndex(target.mapTileKey, target.featureId, globalPickIndex);
    }
    this.picks.delete(globalPickIndex);
  }

  /** Remove one reverse lookup, including aliases belonging to a foreign target map. */
  private removePickIndex(mapTileKey: string, featureId: string, index: number): void {
    const byFeature = this.pickIndicesByTileAndFeature.get(mapTileKey);
    const indices = byFeature?.get(featureId);
    if (!byFeature || indices === undefined) return;
    if (typeof indices === "number") {
      if (indices === index) byFeature.delete(featureId);
    } else {
      indices.delete(index);
      if (!indices.size) byFeature.delete(featureId);
      else if (indices.size === 1) byFeature.set(featureId, indices.values().next().value!);
    }
    if (!byFeature.size) this.pickIndicesByTileAndFeature.delete(mapTileKey);
  }

  /** Store the overwhelmingly common single pick without allocating a Set. */
  private addPickIndex(
    mapTileKey: string,
    featureId: string,
    globalPickIndex: number,
  ): void {
    let byFeature = this.pickIndicesByTileAndFeature.get(mapTileKey);
    if (!byFeature) {
      byFeature = new Map<string, ScenePickIndices>();
      this.pickIndicesByTileAndFeature.set(mapTileKey, byFeature);
    }
    const current = byFeature.get(featureId);
    if (current === undefined) {
      byFeature.set(featureId, globalPickIndex);
    } else if (typeof current === "number") {
      if (current !== globalPickIndex) {
        byFeature.set(featureId, new Set([current, globalPickIndex]));
      }
    } else {
      current.add(globalPickIndex);
    }
  }

  /** Build a stable interaction identity only for picks entering a mask pass. */
  private pickIdentityKey(
    selected: ScenePickRecord,
    globalPickIndex: number,
  ): string {
    const featureIds = selected.featureIds.map(featurePickIdentityKey).join("\n");
    return featureIds
      ? `${selected.mapTileKey}\u0000${featureIds}`
      : String(globalPickIndex);
  }

  /** Present scalar and genuinely plural target buckets through one iterable. */
  private pickIndices(indices: ScenePickIndices): Iterable<number> {
    return typeof indices === "number" ? [indices] : indices;
  }

  /** Test a sparse target bucket without materializing a temporary index array. */
  private pickIndicesIncludeContribution(
    indices: ScenePickIndices,
    contributionIdentities: ReadonlySet<string>,
  ): boolean {
    for (const index of this.pickIndices(indices)) {
      if (this.currentContributionPick(index, contributionIdentities)) {
        return true;
      }
    }
    return false;
  }

  /** Reject sparse picks retained only for an atomically retiring revision. */
  private currentContributionPick(
    globalPickIndex: number,
    contributionIdentities: ReadonlySet<string>,
    materialKeys?: Set<bigint>,
  ): ScenePickRecord | undefined {
    const selected = this.picks.get(globalPickIndex);
    if (!selected ||
        !contributionIdentities.has(selected.contributionIdentity)) {
      return undefined;
    }
    const active = this.contributionByIdentity
      .get(selected.contributionIdentity)?.active;
    const range = active?.pickingRange;
    if (!range || globalPickIndex < range.firstRecord ||
        globalPickIndex >= range.firstRecord + range.recordCount) {
      return undefined;
    }
    // A pick can contribute to multiple primitive types. Keep all of its owner's
    // spans, then let the mask texture filter individual instances as usual.
    if (materialKeys) {
      for (const span of active.spans) materialKeys.add(span.store.materialKey);
    }
    return selected;
  }

  /** Reserve one stable origin slot and upload its float64 high/low decomposition. */
  private reserveOrigin(
    identity: string,
    position: [number, number, number] | null,
  ): OriginEntry {
    const existing = this.originsByIdentity.get(identity);
    if (existing) {
      if (position !== null && existing.resolved &&
        existing.position.some((value, index) => value !== position[index])) {
        throw new Error("A GPU origin identity changed coordinates.");
      }
      if (position !== null && !existing.resolved) {
        this.updateOriginPosition(existing, position);
      }
      return existing;
    }
    const key = ++this.nextOwnerKey;
    const slotRange = this.originSlots.allocate(1);
    const initialPosition: [number, number, number] = position ?? [0, 0, 0];
    const entry: OriginEntry = {
      identity,
      key,
      slot: slotRange.firstRecord,
      position: [...initialPosition],
      resolved: position !== null,
      inFlightReferences: 0,
      activeReferences: 0,
    };
    const high = initialPosition.map((value) => Math.fround(value));
    try {
      this.originLookup.set(entry.slot, [
        high[0],
        high[1],
        high[2],
        1,
        initialPosition[0] - high[0],
        initialPosition[1] - high[1],
        initialPosition[2] - high[2],
        0,
      ]);
    } catch (error) {
      this.originSlots.release(slotRange);
      throw error;
    }
    this.originsByIdentity.set(identity, entry);
    this.originsByKey.set(key, entry);
    return entry;
  }

  /** Publish a newly known origin into its existing stable lookup slot. */
  private updateOriginPosition(
    entry: OriginEntry,
    position: [number, number, number],
  ): void {
    const high = position.map((value) => Math.fround(value));
    this.originLookup.set(entry.slot, [
      high[0],
      high[1],
      high[2],
      1,
      position[0] - high[0],
      position[1] - high[1],
      position[2] - high[2],
      0,
    ]);
    entry.position = [...position];
    entry.resolved = true;
  }

  /** Reserve the producer key shared by its active and in-flight revisions. */
  private reserveContribution(identity: string): ContributionEntry {
    const existing = this.contributionByIdentity.get(identity);
    if (existing) {
      return existing;
    }
    const key = ++this.nextOwnerKey;
    const entry: ContributionEntry = {
      identity,
      key,
      nextRevision: 0,
      expectedRevision: 0,
      inFlightReferences: 0,
      desired: false,
      lod: 0,
      active: null,
    };
    this.contributionByIdentity.set(identity, entry);
    this.contributionByKey.set(key, entry);
    return entry;
  }

  /** Allocate a scene-global token which prevents recycled slots reviving stale records. */
  private allocateActivationToken(): number {
    if (this.nextActivationToken >= MAX_ACTIVATION_TOKEN) {
      throw new Error(
        "GPU scene exhausted its 24-bit contribution activation tokens.",
      );
    }
    return ++this.nextActivationToken;
  }

  /** Reclaim an origin only after active records and worker tasks both release it. */
  private releaseOriginIfUnused(entry: OriginEntry): void {
    if (entry.activeReferences > 0 || entry.inFlightReferences > 0) {
      return;
    }
    this.originsByIdentity.delete(entry.identity);
    this.originsByKey.delete(entry.key);
    if (!this.poisoned) {
      this.originLookup.clear(entry.slot);
    }
    this.originSlots.release({ firstRecord: entry.slot, recordCount: 1 });
  }

  /** Reclaim a removed producer identity only after all stale workers return. */
  private releaseContributionIfUnused(entry: ContributionEntry): void {
    if (entry.desired || entry.active || entry.inFlightReferences > 0) {
      return;
    }
    this.contributionByIdentity.delete(entry.identity);
    this.contributionByKey.delete(entry.key);
  }

  /** Permanently reject this renderer generation after an unsafe partial publish. */
  private poison(error: unknown): void {
    if (this.poisoned || this.destroyed) {
      return;
    }
    this.poisoned = true;
    this.fatalPresentationFailures += 1;
    this.reportFatalError(error);
  }

  /** Reject new ownership after fatal publication or context teardown. */
  private ensureAlive(): void {
    if (this.destroyed) {
      throw new Error("GPU scene has already been destroyed.");
    }
    if (this.poisoned) {
      throw new Error("GPU scene is poisoned after a presentation failure.");
    }
  }
}
