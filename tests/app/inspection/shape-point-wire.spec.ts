import {readFileSync} from "node:fs";
import {join} from "node:path";
import {describe, expect, it} from "vitest";
import {coreLib, uint8ArrayToWasmOrThrow} from "../../../app/integrations/wasm.adapter";
import type {TileLayerParser} from "../../../build/libs/core/erdblick-core";

/**
 * The native mapget generator writes this fixture. Run generate-shape-point-fixture
 * with tests/fixtures/shape-points as its output directory after a wire format change.
 * Generate its samples subdirectory with the same executable and --samples.
 * A restricted /tiles response has one feature, while the original snapshot has two.
 */
const fixture = (file: string) => readFileSync(join("tests", "fixtures", "shape-points", file));
function installFixture(parser: TileLayerParser, read: typeof fixture, schemaId: string): void {
    uint8ArrayToWasmOrThrow(data => parser.installMapSchema(data, schemaId), read("schema.bin"));
    uint8ArrayToWasmOrThrow(data => parser.setDataSourceInfo(data), read("catalog.json"));
    uint8ArrayToWasmOrThrow(data => parser.readFieldDictUpdate(data), read("dictionary.frame"));
}
interface InspectionRow {
    key: string | number;
    value: unknown;
    nodeId?: string;
    sourceNodeId?: string;
    sampleLocator?: {attributeIndex: number; fieldName: string; candidateIndex: number};
    keyBubbles?: {label: string; kind: string}[];
    valueBubbles?: {label: string; kind: string; targetNodeId: string}[];
    children?: InspectionRow[];
}

function child(parent: InspectionRow | InspectionRow[], key: string | number): InspectionRow {
    const row = (Array.isArray(parent) ? parent : parent.children)?.find(item => item.key === key);
    if (row === undefined) throw new Error(`Missing inspection row ${key}`);
    return row;
}

