import {describe, expect, it, vi} from "vitest";
import {
    GPU_PICK_RECORD_BYTES,
    GPU_RENDER_PACKET_ABI_VERSION,
    GPU_RENDER_PACKET_HEADER_BYTES,
    GPU_RENDER_PACKET_MAX_BYTES,
    GpuMaterialFlag,
    GpuPrimitiveKind,
    GpuRenderPacketView,
    GpuRetainedPickTable
} from "../../../../app/mapview/deck/gpu-render-packet.model";

/** Build the smallest valid packet for parser boundary tests. */
function emptyPacket(): Uint8Array {
    const bytes = new Uint8Array(GPU_RENDER_PACKET_HEADER_BYTES);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x50475245, true);
    view.setUint16(4, GPU_RENDER_PACKET_ABI_VERSION, true);
    view.setUint16(6, GPU_RENDER_PACKET_HEADER_BYTES, true);
    view.setUint32(8, bytes.byteLength, true);
    view.setUint32(12, 1, true);
    view.setUint32(36, 1, true);
    for (const offset of [72, 80, 88, 96, 104, 112, 120, 128, 144, 152]) {
        view.setUint32(offset, GPU_RENDER_PACKET_HEADER_BYTES, true);
    }
    return bytes;
}

/** Build one point stream with two records owned by one pickable contribution. */
function ownedPacket(): Uint8Array {
    const bytes = new Uint8Array(392);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x50475245, true);
    view.setUint16(4, GPU_RENDER_PACKET_ABI_VERSION, true);
    view.setUint16(6, GPU_RENDER_PACKET_HEADER_BYTES, true);
    view.setUint32(8, bytes.byteLength, true);
    view.setUint32(12, 1, true);
    view.setUint32(36, 1, true);
    const tables = [
        [72, 160, 1],
        [80, 208, 1],
        [88, 264, 1],
        [96, 280, 1],
        [104, 312, 0],
        [112, 312, 0],
        [120, 312, 0],
        [128, 312, 0],
        [144, 312, 0],
        [152, 312, 0]
    ];
    for (const [header, offset, count] of tables) {
        view.setUint32(header, offset, true);
        view.setUint32(header + 4, count, true);
    }
    view.setUint16(160, 1, true);
    view.setBigUint64(164, 1n, true);
    view.setUint32(172, 40, true);
    view.setUint32(176, 2, true);
    view.setUint32(180, 312, true);
    view.setUint32(184, 80, true);
    view.setBigUint64(208, 1n, true);
    view.setUint32(220, 0, true);
    view.setUint32(224, 1, true);
    view.setUint32(228, 0, true);
    view.setUint32(232, 1, true);
    view.setUint32(236, 0, true);
    view.setUint32(240, 1, true);
    view.setUint32(244, 0, true);
    view.setUint32(248, 0, true);
    view.setUint32(260, 1, true);
    view.setUint32(264, 0, true);
    view.setUint32(268, 0, true);
    view.setUint32(272, 2, true);
    view.setUint32(280, 0, true);
    view.setUint32(284, 0, true);
    view.setUint32(300, 0xffffffff, true);
    return bytes;
}

