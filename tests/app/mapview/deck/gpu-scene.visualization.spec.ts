import type { Buffer, Device, Texture } from "@luma.gl/core";
import {
    afterEach,
    describe,
    expect,
    it,
    vi
} from "vitest";

import {
    GPU_SCENE_LOOKUP_WIDTH,
    GpuScene,
    type GpuSceneRenderReservation
} from "../../../../app/mapview/deck/gpu-scene.visualization";
import { gpuSceneShaderModule } from "../../../../app/mapview/deck/erdblick-vector.shaders";
import { formatFeatureInspectionTarget } from "../../../../app/inspection/feature-identity.model";
import {
    GPU_PICK_RECORD_BYTES,
    GPU_RENDER_PACKET_ABI_VERSION,
    GPU_RENDER_PACKET_HEADER_BYTES,
    GpuLabelFlag,
    GpuMaterialFlag,
    GpuPrimitiveKind
} from "../../../../app/mapview/deck/gpu-render-packet.model";

const STREAM_BYTES = 48;
const CONTRIBUTION_BYTES = 56;
const SPAN_BYTES = 16;
const LABEL_BYTES = 176;
const POINT_BYTES = 40;

/** Minimal byte-addressable luma buffer used to verify scene ownership. */
class FakeBuffer {
  readonly bytes: Uint8Array;
  destroyed = false;
  failNextWrite = false;

  constructor(readonly byteLength: number) {
    this.bytes = new Uint8Array(byteLength);
  }

  /** Mirrors the luma bulk-write contract used by primitive stores. */
  write(data: ArrayBufferLike | ArrayBufferView, byteOffset = 0): void {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("Synthetic buffer upload failure.");
    }
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    this.bytes.set(bytes, byteOffset);
  }

  /** Marks resource retirement without invalidating prior assertions. */
  destroy(): void {
    this.destroyed = true;
  }
}

/** Small texture stand-in retaining lookup-table uploads for assertions. */
class FakeTexture {
  destroyed = false;
  failNextWrite = false;
  successfulWritesBeforeFailure: number | null = null;
  readonly writes: Array<{ data: ArrayBufferView; options: unknown }> = [];
  readonly values: Float32Array;

  constructor(
    readonly id: string,
    readonly width: number,
    readonly height: number,
    readonly components: number,
  ) {
    this.values = new Float32Array(width * height * this.components);
  }

  /** Records one compact origin, contribution, or mask-table upload. */
  writeData(data: ArrayBufferView, options: unknown): void {
    if (this.failNextWrite || this.successfulWritesBeforeFailure === 0) {
      this.failNextWrite = false;
      this.successfulWritesBeforeFailure = null;
      throw new Error("Synthetic texture upload failure.");
    }
    if (this.successfulWritesBeforeFailure !== null) {
      this.successfulWritesBeforeFailure -= 1;
    }
    const copied = new Float32Array(
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    );
    this.writes.push({ data: copied, options });
    const region = options as {
      x?: number;
      y?: number;
      width: number;
      height: number;
    };
    const x = region.x ?? 0;
    const y = region.y ?? 0;
    for (let row = 0; row < region.height; ++row) {
      const sourceOffset = row * region.width * this.components;
      const destinationOffset = ((y + row) * this.width + x) * this.components;
      this.values.set(
        copied.subarray(sourceOffset, sourceOffset + region.width * this.components),
        destinationOffset,
      );
    }
  }

  /** Marks the old allocation destroyed after geometric growth. */
  destroy(): void {
    this.destroyed = true;
  }
}

/** Fake luma device implementing only the scene's direct resource contract. */
class FakeDevice {
  readonly buffers: FakeBuffer[] = [];
  readonly textures: FakeTexture[] = [];
  failNextTextureWriteId: string | null = null;
  private readonly copies: Array<{
    source: FakeBuffer;
    destination: FakeBuffer;
    size: number;
  }> = [];

  /** Allocates one persistent primitive store. */
  createBuffer(props: { byteLength: number }): Buffer {
    const buffer = new FakeBuffer(props.byteLength);
    this.buffers.push(buffer);
    return buffer as unknown as Buffer;
  }

  /** Allocates one scene lookup texture with observable dimensions. */
  createTexture(props: { id: string; width: number; height: number; format: string }): Texture {
    const texture = new FakeTexture(props.id, props.width, props.height, props.format === "r32float" ? 1 : 4);
    if (props.id === this.failNextTextureWriteId) {
      texture.failNextWrite = true;
      this.failNextTextureWriteId = null;
    }
    this.textures.push(texture);
    return texture as unknown as Texture;
  }

  /** Captures GPU-to-GPU growth copies without introducing a CPU mirror. */
  createCommandEncoder() {
    return {
      copyBufferToBuffer: (copy: {
        sourceBuffer: FakeBuffer;
        destinationBuffer: FakeBuffer;
        size: number;
      }) =>
        this.copies.push({
          source: copy.sourceBuffer,
          destination: copy.destinationBuffer,
          size: copy.size,
        }),
      finish: () => ({}),
    };
  }

  /** Applies recorded growth copies as the fake command submission. */
  submit(): void {
    for (const copy of this.copies.splice(0)) {
      copy.destination.bytes.set(copy.source.bytes.subarray(0, copy.size));
    }
  }
}

interface PacketOptions {
  featureId?: string;
  label?: string;
  labelPick?: boolean;
  materialKey?: bigint;
  materialFlags?: number;
  /** A second authored style channel labels the same semantic target as the marker. */
  separateLabelPick?: boolean;
  pointByte?: number;
  zIndex?: number;
  depthTieKey?: number;
  presentationPrimitiveOrder?: number;
  renderOrder?: number;
  minimumLod?: number;
}

/** Aligns the next packet table or stream to the ABI's eight-byte boundary. */
function align(offset: number): number {
  return Math.ceil(offset / 8) * 8;
}

/** Writes one table pair into the fixed packet header. */
function table(
  view: DataView,
  headerOffset: number,
  offset: number,
  count: number,
): void {
  view.setUint32(headerOffset, offset, true);
  view.setUint32(headerOffset + 4, count, true);
}