describe("native shape-point streams in the browser WASM", () => {
    it("decodes the exact lane row and finds its original curvature record through the restricted feature", () => {
        const expected = JSON.parse(fixture("expected.json").toString());
        const parser = new coreLib.TileLayerParser();
        try {
            installFixture(parser, fixture, expected.schemaId);
            const subset = uint8ArrayToWasmOrThrow(data => parser.readTileSubsetLayer(data), fixture("subset.bin"));
            try {
                expect(JSON.parse(subset.toJson()).channels[0].shapePointEntries).toEqual([expected.row]);
                const hit = subset.resolvePick(expected.channelOrdinal, expected.entryOrdinal, 0);
                const {featureId, geometryOrdinal, pointIndex} = expected.row;
                expect(hit).toMatchObject({scope: "shapepoint", featureId, geometryOrdinal, pointIndex,
                    sourceId: expected.sourceId});
                expect(subset.findShapePointPickReferences(featureId, geometryOrdinal, pointIndex,
                    expected.sourceId)).toHaveLength(1);
                expect(subset.findShapePointPickReferences(featureId, 0, pointIndex,
                    expected.sourceId)).toEqual([]);
                expect(subset.findShapePointPickReferences(featureId, geometryOrdinal, pointIndex,
                    "other-source")).toEqual([]);
                for (const [file, count] of [["source.bin", 2], ["selected.bin", 1]] as const) {
                    const bytes = fixture(file);
                    const meta = uint8ArrayToWasmOrThrow(data => parser.readTileLayerMetadata(data), bytes);
                    expect(meta).toMatchObject({numFeatures: count, sourceId: expected.sourceId});
                    const tile = uint8ArrayToWasmOrThrow(data => parser.readTileFeatureLayer(data), bytes);
                    try {
                        const feature = tile.find(featureId);
                        try {
                            // The ordinary feature opens with decoded readings at its original
                            // vertices. Detailed contributor links are loaded for a selected point.
                            const featureTree = feature.inspectionModel();
                            expect(feature.shapePointGeometryName(geometryOrdinal)).toBe(expected.row.geometryName);
                            expect(feature.shapePointGeometryName(0xffffffff)).toBe("");
                            const geometry = child(featureTree, "Geometry");
                            const preview = child(child(geometry, geometryOrdinal), pointIndex);
                            const axes = ["longitude", "latitude", "height"];
                            const coordinates = axes.map(key => child(preview, key));
                            expect(coordinates.map(axis => axis.value)).toEqual(expected.row.position);
                            expect(preview.children?.slice(0, 3).map(row => row.key)).toEqual(axes);
                            expect(preview.valueBubbles?.slice(0, 3).map(b => b.targetNodeId)).toEqual(coordinates.map(axis => axis.nodeId));
                            const reading = child(preview, "curvature");
                            expect(reading.sampleLocator).toEqual({
                                attributeIndex: expect.any(Number), fieldName: "curvature", candidateIndex: 0
                            });
                            expect(reading.value).toBeCloseTo(expected.row.values[0][0], 9);
                            expect(reading.keyBubbles).toContainEqual({
                                kind: "attribute", label: `${expected.attributeLayer}.${expected.attribute}`
                            });
                            expect(reading.children?.some(node => node.key === "contributors")).toBeFalsy();
                            const previewAttribute = child(child(child(featureTree, "Attribute Layers"), expected.attributeLayer), expected.attribute);
                            expect(reading.sourceNodeId).toBe(expected.recordPath.reduce(child, previewAttribute).nodeId);
                            expect(preview.valueBubbles).toContainEqual(expect.objectContaining({
                                label: expect.stringContaining(expected.unit), targetNodeId: reading.nodeId
                            }));
                            const centerline = child(child(geometry, 0), pointIndex);
                            expect(centerline.children?.map(row => row.key)).toEqual(axes);
                            const tree = feature.inspectionModelAtShapePoint(geometryOrdinal, pointIndex, hit.sourceId);
                            const vertex = child(child(child(tree, "Geometry"), geometryOrdinal), pointIndex);
                            const sample = child(vertex, "curvature");
                            expect(sample.sampleLocator).toEqual(reading.sampleLocator);
                            expect(child(sample, "value").value).toBeCloseTo(expected.row.values[0][0], 9);
                            expect(child(sample, "unit").value).toBe(expected.unit);
                            const record = child(child(sample, "contributors"), 0);
                            expect(child(record, "raw").value).toBe(expected.raw);
                            const raw = child(child(child(tree, "Attribute Layers"), expected.attributeLayer), expected.attribute);
                            expect(record.sourceNodeId).toBe(expected.recordPath.reduce(child, raw).nodeId);
                            expect(sample.sourceNodeId).toBe(record.sourceNodeId);
                            const missing = feature.inspectionModelAtShapePoint(geometryOrdinal, 0xffffffff, hit.sourceId);
                            expect(child(missing, "Shape point unavailable")).toBeDefined();
                            expect(feature.shapePointPosition(geometryOrdinal, 0xffffffff, hit.sourceId)).toBeFalsy();
                            expect(feature.shapePointPosition(geometryOrdinal, pointIndex, "other-source")).toBeFalsy();
                        } finally { feature.delete(); }
                    } finally { tile.delete(); }
                }
            } finally { subset.delete(); }
        } finally { parser.delete(); }
    });

    it("resolves two equal wire rows to distinct inspector fields and raw array entries", () => {
        const read = (file: string) => fixture(join("samples", file));
        const expected = JSON.parse(read("expected.json").toString());
        const parser = new coreLib.TileLayerParser();
        try {
            installFixture(parser, read, expected.schemaId);
            const subset = uint8ArrayToWasmOrThrow(data => parser.readTileSubsetLayer(data), read("subset.bin"));
            try {
                const rows = subset.entryRange(0, 0, 0, true);
                expect(rows).toHaveLength(2);
                expect(JSON.parse(subset.toJson()).channels[0].shapePointEntries).toEqual(expected.rows);
                const {featureId, geometryOrdinal, pointIndex} = expected.row;
                const source = uint8ArrayToWasmOrThrow(data => parser.readTileFeatureLayer(data), read("selected.bin"));
                try {
                    const feature = source.find(featureId);
                    try {
                        const tree = feature.inspectionModelAtShapePoint(geometryOrdinal, pointIndex, expected.sourceId);
                        const vertex = child(child(child(tree, "Geometry"), geometryOrdinal), pointIndex);
                        const readings = vertex.children!.filter(row => row.key === "curvature");
                        expect(readings).toHaveLength(2);
                        const occurrence = child(child(child(tree, "Attribute Layers"), expected.attributeLayer), expected.attribute);
                        const records = child(occurrence, "records");
                        for (const [i, reading] of readings.entries()) {
                            const locator = {attributeIndex: 0, fieldName: "curvature", candidateIndex: i};
                            const hit = subset.resolvePick(0, i, 0);
                            expect(hit).toMatchObject({featureId, geometryOrdinal, pointIndex, sourceId: expected.sourceId, sampleLocator: locator});
                            expect(rows[i].sampleLocator).toEqual(locator);
                            expect(reading.sampleLocator).toEqual(locator);
                            expect(child(reading, "value").value).toBeCloseTo(-0.15296, 9);
                            expect(reading.sourceNodeId).toBe(child(child(records, i), "code").nodeId);
                            expect(subset.findShapePointSamplePickReferences(featureId, geometryOrdinal, pointIndex,
                                expected.sourceId, 0, "curvature", i)).toEqual([{channelOrdinal: 0, entryOrdinal: i, endpointRole: 0}]);
                        }
                        expect(readings[0].sourceNodeId).not.toBe(readings[1].sourceNodeId);
                    } finally { feature.delete(); }
                } finally { source.delete(); }
            } finally { subset.delete(); }
        } finally { parser.delete(); }
    });
});