describe("GpuRenderPacketView", () => {
    it.each([true, false])("finds every matching packed row and endpoint (source order: %s)", ordered => {
        // Two style passes can reference the same row and endpoint. Other
        // roles of that row and similarly numbered entries in another channel
        // must stay separate. Local pick indices continue across fragments.
        const rows = [[0, 8, 0], [1, 4, 2], [1, 4, 1], [1, 4, 2], [1, 8, 0], [2, 4, 2]];
        if (!ordered) rows.push(rows.shift()!);
        const bytes = new Uint8Array(rows.length * GPU_PICK_RECORD_BYTES);
        const view = new DataView(bytes.buffer);
        rows.forEach(([channel, entry, role], index) => {
            const offset = index * GPU_PICK_RECORD_BYTES;
            view.setUint32(offset + 4, 100 + index, true);
            view.setUint32(offset + 8, channel, true);
            view.setUint32(offset + 12, entry, true);
            view.setUint32(offset + 16, role, true);
        });
        const table = new GpuRetainedPickTable(bytes);
        const decoded = vi.spyOn(table, "record");
        const lookup = (channelOrdinal: number, entryOrdinal: number, endpointRole: number) =>
            [...table.matchingRecords({channelOrdinal, entryOrdinal, endpointRole})].map(row => row.localPickIndex);
        expect(lookup(1, 4, 2)).toEqual(ordered ? [101, 103] : [100, 102]);
        expect(lookup(1, 4, 1)).toEqual(ordered ? [102] : [101]);
        expect(lookup(0, 9, 0)).toEqual([]);
        expect(lookup(3, 4, 2)).toEqual([]);
        expect(decoded).toHaveBeenCalledTimes(3);
    });
    it("accepts an empty, explicitly versioned packet", () => {
        const packet = new GpuRenderPacketView(emptyPacket());
        expect(packet.streams).toEqual([]);
        expect(packet.contributions).toEqual([]);
    });

    it("rejects corrupted framing before reading tables", () => {
        const bytes = emptyPacket();
        bytes[0] = 0;
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/magic/);
    });

    it("rejects an out-of-range packet fragment index", () => {
        const bytes = emptyPacket();
        new DataView(bytes.buffer).setUint32(24, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/fragment/);
    });

    it("rejects unknown packet flags", () => {
        const bytes = emptyPacket();
        new DataView(bytes.buffer).setUint32(12, 3, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/fragment/);
    });

    it("requires only the final fragment to complete its revision", () => {
        const bytes = emptyPacket();
        const view = new DataView(bytes.buffer);
        view.setUint32(36, 2, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/fragment/);

        view.setUint32(12, 0, true);
        expect(new GpuRenderPacketView(bytes)).toMatchObject({
            fragmentIndex: 0,
            fragmentCount: 2,
            revisionComplete: false
        });
    });

    it("accepts revision sequences longer than eight fragments", () => {
        const bytes = emptyPacket();
        const view = new DataView(bytes.buffer);
        view.setUint32(24, 8, true);
        view.setUint32(36, 9, true);

        expect(new GpuRenderPacketView(bytes)).toMatchObject({
            fragmentIndex: 8,
            fragmentCount: 9,
            revisionComplete: true
        });
    });

    it("rejects nonzero reserved descriptor bytes", () => {
        const bytes = ownedPacket();
        new DataView(bytes.buffer).setUint32(276, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/reserved/);
    });

    it("rejects aliased packet tables", () => {
        const bytes = ownedPacket();
        const view = new DataView(bytes.buffer);
        // Reinterpret the otherwise valid pick record as a valid stream span;
        // validation must still reject the two tables sharing the same bytes.
        view.setUint32(88, 280, true);
        view.setUint32(288, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/overlap/);
    });

    it("rejects one worker result above the frame-sized packet ceiling", () => {
        expect(() => new GpuRenderPacketView(
            new Uint8Array(GPU_RENDER_PACKET_MAX_BYTES + 1)
        )).toThrow(/size/);
    });

    it("rejects a table outside the transferred packet", () => {
        const bytes = emptyPacket();
        const view = new DataView(bytes.buffer);
        view.setUint32(72, bytes.byteLength + 8, true);
        view.setUint32(76, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/range/);
    });

    it("requires stream records to be owned exactly once", () => {
        const bytes = ownedPacket();
        new DataView(bytes.buffer).setUint32(272, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/fully owned/);
    });

    it("requires dense contribution-local pick indices", () => {
        const bytes = ownedPacket();
        new DataView(bytes.buffer).setUint32(284, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/disagrees/);
    });

    it("accepts the point-ring material only for point streams", () => {
        const bytes = ownedPacket();
        const view = new DataView(bytes.buffer);
        view.setUint16(162, GpuMaterialFlag.PointRing, true);
        expect(new GpuRenderPacketView(bytes).streams[0].flags).toBe(
            GpuMaterialFlag.PointRing
        );

        // Make the descriptor otherwise valid for one icon record so the
        // rejection specifically covers the point-only material flag.
        view.setUint16(160, GpuPrimitiveKind.Icon, true);
        view.setUint32(172, 68, true);
        view.setUint32(176, 1, true);
        view.setUint32(184, 68, true);
        view.setUint32(272, 1, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/layout/);
    });

    it("accepts surface shading only for triangle streams", () => {
        const bytes = ownedPacket();
        const view = new DataView(bytes.buffer);
        view.setUint16(162, GpuMaterialFlag.SurfaceShading, true);
        expect(() => new GpuRenderPacketView(bytes)).toThrow(/layout/);

        view.setUint16(160, GpuPrimitiveKind.SurfaceTriangle, true);
        view.setUint32(172, 60, true);
        view.setUint32(176, 1, true);
        view.setUint32(184, 60, true);
        view.setUint32(272, 1, true);
        expect(new GpuRenderPacketView(bytes).streams[0].flags).toBe(
            GpuMaterialFlag.SurfaceShading
        );
    });
});