/** Builds one valid point contribution packet matching a scene reservation. */
function pointPacket(
  reservation: GpuSceneRenderReservation,
  options: PacketOptions = {},
): Uint8Array {
  const labelBytes = new TextEncoder().encode(options.label ?? "");
  const streamOffset = GPU_RENDER_PACKET_HEADER_BYTES;
  const contributionOffset = streamOffset + STREAM_BYTES;
  const spanOffset = contributionOffset + CONTRIBUTION_BYTES;
  let cursor = spanOffset + SPAN_BYTES;
  const pickOffset = cursor;
  const pickCount = options.featureId ? (options.separateLabelPick && options.label ? 2 : 1) : 0;
  cursor = align(cursor + pickCount * GPU_PICK_RECORD_BYTES);
  const memberOffset = cursor;
  const labelOffset = cursor;
  const labelCount = labelBytes.length ? 1 : 0;
  cursor += labelCount * LABEL_BYTES;
  const stringOffset = cursor;
  const strings = labelBytes;
  cursor += strings.byteLength;
  const resourceOffset = align(cursor);
  const zIndexOffset = resourceOffset;
  const recordOffset = zIndexOffset + 16;
  const totalBytes = recordOffset + POINT_BYTES;
  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  const contribution = reservation.contributions[0];
  if (options.featureId) {
    contribution.resolvePick = () => options.featureId;
    contribution.findPickReferences = (target) =>
      target === options.featureId
        ? Array.from({length: pickCount}, (_, channelOrdinal) => ({ channelOrdinal, entryOrdinal: 0, endpointRole: 0 }))
        : [];
  }

  view.setUint32(0, 0x50475245, true);
  view.setUint16(4, GPU_RENDER_PACKET_ABI_VERSION, true);
  view.setUint16(6, GPU_RENDER_PACKET_HEADER_BYTES, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint32(12, 1, true);
  view.setUint32(16, reservation.sceneGeneration, true);
  view.setUint32(20, reservation.packetSequence, true);
  view.setUint32(36, 1, true);
  view.setUint32(32, reservation.origin.slot, true);
  view.setBigUint64(40, reservation.origin.key, true);
  view.setFloat64(48, reservation.origin.position[0], true);
  view.setFloat64(56, reservation.origin.position[1], true);
  view.setFloat64(64, reservation.origin.position[2], true);

  table(view, 72, streamOffset, 1);
  table(view, 80, contributionOffset, 1);
  table(view, 88, spanOffset, 1);
  table(view, 96, pickOffset, pickCount);
  table(view, 104, memberOffset, 0);
  table(view, 112, labelOffset, labelCount);
  table(view, 120, stringOffset, strings.byteLength);
  table(view, 128, resourceOffset, 0);
  table(view, 144, resourceOffset, 0);
  table(view, 152, zIndexOffset, 1);

  view.setUint16(streamOffset, GpuPrimitiveKind.Point, true);
  view.setUint16(streamOffset + 2, options.materialFlags ?? GpuMaterialFlag.DepthTest, true);
  view.setBigUint64(streamOffset + 4, options.materialKey ?? 7n, true);
  view.setUint32(streamOffset + 12, POINT_BYTES, true);
  view.setUint32(streamOffset + 16, 1, true);
  view.setUint32(streamOffset + 20, recordOffset, true);
  view.setUint32(streamOffset + 24, POINT_BYTES, true);
  view.setUint32(streamOffset + 40, options.renderOrder ?? 0, true);

  view.setBigUint64(contributionOffset, contribution.key, true);
  view.setUint32(contributionOffset + 8, contribution.revision, true);
  view.setUint32(contributionOffset + 12, contribution.slot, true);
  view.setUint32(contributionOffset + 16, contribution.activationToken, true);
  view.setUint32(contributionOffset + 20, 0, true);
  view.setUint32(contributionOffset + 24, 1, true);
  view.setUint32(contributionOffset + 28, 0, true);
  view.setUint32(contributionOffset + 32, pickCount, true);
  view.setUint32(contributionOffset + 36, 0, true);
  view.setUint32(contributionOffset + 40, labelCount, true);
  view.setUint32(contributionOffset + 44, 0, true);
  view.setUint32(contributionOffset + 48, 1, true);
  view.setUint32(contributionOffset + 52, pickCount, true);

  view.setUint32(spanOffset, 0, true);
  view.setUint32(spanOffset + 4, 0, true);
  view.setUint32(spanOffset + 8, 1, true);

  for (let pick = 0; pick < pickCount; ++pick) {
    const offset = pickOffset + pick * GPU_PICK_RECORD_BYTES;
    view.setUint32(offset, 0, true);
    view.setUint32(offset + 4, pick, true);
    view.setUint32(offset + 8, pick, true);
    view.setUint32(offset + 12, 0, true);
    view.setUint32(offset + 16, 0, true);
    const labelPick = Boolean(options.label) && pick === pickCount - 1;
    const order = pick > 0 ? 0 : (options.presentationPrimitiveOrder ?? 3);
    view.setUint32(offset + 20, order === 0 ? 0xffffffff : 0, true);
    view.setUint8(offset + 24, order);
    view.setUint8(offset + 25, Number(labelPick));
  }
  if (labelCount) {
    view.setUint32(labelOffset, 0, true);
    view.setUint32(labelOffset + 4, options.labelPick ? 0 : pickCount === 2 ? 1 : 0xffffffff, true);
    view.setFloat64(labelOffset + 8, 11, true);
    view.setFloat64(labelOffset + 16, 48, true);
    view.setUint32(labelOffset + 32, 0, true);
    view.setUint32(labelOffset + 36, labelBytes.length, true);
    view.setFloat32(labelOffset + 48, 12, true);
    view.setUint32(
      labelOffset + 96,
      GpuLabelFlag.Billboard | ((options.minimumLod ?? 0) << 8),
      true,
    );
    view.setUint32(labelOffset + 112, 400, true);
  }
  bytes.set(strings, stringOffset);
  view.setFloat64(zIndexOffset, options.zIndex ?? Number.NaN, true);
  view.setUint32(zIndexOffset + 8, options.depthTieKey ?? 0, true);
  bytes.fill(options.pointByte ?? 23, recordOffset, recordOffset + POINT_BYTES);
  view.setUint32(
    recordOffset + 16,
    (options.minimumLod ?? 0) << 29,
    true,
  );
  view.setUint32(recordOffset + 24, reservation.origin.slot, true);
  view.setUint32(recordOffset + 28, contribution.slot, true);
  view.setUint32(recordOffset + 32, pickCount ? 0 : 0xffffffff, true);
  view.setUint32(
    recordOffset + 36,
    1 | (contribution.activationToken << 8),
    true,
  );
  return bytes;
}

/** Creates one scene with deterministic fake graphics resources. */
const scenes: GpuScene[] = [];
afterEach(() => {
  for (const scene of scenes.splice(0)) scene.destroy();
});

function createScene() {
  const device = new FakeDevice();
  const redraw = vi.fn();
  const fatal = vi.fn();
  const scene = new GpuScene(device as unknown as Device, redraw, fatal);
  scenes.push(scene);
  return {
    device,
    redraw,
    fatal,
    scene,
  };
}

/** Return the latest live allocation for one scene lookup. */
function activeTexture(device: FakeDevice, id: string): FakeTexture {
  const texture = [...device.textures]
    .reverse()
    .find((candidate) => candidate.id === id && !candidate.destroyed);
  if (!texture) {
    throw new Error(`No active fake texture named '${id}'.`);
  }
  return texture;
}

/** Read the same local address and shared rank that a vector vertex sees. */
function publishedOrder(device: FakeDevice, localSlot: number): Float32Array {
  const slot = activeTexture(device, "erdblick-gpu-order-addresses").values[localSlot];
  const table = activeTexture(device, "erdblick-gpu-z-index-table");
  return table.values.subarray(slot * 4, slot * 4 + 4);
}

describe("GpuScene contribution lifecycle", () => {
  it("does not invent feature-local depth ordering for equal semantic z-index values", () => {
    expect(gpuSceneShaderModule.vs).not.toContain("tieSource");
  });

  it("rejects multi-contribution tasks at the scene boundary", () => {
    const { scene } = createScene();

    expect(() =>
      scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: "first",
            mapTileKey: "Features:Map:Layer:1:0",
            styleOrder: 0,
            lod: 7,
          },
          {
            identity: "second",
            mapTileKey: "Features:Map:Layer:2:0",
            styleOrder: 0,
            lod: 7,
          },
        ],
      ),
    ).toThrow("exactly one contribution");
  });

  it("releases a new contribution when reservation allocation fails", () => {
    const { scene } = createScene();
    (scene as unknown as { nextActivationToken: number }).nextActivationToken =
      0x00ff_ffff;

    expect(() =>
      scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: "failed",
            mapTileKey: "Features:Map:Layer:1:0",
            styleOrder: 0,
            lod: 7,
          },
        ],
      ),
    ).toThrow("exhausted its 24-bit contribution activation tokens");

    expect(
      (
        scene as unknown as {
          contributionByIdentity: Map<string, unknown>;
          contributionSlots: { highWaterRecord: number };
        }
      ).contributionByIdentity.size,
    ).toBe(0);
    expect(
      (
        scene as unknown as {
          contributionSlots: { highWaterRecord: number };
        }
      ).contributionSlots.highWaterRecord,
    ).toBe(0);
  });

  it("publishes a fragmented revision only after its final fragment", () => {
    const { scene } = createScene();
    const reservation = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "fragmented",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    const first = pointPacket(reservation, { featureId: "Road.1" });
    const firstView = new DataView(first.buffer);
    firstView.setUint32(12, 0, true);
    firstView.setUint32(24, 0, true);
    firstView.setUint32(36, 2, true);
    firstView.setUint32(100, 0, true);
    firstView.setUint32(156, 0, true);
    firstView.setUint32(
      GPU_RENDER_PACKET_HEADER_BYTES + STREAM_BYTES + 32,
      0,
      true,
    );
    firstView.setUint32(
      GPU_RENDER_PACKET_HEADER_BYTES + STREAM_BYTES + 48,
      0,
      true,
    );
    const final = pointPacket(reservation, { featureId: "Road.1" });
    const finalView = new DataView(final.buffer);
    finalView.setUint32(24, 1, true);
    finalView.setUint32(36, 2, true);
    finalView.setUint32(76, 0, true);
    finalView.setUint32(92, 0, true);
    finalView.setUint32(
      GPU_RENDER_PACKET_HEADER_BYTES + STREAM_BYTES + 24,
      0,
      true,
    );

    expect(scene.applyPacket(first, reservation)).toBeNull();
    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 0,
      pickingHighWater: 0,
    });
    expect(scene.resolvePick(0)).toEqual([]);

    expect(scene.applyPacket(final, reservation)).toMatchObject({
      appliedContributions: 1,
    });
    scene.finishRender(reservation);
    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 1,
      stores: [{ highWaterRecords: 1 }],
      pickingHighWater: 1,
    });
    expect(scene.resolvePick(0)).toEqual([
      {
        mapTileKey: "Features:Map:Layer:1:0",
        featureId: "Road.1",
      },
    ]);
  });

  it("exposes authored z-index and primitive order for one picked object", () => {
    const { scene } = createScene();
    const reservation = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "ordered",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    scene.applyPacket(
      pointPacket(reservation, {
        featureId: "Road.1",
        zIndex: 12.5,
        presentationPrimitiveOrder: 2,
      }),
      reservation,
    );
    scene.finishRender(reservation);

    expect(scene.pickOrder(0)).toEqual({
      styleOrder: 0,
      zIndex: 12.5,
      primitiveOrder: 2,
    });
  });

  it("rolls back an incomplete fragmented revision on task release", () => {
    const { scene } = createScene();
    const reservation = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "fragmented",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    const first = pointPacket(reservation);
    const view = new DataView(first.buffer);
    view.setUint32(12, 0, true);
    view.setUint32(36, 2, true);

    expect(scene.applyPacket(first, reservation)).toBeNull();
    scene.finishRender(reservation);
    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 0,
      materialCount: 0,
      stores: [],
    });
  });

  it("consolidates tiles and origins into one material store", () => {
    const { scene } = createScene();
    for (const [index, origin] of [
      [11, 48, 0],
      [12, 49, 0],
    ].entries()) {
      const reservation = scene.prepareRender(
        `origin-${index}`,
        origin as [number, number, number],
        [
          {
            identity: `tile-${index}`,
            mapTileKey: `Features:Map:Layer:${index}:0`,
            styleOrder: 3,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation), reservation);
      scene.finishRender(reservation);
    }

    expect(scene.snapshot()).toMatchObject({
      materialCount: 1,
      activeContributionCount: 2,
      activeOriginCount: 2,
      stores: [{ highWaterRecords: 2, fragmentedRecords: 0 }],
    });
    expect(scene.materialStores()).toHaveLength(1);
  });

  it("enables semantic compositing only when both roles reach the same presentation", () => {
    const { scene } = createScene();
    const install = (identity: string, flags: number) => {
      const reservation = scene.prepareRender("origin", [11, 48, 0], [
        { identity, mapTileKey: identity, styleOrder: 0, lod: 7 },
      ]);
      scene.applyPacket(pointPacket(reservation, { materialKey: BigInt(flags), materialFlags: flags }), reservation);
      scene.finishRender(reservation);
    };
    install("road", GpuMaterialFlag.DepthTest);
    install("overlay", GpuMaterialFlag.SemanticOverlay);
    scene.publishPresentation();
    expect(scene.hasSemanticOverlays).toBe(false);
    install("support", GpuMaterialFlag.SemanticSupport);
    expect(scene.hasSemanticOverlays).toBe(false);
    scene.publishPresentation();
    expect(scene.hasSemanticOverlays).toBe(true);
    scene.removeContribution("support");
    expect(scene.hasSemanticOverlays).toBe(true);
    scene.publishPresentation();
    expect(scene.hasSemanticOverlays).toBe(false);
    install("support", GpuMaterialFlag.SemanticSupport);
    scene.removeContribution("overlay");
    scene.publishPresentation();
    expect(scene.hasSemanticOverlays).toBe(false);
  });

  it("partitions draw buffers by bounded style order rather than by tile", () => {
    const { scene } = createScene();
    for (const styleOrder of [7, 2]) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `style-${styleOrder}`,
            mapTileKey: `Features:Map:Layer:${styleOrder}:0`,
            styleOrder,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation), reservation);
      scene.finishRender(reservation);
    }

    expect(scene.snapshot()).toMatchObject({
      materialCount: 2,
      activeContributionCount: 2,
      activeOriginCount: 1,
    });
    expect(
      scene
        .materialStores()
        .map((store) => store.styleOrder)
        .sort(),
    ).toEqual([2, 7]);
  });

  it("partitions authored concrete rules without making tiles draw buckets", () => {
    const { scene } = createScene();
    for (const renderOrder of [7, 2]) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `rule-${renderOrder}`,
            mapTileKey: `Features:Map:Layer:${renderOrder}:0`,
            styleOrder: 3,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, {
          materialKey: BigInt(renderOrder),
          renderOrder,
        }),
        reservation,
      );
      scene.finishRender(reservation);
    }

    expect(
      scene
        .materialStores()
        .map((store) => store.renderOrder)
        .sort(),
    ).toEqual([2, 7]);
  });

  it("globally ranks exact z values at the presentation boundary", () => {
    const { device, scene } = createScene();
    for (const [index, zIndex] of [65535, 65535.0001].entries()) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `z-${index}`,
            mapTileKey: `Features:Map:Layer:${index}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation, { zIndex }), reservation);
      scene.finishRender(reservation);
    }

    expect(new Set(new Float32Array([65535, 65535.0001])).size).toBe(1);
    expect(scene.snapshot().zIndexHighWater).toBe(2);
    scene.publishPresentation();
    expect(publishedOrder(device, 1)[0]).toBeGreaterThan(publishedOrder(device, 0)[0]);
  });

  it("assigns matching semantic ties the same depth across tile contributions", () => {
    const { device, scene } = createScene();
    for (const tileId of [1, 2]) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `tile-${tileId}`,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, {
          featureId: `Road.${tileId}`,
          zIndex: 10,
          depthTieKey: 17,
        }),
        reservation,
      );
      scene.finishRender(reservation);
    }

    scene.publishPresentation();
    expect(publishedOrder(device, 0)[0]).toBe(publishedOrder(device, 1)[0]);
    expect(publishedOrder(device, 0)[1]).toBe(0);
    expect(publishedOrder(device, 1)[1]).toBe(0);
    const contributionTexture = activeTexture(
      device,
      "erdblick-gpu-contribution-table",
    );
    const contributions = contributionTexture.values;
    expect(contributions[1]).toBe(7);
    expect(contributions[5]).toBe(7);
  });

  it("separates distinct semantic ties at the same authored depth", () => {
    const { device, scene } = createScene();
    for (const [tileId, depthTieKey] of [
      [1, 17],
      [2, 18],
    ]) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `tile-${tileId}`,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, {
          zIndex: 10,
          depthTieKey,
        }),
        reservation,
      );
      scene.finishRender(reservation);
    }

    scene.publishPresentation();
    expect(publishedOrder(device, 0)[0]).not.toBe(publishedOrder(device, 1)[0]);
  });

  it("does not invent tie depth for un-authored geometry", () => {
    const { device, scene } = createScene();
    const install = (
      identity: string,
      tileId: number,
      depthTieKey: number,
      zIndex = Number.NaN,
    ) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, { zIndex, depthTieKey }),
        reservation,
      );
      scene.finishRender(reservation);
    };
    install("un-authored-a", 1, 17);
    install("un-authored-b", 2, 18);
    install("authored", 3, 19, 10);

    scene.publishPresentation();
    expect(publishedOrder(device, 0)[0]).toBe(publishedOrder(device, 1)[0]);
    expect(publishedOrder(device, 2)[0]).toBeGreaterThan(publishedOrder(device, 0)[0]);
  });

  it("retains tie separation when many unrelated authored depths consume the scene", () => {
    const { device, scene } = createScene();
    const install = (
      identity: string,
      tileId: number,
      zIndex: number,
      depthTieKey: number,
    ) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, {
          zIndex,
          depthTieKey,
        }),
        reservation,
      );
      scene.finishRender(reservation);
    };
    const tiedCount = 5;
    for (let index = 0; index < tiedCount; ++index) {
      install(`tied-${index}`, index + 1, 0, 16 + index);
    }
    for (let zIndex = 1; zIndex <= 4096; zIndex++) {
      install(`unique-${zIndex}`, zIndex + tiedCount, zIndex, 0);
    }

    scene.publishPresentation();
    const tiedOffsets = Array.from(
      { length: tiedCount },
      (_, index) => publishedOrder(device, index)[0],
    );
    expect(new Set(tiedOffsets).size).toBe(tiedCount);
    expect(publishedOrder(device, tiedCount)[0]).toBeGreaterThan(Math.max(...tiedOffsets));
  });

  it("bounds dense depth ranks without collapsing isolated authored tiers", () => {
    const { device, scene } = createScene();
    const zIndices = [
      -20,
      -19,
      ...Array.from({ length: 4097 }, (_, index) => index * 0.0001),
    ];
    zIndices.forEach((zIndex, index) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `dense-${index}`,
            mapTileKey: `Features:Map:Layer:${index}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation, { zIndex }), reservation);
      scene.finishRender(reservation);
    });

    scene.publishPresentation();
    const offsets = zIndices.map((_, index) => publishedOrder(device, index)[0]);
    expect(new Set(offsets).size).toBeLessThanOrEqual(4096);
    expect(offsets[0]).toBeLessThan(offsets[1]);
    expect(offsets[1]).toBeLessThan(offsets[2]);
    expect(offsets.at(-1)).toBeGreaterThan(offsets[2]);
  });

  it("preserves sparse ranks above a dense authored band", () => {
    const { device, scene } = createScene();
    const lowTier = Array.from(
      { length: 4097 },
      (_, index) => index * 0.0001,
    );
    const highTier = Array.from(
      { length: 8 },
      (_, index) => 65536 + (index + 1) / 32,
    );
    const zIndices = [...lowTier, ...highTier];
    zIndices.forEach((zIndex, index) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `tier-${index}`,
            mapTileKey: `Features:Map:Layer:${index}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation, { zIndex }), reservation);
      scene.finishRender(reservation);
    });

    scene.publishPresentation();
    const offsets = zIndices.map((_, index) => publishedOrder(device, index)[0]);
    const distinctOffsets = [...new Set(offsets)].sort(
      (left, right) => left - right,
    );
    const spacings = distinctOffsets
      .slice(1)
      .map((offset, index) => offset - distinctOffsets[index]);
    const minimumSpacing = Math.min(...spacings);
    const tierSpacing =
      offsets[lowTier.length] - offsets[lowTier.length - 1];
    expect(tierSpacing / minimumSpacing).toBeGreaterThanOrEqual(7.9);
    expect(new Set(offsets.slice(lowTier.length)).size).toBe(highTier.length);
  });

  it("keeps contribution and z-index lookups unchanged until publication", () => {
    const { device, scene } = createScene();
    const install = (identity: string, tileId: number) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation, { zIndex: 10 }), reservation);
      scene.finishRender(reservation);
    };

    install("first", 1);
    expect(
      device.textures.filter(
        (texture) => texture.id === "erdblick-gpu-contribution-table",
      ),
    ).toHaveLength(0);
    expect(
      device.textures.filter(
        (texture) => texture.id === "erdblick-gpu-z-index-table",
      ),
    ).toHaveLength(0);
    install("second", 2);

    expect(
      device.textures.filter(
        (texture) => texture.id === "erdblick-gpu-contribution-table",
      ),
    ).toHaveLength(0);
    expect(
      device.textures.filter(
        (texture) => texture.id === "erdblick-gpu-z-index-table",
      ),
    ).toHaveLength(0);
    scene.publishPresentation();
    expect(
      activeTexture(device, "erdblick-gpu-contribution-table"),
    ).toBeTruthy();
    expect(activeTexture(device, "erdblick-gpu-z-index-table")).toBeTruthy();
  });

  it("batches nearby order addresses without disturbing gaps or reversing overlapping updates", () => {
    const { device, scene } = createScene();
    const addresses = scene["orderAddressLookup"];
    const width = GPU_SCENE_LOOKUP_WIDTH;
    addresses.setRange(0, new Float32Array(4 * width).fill(7));
    const texture = activeTexture(device, "erdblick-gpu-order-addresses");
    const writes = texture.writes.length;
    addresses.setRanges([
      { firstSlot: width, values: new Float32Array(2 * width + 2).fill(5) },
      { firstSlot: width - 3, values: [9] },
      { firstSlot: width - 1, values: [2, 1] },
      { firstSlot: 4 * width - 1, values: [3] },
    ]);
    // One partial row, two full rows together, a tail and one distant slot.
    expect(texture.writes.length - writes).toBe(4);
    expect([...texture.values.slice(width - 3, width + 2)]).toEqual([9, 7, 2, 1, 5]);
    expect([...texture.values.slice(3 * width, 3 * width + 3)]).toEqual([5, 5, 7]);
    expect(texture.values.at(-1)).toBe(3);
  });

  it("uploads only an address when a tile reuses an existing order", () => {
    const { device, scene } = createScene();
    const install = (identity: string, tileId: number) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation, { zIndex: 10 }), reservation);
      scene.finishRender(reservation);
    };
    install("first", 1);
    install("second", 2);
    scene.publishPresentation();
    const texture = activeTexture(device, "erdblick-gpu-z-index-table");
    const writeCount = texture.writes.length;
    const addresses = activeTexture(device, "erdblick-gpu-order-addresses");
    const addressWrites = addresses.writes.length;

    install("third", 3);
    scene.publishPresentation();

    expect(activeTexture(device, "erdblick-gpu-z-index-table")).toBe(texture);
    expect(texture.writes).toHaveLength(writeCount);
    expect(addresses.writes).toHaveLength(addressWrites + 1);
    expect(addresses.writes.at(-1)).toMatchObject({
      data: { byteLength: 4 },
      options: { x: 2, y: 0, width: 1, height: 1 },
    });
    expect(scene.snapshot()).toMatchObject({
      lastContributionLookupRows: 1,
      lastZIndexLookupRows: 0,
    });
  });

  it("rewrites only signatures affected by a real order-domain change", () => {
    const { device, scene } = createScene();
    const install = (identity: string, tileId: number, zIndex: number) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation, { zIndex }), reservation);
      scene.finishRender(reservation);
    };
    install("lower", 1, 10);
    install("upper", 2, 20);
    scene.publishPresentation();
    const texture = activeTexture(device, "erdblick-gpu-z-index-table");
    const writeCount = texture.writes.length;

    install("middle", 3, 15);
    scene.publishPresentation();

    expect(texture.writes).toHaveLength(writeCount + 1);
    expect(texture.writes.at(-1)).toMatchObject({
      data: { byteLength: 32 },
      options: { x: 1, y: 0, width: 2, height: 1 },
    });
    expect(scene.snapshot().lastZIndexLookupRows).toBe(2);
  });

  it("shares worker owner keys while retained and gives a reopened tile fresh keys", () => {
    const { scene } = createScene();
    const request = () => scene.prepareRender("tile origin", [11, 48, 0], [
      { identity: "road style", mapTileKey: "tile", styleOrder: 0, lod: 7 },
    ]);
    const first = request();
    const replacement = request();
    expect(first.origin.key).toBe(replacement.origin.key);
    expect(first.contributions[0].key).toBe(replacement.contributions[0].key);
    scene.finishRender(first);
    scene.finishRender(replacement);
    scene.removeContribution("road style");
    const reopened = request();
    expect(reopened.origin.slot).toBe(first.origin.slot);
    expect(reopened.origin.key).not.toBe(first.origin.key);
    expect(reopened.contributions[0].key).not.toBe(first.contributions[0].key);
    scene.finishRender(reopened);
  });

  it("rejects a superseded packet without replacing the visible revision", () => {
    const { scene } = createScene();
    const input = [
      {
        identity: "tile",
        mapTileKey: "Features:Map:Layer:1:0",
        styleOrder: 0,
        lod: 7,
      },
    ];
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(pointPacket(initial, { pointByte: 1 }), initial);
    scene.finishRender(initial);
    const stale = scene.prepareRender("origin", [11, 48, 0], input);
    const current = scene.prepareRender("origin", [11, 48, 0], input);

    expect(
      scene.applyPacket(pointPacket(stale, { pointByte: 2 }), stale),
    ).toMatchObject({ appliedContributions: 0 });
    expect(scene.snapshot().activeContributionCount).toBe(1);
    expect(
      scene.applyPacket(pointPacket(current, { pointByte: 3 }), current),
    ).toMatchObject({ appliedContributions: 1 });
    scene.finishRender(stale);
    scene.finishRender(current);
    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 1,
      activeOriginCount: 1,
    });
  });

  it("preserves the prior revision when packet validation fails", () => {
    const { scene } = createScene();
    const input = [
      {
        identity: "tile",
        mapTileKey: "Features:Map:Layer:1:0",
        styleOrder: 0,
        lod: 7,
      },
    ];
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(pointPacket(initial), initial);
    scene.finishRender(initial);
    const replacement = scene.prepareRender("origin", [11, 48, 0], input);
    const corrupt = pointPacket(replacement);
    corrupt[0] = 0;

    expect(() => scene.applyPacket(corrupt, replacement)).toThrow(/magic/);
    scene.finishRender(replacement);
    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 1,
      activeOriginCount: 1,
      stores: [{ highWaterRecords: 1 }],
    });
  });

  it("keeps the active revision isolated from a failed replacement upload", () => {
    const { device, scene } = createScene();
    const input = [
      {
        identity: "tile",
        mapTileKey: "Features:Map:Layer:1:0",
        styleOrder: 0,
        lod: 7,
      },
    ];
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(
      pointPacket(initial, {
        featureId: "Road.1",
        label: "Main Street",
      }),
      initial,
    );
    scene.finishRender(initial);

    const replacement = scene.prepareRender("origin", [11, 48, 0], input);
    expect(replacement.contributions[0].slot).not.toBe(
      initial.contributions[0].slot,
    );
    device.buffers.at(-1)!.failNextWrite = true;
    expect(() =>
      scene.applyPacket(pointPacket(replacement), replacement),
    ).toThrow(/Synthetic buffer/);
    scene.finishRender(replacement);

    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 1,
      activeOriginCount: 1,
      pickingHighWater: 1,
      labels: 1,
      stores: [{ highWaterRecords: 1 }],
    });
    expect(scene.resolvePick(0)).toEqual([
      {
        mapTileKey: "Features:Map:Layer:1:0",
        featureId: "Road.1",
      },
    ]);
    expect(scene.labels()).toMatchObject([{ text: "Main Street" }]);

    const retry = scene.prepareRender("origin", [11, 48, 0], input);
    expect(retry.contributions[0].slot).toBe(replacement.contributions[0].slot);
    scene.finishRender(retry);
  });

  it("poisons the scene when an in-place exact-order upload fails", () => {
    const { fatal, scene } = createScene();
    const input = [
      {
        identity: "tile",
        mapTileKey: "Features:Map:Layer:1:0",
        styleOrder: 0,
        lod: 7,
      },
    ];
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(
      pointPacket(initial, {
        featureId: "Road.1",
        zIndex: 10,
      }),
      initial,
    );
    scene.finishRender(initial);
    scene.publishPresentation();
    const presentedRevision = scene.presentationRevision;
    const presentedContribution = scene.contributionTexture;
    const presentedZIndex = scene.zIndexTexture;
    const replacement = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(
      pointPacket(replacement, { featureId: "Road.2", zIndex: 20 }),
      replacement,
    );
    scene.finishRender(replacement);
    (presentedZIndex as unknown as FakeTexture).failNextWrite = true;

    expect(scene.publishPresentation()).toBe(false);

    expect(scene.presentationRevision).toBe(presentedRevision);
    expect(scene.contributionTexture).toBe(presentedContribution);
    expect(scene.zIndexTexture).toBe(presentedZIndex);
    expect(fatal).toHaveBeenCalledOnce();
    expect(scene.snapshot().fatalPresentationFailures).toBe(1);
    expect(fatal.mock.calls[0][0]).toEqual(
      expect.objectContaining({ message: "Synthetic texture upload failure." }),
    );
    expect(scene.publishPresentation()).toBe(false);
    expect(fatal).toHaveBeenCalledOnce();
    expect(() => scene.prepareRender("origin", [11, 48, 0], input)).toThrow(
      /poisoned/,
    );
    expect(scene.snapshot()).toMatchObject({
      activeContributionCount: 1,
      pickingHighWater: 2,
      zIndexHighWater: 2,
    });
  });

  it("poisons the scene when initial lookup allocation fails", () => {
    const { device, fatal, scene } = createScene();
    const input = [
      {
        identity: "tile",
        mapTileKey: "Features:Map:Layer:1:0",
        styleOrder: 0,
        lod: 7,
      },
    ];
    const reservation = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(pointPacket(reservation, { zIndex: 10 }), reservation);
    scene.finishRender(reservation);
    device.failNextTextureWriteId = "erdblick-gpu-contribution-table";

    expect(scene.publishPresentation()).toBe(false);

    expect(scene.presentationRevision).toBe(0);
    expect(fatal).toHaveBeenCalledOnce();
  });

  it("poisons the scene when predecessor deactivation fails", () => {
    const { device, fatal, scene } = createScene();
    const input = [
      {
        identity: "tile",
        mapTileKey: "Features:Map:Layer:1:0",
        styleOrder: 0,
        lod: 7,
      },
    ];
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(
      pointPacket(initial, {
        featureId: "Road.1",
        zIndex: 10,
      }),
      initial,
    );
    scene.finishRender(initial);
    scene.publishPresentation();
    const presentedRevision = scene.presentationRevision;
    const contributionLookup = activeTexture(
      device,
      "erdblick-gpu-contribution-table",
    );
    const replacement = scene.prepareRender("origin", [11, 48, 0], input);

    scene.applyPacket(
      pointPacket(replacement, {
        featureId: "Road.2",
        zIndex: 10,
      }),
      replacement,
    );
    scene.finishRender(replacement);
    contributionLookup.failNextWrite = true;

    expect(scene.publishPresentation()).toBe(false);
    expect(scene.presentationRevision).toBe(presentedRevision);
    expect(contributionLookup.destroyed).toBe(false);
    expect(fatal).toHaveBeenCalledOnce();
  });

  it("recovers fatally after a later range fails in one in-place batch", () => {
    const { device, fatal, scene } = createScene();
    const input = (identity: string, tileId: number) => [
      {
        identity,
        mapTileKey: `Features:Map:Layer:${tileId}:0`,
        styleOrder: 0,
        lod: 7,
      },
    ];
    // Leave enough retained slots between the old and new revisions that
    // publication still requires two separate writes after range batching.
    for (let tileId = 1; tileId <= 32; ++tileId) {
      const identity = tileId === 1 ? "replace" : "retained-" + tileId;
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        input(identity, tileId),
      );
      scene.applyPacket(pointPacket(reservation, { zIndex: 10 }), reservation);
      scene.finishRender(reservation);
    }
    scene.publishPresentation();
    const presentedRevision = scene.presentationRevision;
    const texture = activeTexture(device, "erdblick-gpu-contribution-table");
    const writeCount = texture.writes.length;
    const replacement = scene.prepareRender(
      "origin",
      [11, 48, 0],
      input("replace", 1),
    );
    scene.applyPacket(pointPacket(replacement, { zIndex: 10 }), replacement);
    scene.finishRender(replacement);
    texture.successfulWritesBeforeFailure = 1;

    expect(scene.publishPresentation()).toBe(false);

    expect(texture.writes).toHaveLength(writeCount + 1);
    expect(scene.presentationRevision).toBe(presentedRevision);
    expect(fatal).toHaveBeenCalledOnce();
  });

  it.each([false, true])("publishes a storage generation when inactive staging grows a shared buffer (presented: %s)", (presented) => {
    const { device, redraw, scene } = createScene();
    for (let index = 0; index < 64; ++index) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity: `retained-${index}`,
            mapTileKey: `Features:Map:Layer:${index}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, {
          pointByte: index + 1,
        }),
        reservation,
      );
      scene.finishRender(reservation);
    }
    if (presented) scene.publishPresentation();
    const store = scene.materialStores()[0].store;
    const oldBuffer = store.buffer as unknown as FakeBuffer;
    const oldRevision = scene.revision;
    const staging = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "staging",
          mapTileKey: "Features:Map:Layer:64:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    const firstFragment = pointPacket(staging, { pointByte: 99 });
    const view = new DataView(firstFragment.buffer);
    view.setUint32(12, 0, true);
    view.setUint32(36, 2, true);

    expect(scene.applyPacket(firstFragment, staging)).toBeNull();

    const newBuffer = store.buffer as unknown as FakeBuffer;
    expect(newBuffer).not.toBe(oldBuffer);
    expect(oldBuffer.destroyed).toBe(!presented);
    if (presented) {
      scene.releaseRetiredPresentationResources();
      expect(oldBuffer.destroyed).toBe(false);
      scene.publishPresentation();
      scene.releaseRetiredPresentationResources();
      expect(oldBuffer.destroyed).toBe(true);
    }
    expect(newBuffer.bytes[0]).toBe(oldBuffer.bytes[0]);
    expect(store.bufferRevision).toBe(2);
    expect(scene.revision).toBe(oldRevision + 1);
    expect(redraw).toHaveBeenLastCalledWith("GPU material buffer replaced");
    expect(scene.snapshot().activeContributionCount).toBe(64);

    scene.finishRender(staging);
    expect(store.highWaterRecord).toBe(64);
    expect(device.buffers).toHaveLength(2);
  });

  it("retains a presented lookup texture while staging grows its allocation", () => {
    const { scene } = createScene();
    const install = (index: number) => {
      const reservation = scene.prepareRender(
        `origin-${index}`,
        [11 + index / 1000, 48, 0],
        [
          {
            identity: `tile-${index}`,
            mapTileKey: `Features:Map:Layer:${index}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation), reservation);
      scene.finishRender(reservation);
    };
    for (let index = 0; index < 512; ++index) {
      install(index);
    }
    scene.publishPresentation();
    const presented = scene.originTexture as unknown as FakeTexture;

    install(512);

    expect(scene.originTexture).toBe(presented);
    expect(presented.destroyed).toBe(false);
    scene.publishPresentation();
    expect(scene.originTexture).not.toBe(presented);
    expect(presented.destroyed).toBe(false);
    scene.releaseRetiredPresentationResources();
    expect(presented.destroyed).toBe(true);
  });

  it("reuses retired ranges in a nonempty buffer without allocating another buffer", () => {
    const {scene, device} = createScene();
    const install = (identity: string) => {
      const reservation = scene.prepareRender("origin", [11, 48, 0], [{
        identity, mapTileKey: `Features:Map:Cloud:${identity}:0`, styleOrder: 0, lod: 7,
      }]);
      scene.applyPacket(pointPacket(reservation), reservation);
      scene.finishRender(reservation);
      scene.publishPresentation();
      scene.releaseRetiredPresentationResources();
    };
    install("first");
    install("second");
    const allocated = scene.snapshot().stores[0].allocatedBytes;
    const buffer = device.buffers[0];
    try {
      scene.removeContribution("first");
      scene.publishPresentation();
      scene.releaseRetiredPresentationResources();
      expect(scene.snapshot().stores[0].allocatedBytes).toBe(allocated);
      expect(buffer.destroyed).toBe(false);
      install("third");
      expect(scene.snapshot().activeContributionCount).toBe(2);
      expect(device.buffers).toHaveLength(1);
      expect(scene.snapshot().stores[0].allocatedBytes).toBe(allocated);
    } finally {
      scene.destroy();
    }
  });

  it("reclaims an empty material buffer after removed contributions leave the presentation", () => {
    const {scene, device} = createScene();
    const reservation = scene.prepareRender("origin", [11, 48, 0], [{
      identity: "cloud", mapTileKey: "Features:Map:Cloud:1:0", styleOrder: 0, lod: 7,
    }]);
    scene.applyPacket(pointPacket(reservation), reservation);
    scene.finishRender(reservation);
    scene.publishPresentation();
    const buffer = device.buffers[0];
    scene.removeContributions(["cloud"]);
    expect(buffer.destroyed).toBe(false);
    scene.releaseRetiredPresentationResources();
    expect(buffer.destroyed).toBe(false);
    scene.publishPresentation();
    expect(buffer.destroyed).toBe(false);
    scene.releaseRetiredPresentationResources();
    expect(buffer.destroyed).toBe(true);
    expect(scene.snapshot().stores).toHaveLength(0);
    scene.destroy();
  });

  it("rejects late worker reservations after context-owned resources die", () => {
    const { scene } = createScene();
    const reservation = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "tile",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );

    expect(scene.accepts(reservation)).toBe(true);
    scene.destroy();
    expect(scene.accepts(reservation)).toBe(false);
    scene.finishRender(reservation);
  });

  it("recycles contribution and origin slots only after all owners release", () => {
    const { scene } = createScene();
    const first = scene.prepareRender(
      "first-origin",
      [11, 48, 0],
      [
        {
          identity: "first-tile",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    scene.applyPacket(pointPacket(first), first);
    scene.finishRender(first);
    scene.publishPresentation();
    expect(scene.removeContribution("first-tile")).toBe(false);
    scene.publishPresentation();

    const second = scene.prepareRender(
      "second-origin",
      [12, 49, 0],
      [
        {
          identity: "second-tile",
          mapTileKey: "Features:Map:Layer:2:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    expect(second.origin.slot).toBe(first.origin.slot);
    expect(second.contributions[0].slot).toBe(first.contributions[0].slot);
    scene.finishRender(second);
  });

  it("keeps stale holes inert when their contribution slot is recycled", () => {
    const { device, scene } = createScene();
    const install = (
      identity: string,
      tileId: number,
      materialKey: bigint,
      pointByte: number,
    ) => {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(
        pointPacket(reservation, {
          materialKey,
          pointByte,
        }),
        reservation,
      );
      scene.finishRender(reservation);
      return reservation;
    };
    const stale = install("stale", 1, 7n, 31);
    install("retained", 2, 7n, 47);
    scene.publishPresentation();
    const oldStore = device.buffers.at(-1)!;
    const oldStoreView = new DataView(
      oldStore.bytes.buffer,
      oldStore.bytes.byteOffset,
      oldStore.bytes.byteLength,
    );
    const oldRecordWord = oldStoreView.getUint32(36, true);

    scene.removeContribution("stale");
    expect(oldStoreView.getUint32(36, true)).toBe(oldRecordWord);
    scene.publishPresentation();
    const contributionTexture = activeTexture(
      device,
      "erdblick-gpu-contribution-table",
    );
    const writesBeforePublication = contributionTexture.writes.length;

    const replacement = install("replacement", 3, 8n, 59);
    expect(replacement.contributions[0].slot).toBe(stale.contributions[0].slot);
    expect(replacement.contributions[0].activationToken).not.toBe(
      stale.contributions[0].activationToken,
    );
    expect(oldRecordWord >>> 8).toBe(stale.contributions[0].activationToken);
    expect(contributionTexture.writes.length).toBe(writesBeforePublication);

    scene.publishPresentation();
    expect(contributionTexture.writes.length).toBeGreaterThan(
      writesBeforePublication,
    );
    const publishedTexture = activeTexture(
      device,
      "erdblick-gpu-contribution-table",
    );
    expect(publishedTexture).toBe(contributionTexture);
    const publishedValues = publishedTexture.values;
    const publishedToken =
      publishedValues[replacement.contributions[0].slot * 4 + 2];
    expect(publishedToken).toBe(replacement.contributions[0].activationToken);
  });

  it("retains exact picking and reports label ownership changes", () => {
    const { scene } = createScene();
    const reservation = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "tile",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 7,
        },
      ],
    );
    const packet = pointPacket(reservation, {
      featureId: "Road.1",
      label: "Main Street",
    });
    const result = scene.applyPacket(packet, reservation);
    scene.finishRender(reservation);
    scene.publishPresentation();

    expect(result).not.toBeNull();
    expect(result!.labelsChanged).toBe(true);
    expect(scene.labels()).toMatchObject([
      {
        text: "Main Street",
        styleOrder: 0,
        minLod: 0,
      },
    ]);
    expect(
      (
        scene as unknown as {
          picks: Map<number, unknown>;
        }
      ).picks.size,
    ).toBe(0);
    packet.fill(0);
    expect(scene.resolvePick(0)).toEqual([
      {
        mapTileKey: "Features:Map:Layer:1:0",
        featureId: "Road.1",
      },
    ]);
    expect(
      (
        scene as unknown as {
          picks: Map<number, unknown>;
        }
      ).picks.size,
    ).toBe(1);
    expect(scene.removeContribution("tile")).toBe(true);
    expect(scene.labels()).toEqual([]);
    expect(scene.resolvePick(0)).toEqual([
      {
        mapTileKey: "Features:Map:Layer:1:0",
        featureId: "Road.1",
      },
    ]);
    scene.publishPresentation();
    expect(scene.resolvePick(0)).toEqual([]);
  });

  it("updates data-driven geometry and label LOD without replacing a contribution", () => {
    const { device, redraw, scene } = createScene();
    const reservation = scene.prepareRender(
      "origin",
      [11, 48, 0],
      [
        {
          identity: "tile",
          mapTileKey: "Features:Map:Layer:1:0",
          styleOrder: 0,
          lod: 2,
        },
      ],
    );
    scene.applyPacket(
      pointPacket(reservation, {
        label: "Detailed",
        minimumLod: 4,
      }),
      reservation,
    );
    scene.finishRender(reservation);
    scene.publishPresentation();
    const zIndexTextureCount = device.textures.filter(
      (texture) => texture.id === "erdblick-gpu-z-index-table",
    ).length;

    expect(scene.labels()).toEqual([]);
    expect(scene.setContributionLod("tile", 3.5)).toBe(true);
    expect(scene.labels()).toMatchObject([{ text: "Detailed", minLod: 4 }]);
    expect(redraw).toHaveBeenCalledWith("GPU contribution LOD changed");

    scene.publishPresentation();
    expect(
      device.textures.filter(
        (texture) => texture.id === "erdblick-gpu-z-index-table",
      ),
    ).toHaveLength(zIndexTextureCount);
    const table = activeTexture(device, "erdblick-gpu-contribution-table");
    const values = table.values;
    expect(values[reservation.contributions[0].slot * 4 + 1]).toBe(3.5);
    expect(scene.setContributionLod("tile", 3.5)).toBe(false);
  });

  it("highlights an already-picked vertex in every authored channel and drops retired rows", () => {
    const { scene } = createScene();
    const target = {mapTileKey: "Features:Map:Layer:1:0", featureId: "Lane.2:shapepoint#1.0@survey"};
    const identities = new Set(["tile"]);
    const input = [{identity: "tile", mapTileKey: target.mapTileKey, styleOrder: 0, lod: 7}];
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    const packet = pointPacket(initial, {
      featureId: target.featureId, label: "curvature", separateLabelPick: true,
    });
    const find = vi.fn(initial.contributions[0].findPickReferences);
    initial.contributions[0].findPickReferences = find;
    scene.applyPacket(packet, initial);
    scene.finishRender(initial);
    scene.publishPresentation();

    // Pointer-picking the marker proves that this vertex is present. Its
    // label uses a separate row, which only a complete reverse lookup finds.
    expect(scene.resolvePick(0)).toEqual([target]);
    expect(scene.hasInteractionTarget(identities, target)).toBe(true);
    expect(find).not.toHaveBeenCalled();
    const keys = new Set<bigint>();
    expect(scene.interactionPicks(identities, [target], keys).map(row => row.globalPickIndex)).toEqual([0, 1]);
    expect(keys.size).toBeGreaterThan(0);
    expect(keys).toEqual(new Set(scene.materialStores().map(source => source.store.materialKey)));
    expect(scene.interactionPicks(identities, [target])).toHaveLength(2);
    expect(find).toHaveBeenCalledTimes(1);

    const replacement = scene.prepareRender("origin", [11, 48, 0], input);
    const nextPacket = pointPacket(replacement, {featureId: target.featureId});
    const findReplacement = vi.fn(replacement.contributions[0].findPickReferences);
    replacement.contributions[0].findPickReferences = findReplacement;
    scene.applyPacket(nextPacket, replacement);
    scene.finishRender(replacement);
    expect(scene.interactionPicks(identities, [target])).toHaveLength(1);
    expect(findReplacement).toHaveBeenCalledTimes(1);
    scene.removeContribution("tile");
    scene.publishPresentation();
    expect(scene.interactionPicks(identities, [target])).toEqual([]);
  });

  it("returns the original vertex position on a pick and retires it with the contribution", () => {
    const {scene} = createScene();
    const mapTileKey = "Features:Map:Layer:1:0";
    const vertexId = "Lane.2:shapepoint#1.2@survey";
    const position: [number, number, number] = [11, 48, 75];
    const reservation = scene.prepareRender("origin", [11, 48, 0], [
      {identity: "tile", mapTileKey, styleOrder: 0, lod: 7}
    ]);
    const packet = pointPacket(reservation, {featureId: vertexId});
    reservation.contributions[0].resolvePick = () => ({vertexId, position});
    scene.applyPacket(packet, reservation);
    scene.finishRender(reservation);
    scene.publishPresentation();
    expect(scene.resolvePick(0)).toEqual([{mapTileKey, featureId: vertexId, vertexPosition: position}]);
    scene.removeContribution("tile");
    scene.publishPresentation();
    expect(scene.resolvePick(0)).toEqual([]);
  });

  it("excludes a retiring same-identity pick from interaction presence", () => {
    const { scene } = createScene();
    const input = [{
      identity: "tile",
      mapTileKey: "Features:Map:Layer:1:0",
      styleOrder: 0,
      lod: 7,
    }];
    const target = {
      mapTileKey: "Features:Map:Layer:1:0",
      featureId: "Road.1:relation#2",
    };
    const identities = new Set(["tile"]);
    const initial = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(
      pointPacket(initial, { featureId: target.featureId }),
      initial,
    );
    scene.finishRender(initial);
    scene.publishPresentation();

    expect(scene.hasInteractionTarget(identities, target)).toBe(true);
    expect(scene.interactionPicks(identities, [target])).toHaveLength(1);

    const replacement = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(pointPacket(replacement), replacement);
    scene.finishRender(replacement);

    // The predecessor remains retained until presentation publication, but
    // semantic presence already follows the newly active contribution.
    expect(scene.hasInteractionTarget(identities, target)).toBe(false);
    expect(scene.interactionPicks(identities, [target])).toEqual([]);
  });

  it("aliases a merged relation row without changing ordinary pick semantics", () => {
    const { scene } = createScene();
    const canonical = "Lane.1:relation#3";
    const reverse = "Lane.2:relation#7";
    const target = {
      mapTileKey: "Features:Map:Layer:1:0",
      featureId: reverse,
    };
    const input = [{
      identity: "tile",
      mapTileKey: target.mapTileKey,
      styleOrder: 0,
      lod: 7,
    }];
    const reservation = scene.prepareRender("origin", [11, 48, 0], input);
    const packet = pointPacket(reservation, { featureId: canonical });
    reservation.contributions[0].findPickReferences = (featureId) =>
      featureId === reverse
        ? [{ channelOrdinal: 0, entryOrdinal: 0, endpointRole: 0 }]
        : [];
    scene.applyPacket(packet, reservation);
    scene.finishRender(reservation);

    const identities = new Set(["tile"]);
    expect(scene.hasInteractionTarget(identities, target)).toBe(true);
    expect(scene.interactionPicks(identities, [target])).toHaveLength(1);
    expect(scene.resolvePick(0)).toEqual([{
      mapTileKey: target.mapTileKey,
      featureId: canonical,
    }]);

    scene.removeContribution("tile");
    scene.publishPresentation();
    expect(scene.hasInteractionTarget(identities, target)).toBe(false);
  });

  it("indexes a located foreign target without replacing the source pick or retaining retired aliases", () => {
    const { scene } = createScene();
    const reference = {mapId: "Remote", typeId: "Road", id: {id: 9007199254740993n}};
    const alias = {...reference, id: {otherComposition: "same-road"}};
    const sourceKey = "Features:Source:Layer:1:0";
    const target = {mapTileKey: "Features:Remote:Road:2:0", featureId: "Road.9007199254740993"};
    const reservation = scene.prepareRender("origin", [11, 48, 0], [{
      identity: "tile", mapTileKey: sourceKey, styleOrder: 0, lod: 7
    }]);
    const packet = pointPacket(reservation, {featureId: "allocate-one-packed-pick"});
    reservation.contributions[0].resolvePick = () => [
      {featureReference: reference}, {featureReference: alias}
    ];
    scene.applyPacket(packet, reservation);
    scene.finishRender(reservation);
    const identities = new Set(["tile"]);
    const raw = scene.resolvePick(0);
    expect(raw).toEqual([
      {mapTileKey: sourceKey, featureReference: reference}, {mapTileKey: sourceKey, featureReference: alias}
    ]);
    expect(scene.hasInteractionTarget(identities, target)).toBe(false);
    scene.rememberLocatedPick(raw[0], [target]);
    scene.rememberLocatedPick(raw[1], [target]);
    expect(scene.hasInteractionTarget(identities, target)).toBe(true);
    expect(scene.interactionPicks(identities, [target])).toHaveLength(1);
    expect(scene.resolvePick(0)).toEqual(raw);

    const replacement = {...target, mapTileKey: "Features:Remote:Road:3:0"};
    scene.rememberLocatedPick(raw[0], [replacement]);
    expect(scene.hasInteractionTarget(identities, target)).toBe(true);
    scene.rememberLocatedPick(raw[1], []);
    expect(scene.hasInteractionTarget(identities, target)).toBe(false);
    expect(scene.hasInteractionTarget(identities, replacement)).toBe(true);
    scene.removeContribution("tile");
    scene.publishPresentation();
    expect(scene.hasInteractionTarget(identities, replacement)).toBe(false);
  });

  it("excludes admitted source rows which emitted no primitive", () => {
    const { scene } = createScene();
    const target = {
      mapTileKey: "Features:Map:Layer:1:0",
      featureId: "Lane.1",
    };
    const input = [{
      identity: "tile",
      mapTileKey: target.mapTileKey,
      styleOrder: 0,
      lod: 7,
    }];
    const reservation = scene.prepareRender("origin", [11, 48, 0], input);
    scene.applyPacket(
      pointPacket(reservation, {
        featureId: target.featureId,
        presentationPrimitiveOrder: 0,
      }),
      reservation,
    );
    scene.finishRender(reservation);

    expect(scene.hasInteractionTarget(new Set(["tile"]), target)).toBe(false);
    expect(scene.interactionPicks(new Set(["tile"]), [target])).toEqual([]);
  });

  it("removes a coverage delta with one scene revision and redraw", () => {
    const { scene, redraw } = createScene();
    for (const [identity, tileId] of [
      ["first", 1],
      ["second", 2],
    ] as const) {
      const reservation = scene.prepareRender(
        "origin",
        [11, 48, 0],
        [
          {
            identity,
            mapTileKey: `Features:Map:Layer:${tileId}:0`,
            styleOrder: 0,
            lod: 7,
          },
        ],
      );
      scene.applyPacket(pointPacket(reservation), reservation);
      scene.finishRender(reservation);
    }
    const revisionBeforeRemoval = scene.revision;
    redraw.mockClear();

    expect(scene.removeContributions(["first", "second"])).toBe(false);

    expect(scene.revision).toBe(revisionBeforeRemoval + 1);
    expect(scene.snapshot().activeContributionCount).toBe(0);
    expect(redraw).toHaveBeenCalledOnce();
    expect(redraw).toHaveBeenCalledWith("GPU scene contributions removed");
  });

  it("resolves and reuses one native object origin across presentations", () => {
    const { scene } = createScene();
    const input = (identity: string) => [{
      identity,
      mapTileKey: `Features:Map:Object/object/${identity}`,
      styleOrder: 0,
      lod: 7,
    }];
    const first = scene.prepareRender("object-origin", null, input("first"));
    const concurrent = scene.prepareRender(
      "object-origin",
      null,
      input("concurrent"),
    );
    const position: [number, number, number] = [11.25, 48.5, 321];

    scene.resolveRenderOrigin(first, position);
    scene.resolveRenderOrigin(concurrent, position);
    expect(first.origin.position).toEqual(position);
    expect(concurrent.origin.position).toEqual(position);
    scene.applyPacket(pointPacket(first), first);
    scene.applyPacket(pointPacket(concurrent), concurrent);
    scene.finishRender(first);
    scene.finishRender(concurrent);

    const later = scene.prepareRender("object-origin", null, input("later"));
    expect(later.origin.position).toEqual(position);
    expect(() => scene.resolveRenderOrigin(later, [12, 49, 0])).toThrow(
      /changed coordinates/,
    );
    scene.resolveRenderOrigin(later, position);
    scene.applyPacket(pointPacket(later), later);
    scene.finishRender(later);
    expect(scene.snapshot().activeContributionCount).toBe(3);
  });

  it("requires native object origins before admission, including zero", () => {
    const { scene } = createScene();
    const input = [{
      identity: "object",
      mapTileKey: "Features:Map:Object/object/0",
      styleOrder: 0,
      lod: 7,
    }];
    const unresolved = scene.prepareRender("object-origin", null, input);
    expect(() => scene.applyPacket(
      pointPacket(unresolved),
      unresolved,
    )).toThrow(/unresolved geometry origin/);
    scene.finishRender(unresolved);

    const zero = scene.prepareRender("object-origin", null, input);
    scene.resolveRenderOrigin(zero, [0, 0, 0]);
    expect(scene.applyPacket(pointPacket(zero), zero)).not.toBeNull();
    scene.finishRender(zero);
  });
});


describe("Drawing scene domains", () => {
  it("replaces only the edited feature's labels while a preview is present and restores them on removal", () => {
    const {scene} = createScene();
    const target={mapTileKey:'Features:Local:Drawing:object/0',featureId:'DrawingFeature.1'};
    const replacement={target,previewMapTileKey:'Features:Preview:Drawing:object/0'};
    const install=(identity:string,mapTileKey:string,featureId:string,text:string)=>{
      const reservation=scene.prepareRender(identity,[0,0,0],[{identity,mapTileKey,styleOrder:0,lod:7,presentationDomain:'drawing'}]);
      scene.applyPacket(pointPacket(reservation,{featureId,label:text,labelPick:true}),reservation);scene.finishRender(reservation);
    };
    const decoration=(featureId:string)=>formatFeatureInspectionTarget({scope:'attribute',baseFeatureId:featureId,attributeIndex:2,validityIndex:0});
    install('accepted',target.mapTileKey,decoration(target.featureId),'Old area');
    install('other',target.mapTileKey,decoration('DrawingFeature.2'),'Other area');
    expect(scene.labels('drawing',replacement).map(label=>label.text)).toEqual(['Old area','Other area']);
    install('preview',replacement.previewMapTileKey,'DrawingFeature.1','New area');
    expect(scene.labels('drawing',replacement).map(label=>label.text)).toEqual(['Other area','New area']);
    expect(scene.labels('drawing').map(label=>label.text)).toEqual(['Old area','Other area','New area']);
    install('preview',replacement.previewMapTileKey,'DrawingFeature.1','Moved area');
    expect(scene.labels('drawing',replacement).map(label=>label.text)).toEqual(['Other area','Moved area']);
    scene.removeContribution('preview');
    expect(scene.labels('drawing',replacement).map(label=>label.text)).toEqual(['Old area','Other area']);
    install('accepted',target.mapTileKey,target.featureId,'Accepted area');
    expect(scene.labels('drawing',replacement).map(label=>label.text)).toEqual(['Accepted area','Other area']);
  });
  it("separates identical materials while retaining one scene and global pick allocation", () => {
    const {scene} = createScene();
    for (const presentationDomain of ["map", "drawing"] as const) {
      const reservation = scene.prepareRender("origin", [0, 0, 0], [{
        identity: presentationDomain, mapTileKey: "Features:" + presentationDomain + ":Layer:1:0",
        styleOrder: 0, lod: 7, presentationDomain
      }]);
      scene.applyPacket(pointPacket(reservation, {featureId: "Point.1"}), reservation);
    }
    expect(scene.materialStores("map")).toHaveLength(1);
    expect(scene.materialStores("drawing")).toHaveLength(1);
    expect(scene.materialStores()).toHaveLength(2);
    expect(scene.materialStores("map")[0].store).not.toBe(scene.materialStores("drawing")[0].store);
    expect(scene.snapshot().activeContributionCount).toBe(2);
  });
});

it('keeps snap owners distinct across channels and stable through unrelated previews, then retires them',()=>{
    const {scene}=createScene();
    const install=(identity:string)=>{
        const reservation=scene.prepareRender(identity,[11,48,0],[{identity,mapTileKey:'Features:Map:Lane:1:0',styleOrder:0,lod:7}]);
        scene.applyPacket(pointPacket(reservation,{featureId:'Lane.1'}),reservation);scene.finishRender(reservation);
    };
    install('feature-channel');const first=scene.snapGeometryOwner(0);expect(first).toBeDefined();
    install('validity-channel');expect(scene.snapGeometryOwner(1)).toBeDefined();expect(scene.snapGeometryOwner(1)).not.toBe(first);
    install('preview');expect(scene.snapGeometryOwner(0)).toBe(first);
    scene.removeContributions(['feature-channel']);expect(scene.snapGeometryOwner(0)).toBeUndefined();
    expect(JSON.parse(scene.snapGeometry(0))).toEqual({parts:[],surface:false,surfaceHasHeight:false});
});

it('resolves cloud samples after GPU relocation and rejects a retired source reply',async()=>{
    const {scene}=createScene();
    const install=(identity:string,cloudPoint?: (lookup:any)=>Promise<[number,number,number]|undefined>)=>{
        const reservation=scene.prepareRender(identity,[11,48,0],[{
            identity,mapTileKey:'Features:Map:Cloud:1:0',styleOrder:0,lod:7,
            cloudRanges:()=>[{materialKey:'7',firstRecord:0,recordCount:1,sourceCount:1000000,channelOrdinal:0,entryOrdinal:0,endpointRole:0,geometryName:null}],
            cloudPoint
        }]);
        scene.applyPacket(pointPacket(reservation,{featureId:identity}),reservation);scene.finishRender(reservation);
    };
    install('unrelated');
    let release!:(point:[number,number,number])=>void;
    const lookup=vi.fn(()=>new Promise<[number,number,number]>(resolve=>{release=resolve;}));
    install('cloud',lookup);
    const [window]=scene.cloudSampleStores(1);
    expect(window.first).toBeGreaterThan(0);
    const pending=scene.cloudSample(1,window.key,window.first);
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ordinal:0,sourceCount:1000000}));
    scene.removeContributions(['cloud']);release([11,48,32.125]);
    expect(await pending).toBeUndefined();
    expect(scene.cloudSampleStores(1)).toEqual([]);
});
