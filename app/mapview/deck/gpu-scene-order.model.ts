/**
 * Scene-wide vector drawing order. A native packet numbers its own depth entries
 * so its vertices can be uploaded unchanged. Tiles often use the same authored
 * values and ties. The address table maps those packet-local entries to a single
 * shared GPU row for each distinct ordering used by the current view.
 */
import type { GpuZIndexEntryView } from "./gpu-render-packet.model";

// A 24-bit depth buffer still has multiple representable values per logical
// step across MAX_LOCAL_CLIP_SPACE_BIAS at this budget.
const TARGET_DEPTH_STEPS = 4096;
// R32F represents every integer address in this range exactly.
const MAX_ORDER_COUNT = 2 ** 24;
const PREFERRED_BAND_GAP_STEPS = 8;
// Keep synchronized with kGpuDepthTieBucketCount: packets retain exactly the
// hash bits consumed by this power-of-two allocator.
const MAX_TIE_BUCKETS = 32;
// Keep authored ordering local. Primitive kinds use draw order rather than a
// fixed clip-space interval so lower-deck paths cannot cross upper surfaces.
const MAX_LOCAL_CLIP_SPACE_BIAS = 0.0008;

interface DepthRankAllocation {
  firstSlot: number;
  tieBucketCount: number;
}

/**
 * Compress authored ranks into the safe depth budget and spend spare slots on ties.
 *
 * A global tie lattice wastes the same number of slots on every unique z-index.
 * Dense Classic styles then exhaust the safe depth budget before repeated ranks
 * receive even a second slot. Power-of-two per-rank buckets retain the hash's
 * spatial low-bit distribution while spending the remaining budget on the most
 * heavily contended ranks first. When authored ranks alone overflow the budget,
 * distant semantic bands share it independently so a dense source-order band
 * cannot collapse every casing/fill rank in a sparse band.
 */
function allocateDepthRanks(
  orderedZIndices: readonly number[],
  tieBreakersByZIndex: ReadonlyMap<number, ReadonlySet<number>>,
): { allocations: Map<number, DepthRankAllocation>; slotCount: number } {
  if (orderedZIndices.length > TARGET_DEPTH_STEPS) {
    // A 24-bit depth buffer cannot represent an unbounded exact lattice inside
    // the deliberately tiny local bias interval. Allocate the budget fairly
    // between authored bands so a sparse high band (for example Road)
    // keeps its internal casing/fill ranks instead of being swallowed by a
    // dense low band (for example BMD source order).
    const bands: Array<{
      values: number[];
      slotCount: number;
    }> = [];
    for (const value of orderedZIndices) {
      const band = bands.at(-1);
      if (!band || value - band.values.at(-1)! > 1) {
        bands.push({ values: [value], slotCount: 1 });
      } else {
        band.values.push(value);
      }
    }
    const allocations = new Map<number, DepthRankAllocation>();
    if (bands.length > TARGET_DEPTH_STEPS) {
      orderedZIndices.forEach((value, index) => {
        allocations.set(value, {
          firstSlot: Math.floor(
            (index * (TARGET_DEPTH_STEPS - 1)) /
              (orderedZIndices.length - 1),
          ),
          tieBucketCount: 1,
        });
      });
      return { allocations, slotCount: TARGET_DEPTH_STEPS };
    }

    const transitionCount = bands.length - 1;
    const extraGap = transitionCount > 0
      ? Math.min(
          PREFERRED_BAND_GAP_STEPS - 1,
          Math.floor(
            (TARGET_DEPTH_STEPS - bands.length) / transitionCount,
          ),
        )
      : 0;
    const valueSlotBudget = TARGET_DEPTH_STEPS - transitionCount * extraGap;
    // Water-fill the smallest bands first: sparse semantic bands retain every
    // authored rank while dense source-order bands share the remaining slots.
    let remainingSlots = valueSlotBudget;
    const bandsBySize = [...bands].sort(
      (left, right) => left.values.length - right.values.length,
    );
    bandsBySize.forEach((band, index) => {
      band.slotCount = Math.min(
        band.values.length,
        Math.floor(remainingSlots / (bandsBySize.length - index)),
      );
      remainingSlots -= band.slotCount;
    });

    let firstBandSlot = 0;
    for (const [bandIndex, band] of bands.entries()) {
      firstBandSlot += bandIndex === 0 ? 0 : extraGap;
      // Dense tiled datasets commonly repeat their lowest rank as a backing
      // plane. Preserve its semantic tie buckets and a gap before compressing
      // the remaining ranks, otherwise the backing and first detail rank fight.
      const leadingTieCount =
        tieBreakersByZIndex.get(band.values[0])?.size ?? 0;
      const maximumLeadingBuckets = band.slotCount < band.values.length
        ? Math.min(
            MAX_TIE_BUCKETS,
            band.slotCount - PREFERRED_BAND_GAP_STEPS,
          )
        : 1;
      const leadingTieBucketCount =
        leadingTieCount > 1 && maximumLeadingBuckets >= 2
        ? Math.min(
            2 ** Math.ceil(Math.log2(leadingTieCount)),
            2 ** Math.floor(Math.log2(maximumLeadingBuckets)),
          )
        : 1;
      const leadingReservation = leadingTieBucketCount > 1
        ? leadingTieBucketCount + PREFERRED_BAND_GAP_STEPS - 1
        : 0;
      const rankSlotCount = band.slotCount - leadingReservation;
      band.values.forEach((value, index) => {
        const ordinal = rankSlotCount === 1
          ? 0
          : Math.floor(
              (index * (rankSlotCount - 1)) / (band.values.length - 1),
            );
        allocations.set(value, {
          firstSlot:
            firstBandSlot + (index === 0 ? 0 : leadingReservation + ordinal),
          tieBucketCount: index === 0 ? leadingTieBucketCount : 1,
        });
      });
      firstBandSlot += band.slotCount;
    }
    return { allocations, slotCount: Math.max(1, firstBandSlot) };
  }

  const bucketCounts = new Map<number, number>(
    orderedZIndices.map((value) => [value, 1]),
  );
  let slotCount = Math.max(1, orderedZIndices.length);
  if (slotCount < TARGET_DEPTH_STEPS) {
    const candidates = orderedZIndices
      .map((value, rank) => ({
        value,
        rank,
        tieCount: tieBreakersByZIndex.get(value)?.size ?? 0,
      }))
      .filter(({ tieCount }) => tieCount > 1)
      .sort((left, right) => right.tieCount - left.tieCount || left.rank - right.rank);
    for (
      let nextBucketCount = 2;
      nextBucketCount <= MAX_TIE_BUCKETS;
      nextBucketCount *= 2
    ) {
      for (const candidate of candidates) {
        const currentBucketCount = bucketCounts.get(candidate.value)!;
        if (
          currentBucketCount * 2 !== nextBucketCount ||
          candidate.tieCount <= currentBucketCount ||
          slotCount + currentBucketCount > TARGET_DEPTH_STEPS
        ) {
          continue;
        }
        bucketCounts.set(candidate.value, nextBucketCount);
        slotCount += currentBucketCount;
      }
    }
  }

  const allocations = new Map<number, DepthRankAllocation>();
  let firstSlot = 0;
  for (const value of orderedZIndices) {
    const tieBucketCount = bucketCounts.get(value)!;
    allocations.set(value, { firstSlot, tieBucketCount });
    firstSlot += tieBucketCount;
  }
  return { allocations, slotCount: Math.max(1, firstSlot) };
}

/** Return a stable key for every input that can affect one z-index lookup row. */
function zIndexOrderSignature(entry: GpuZIndexEntryView): string {
  const authored = Number.isFinite(entry.value);
  const normalized = authored && entry.value !== 0 ? entry.value : 0;
  const tieBreaker = authored ? entry.tieBreaker >>> 0 : 0;
  return `${authored ? "a" : "u"}:${normalized}:${tieBreaker}:${entry.semanticGroup >>> 0}`;
}

/** A contiguous run of texels ready to write at a presentation boundary. */
export interface GpuLookupUpdate {
  firstSlot: number;
  values: ArrayLike<number>;
}

interface SharedOrder {
  key: string;
  entry: GpuZIndexEntryView;
  domain: "map" | "drawing";
  slot: number;
  references: number;
  published?: Float32Array;
}

/**
 * Collect the authored values for a tie bucket or a semantic group. Several
 * tiles can contribute the same value and each distinct value counts once.
 */
function valuesFor(groups: Map<number, Set<number>>, key: number): Set<number> {
  let values = groups.get(key);
  if (!values) {
    values = new Set();
    groups.set(key, values);
  }
  return values;
}

/**
 * Physical depth ranks apply across the view. Group IDs and local overlay
 * depths are used only by the two passes that composite a styled overlay
 * onto its visible support surface.
 */
function layoutFor(orders: Iterable<SharedOrder>) {
  const tiesByRank = new Map<number, Set<number>>();
  const valuesByGroup = new Map<number, Set<number>>();
  for (const { entry } of orders) {
    const authored = Number.isFinite(entry.value);
    const rank = authored ? entry.value : 0;
    const ties = valuesFor(tiesByRank, rank);
    if (authored) {
      ties.add(entry.tieBreaker);
    }
    if (entry.semanticGroup) {
      valuesFor(valuesByGroup, entry.semanticGroup).add(rank);
    }
  }
  const orderedRanks = [...tiesByRank.keys()].sort((a, b) => a - b);
  const { allocations, slotCount } = allocateDepthRanks(orderedRanks, tiesByRank);
  const groups = new Map<number, { id: number; depths: Map<number, number> }>();
  for (const group of [...valuesByGroup.keys()].sort((a, b) => a - b)) {
    const ranks = [...valuesByGroup.get(group)!].sort((a, b) => a - b);
    const depths = new Map(ranks.map((rank, index) =>
      [rank, Math.fround(1 - (index + 1) / (ranks.length + 1))] as const,
    ));
    groups.set(group, { id: groups.size + 1, depths });
  }
  return { allocations, step: MAX_LOCAL_CLIP_SPACE_BIAS / slotCount, groups };
}

/**
 * Keep stable addresses while a depth is in use. The depth *at* that address
 * follows the current scene, so sorting changes never require revisiting the
 * geometry or the address ranges of tiles that are already on screen.
 */
export class GpuSceneOrder {
  private readonly orders = new Map<string, SharedOrder>();
  private readonly slots: Array<SharedOrder | undefined> = [];
  private readonly freeSlots: number[] = [];
  private readonly contributions = new Map<number, Float32Array>();
  private readonly pendingAddresses = new Map<number, Float32Array>();
  private needsRanking = false;

  /** Reserve references when a complete contribution replaces its predecessor. */
  add(firstSlot: number, entries: readonly GpuZIndexEntryView[], domain: "map" | "drawing" = "map"): void {
    if (this.contributions.has(firstSlot)) {
      throw new Error("GPU order address range is already active.");
    }
    // Only count new distinct orders if the upper bound could exhaust R32F.
    // Reject the entire addition before taking references to an earlier entry.
    if (this.orders.size + entries.length > MAX_ORDER_COUNT) {
      const newKeys = new Set(entries.map(entry => domain + ":" + zIndexOrderSignature(entry)).filter(key => !this.orders.has(key)));
      if (this.orders.size + newKeys.size > MAX_ORDER_COUNT) {
        throw new Error("GPU scene exhausted its exact order addresses.");
      }
    }
    const addresses = new Float32Array(entries.length);
    for (const [index, entry] of entries.entries()) {
      const key = domain + ":" + zIndexOrderSignature(entry);
      let order = this.orders.get(key);
      if (!order) {
        const slot = this.freeSlots.pop() ?? this.slots.length;
        order = { key, entry, domain, slot, references: 0 };
        this.orders.set(key, order);
        this.slots[slot] = order;
        this.needsRanking = true;
      }
      addresses[index] = order.slot;
      ++order.references;
    }
    this.contributions.set(firstSlot, addresses);
    this.pendingAddresses.set(firstSlot, addresses);
  }

  /**
   * Retire one contiguous address range. The contribution's activation token
   * hides its vertices at publication. Recycled slots get written before their
   * next owner becomes visible, so dead GPU addresses never need to be cleared.
   */
  remove(firstSlot: number): void {
    const addresses = this.contributions.get(firstSlot);
    if (!addresses) {
      throw new Error("GPU order address range is missing.");
    }
    this.contributions.delete(firstSlot);
    this.pendingAddresses.delete(firstSlot);
    for (const slot of addresses) {
      const order = this.slots[slot]!;
      if (--order.references === 0) {
        this.orders.delete(order.key);
        this.slots[slot] = undefined;
        this.freeSlots.push(slot);
        this.needsRanking = true;
      }
    }
  }

  /**
   * Publish local addresses once. Recompute the global ordering only when its
   * distinct inputs change, then write each changed rank once across all tiles.
   * A failed graphics write invalidates the entire scene at the caller.
   */
  takeUpdates(): { addresses: GpuLookupUpdate[]; ranks: Map<number, Float32Array> } {
    const addresses = Array.from(
      this.pendingAddresses,
      ([firstSlot, values]) => ({ firstSlot, values }),
    );
    this.pendingAddresses.clear();
    const ranks = new Map<number, Float32Array>();
    if (!this.needsRanking) {
      return { addresses, ranks };
    }
    this.needsRanking = false;
    const { allocations, step, groups } = layoutFor(this.orders.values());
    const hasDrawings = [...this.orders.values()].some(order => order.domain === "drawing");
    for (const order of this.orders.values()) {
      const { entry } = order;
      const authored = Number.isFinite(entry.value);
      const value = authored ? entry.value : 0;
      const allocation = allocations.get(value)!;
      // The low tie bits contain the native renderer's Morton tile phase.
      const tie = authored ? entry.tieBreaker & (allocation.tieBucketCount - 1) : 0;
      const rankDepth = (allocation.firstSlot + tie) * step;
      const depth = Math.fround(hasDrawings
        ? rankDepth / 2 + (order.domain === "drawing" ? MAX_LOCAL_CLIP_SPACE_BIAS / 2 : 0)
        : rankDepth);
      const group = groups.get(entry.semanticGroup);
      const groupId = group?.id ?? 0;
      const groupDepth = group?.depths.get(value) ?? 0;
      const previous = order.published;
      if (previous && previous[0] === depth && previous[1] === groupId && previous[2] === groupDepth) {
        continue;
      }
      order.published = new Float32Array([depth, groupId, groupDepth, 0]);
      ranks.set(order.slot, order.published);
    }
    return { addresses, ranks };
  }

  /** Release all CPU references when the owning view destroys its GPU tables. */
  clear(): void {
    this.orders.clear();
    this.slots.length = 0;
    this.freeSlots.length = 0;
    this.contributions.clear();
    this.pendingAddresses.clear();
    this.needsRanking = false;
  }
}
