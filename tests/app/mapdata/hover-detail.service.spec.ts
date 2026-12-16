import {spatialPolicyHarness} from "../../support/spatial-policy";
import "@angular/compiler";
import { BehaviorSubject } from "rxjs";
import {
    describe,
    expect,
    it,
    vi
} from "vitest";
import { coreLib } from "../../../app/integrations/wasm.adapter";
import type { HoverLabelFieldConfig, TileFeatureId } from "../../../app/inspection/inspection.model";
import { defaultHoverLabelFieldKey } from "../../../app/inspection/inspection.model";
import { HoverDetailService } from "../../../app/mapdata/hover-detail.service";
import { MapgetLayer } from "../../../app/mapdata/mapget-layer.model";
import { partitionKey, tilePartition } from "../../../app/mapdata/partition.model";

/** Builds the minimal state and transport surface used by HoverDetailService. */
function createHarness(
    initialFields: HoverLabelFieldConfig[],
    initialEnabled = true
) {
    const hoverLabelFieldsState = new BehaviorSubject(initialFields);
    const hoverLabelsEnabledState = new BehaviorSubject(initialEnabled);
    const state = {
        hoverPointValuesState: new BehaviorSubject(true),
        get hoverPointValues() { return this.hoverPointValuesState.getValue(); },
        hoverLabelFieldsState,
        hoverLabelsEnabledState,
        get hoverLabelFields() {
            return hoverLabelFieldsState.getValue();
        },
        get hoverLabelsEnabled() {
            return hoverLabelsEnabledState.getValue();
        }
    };
    const filterRefs: any[] = [];
    const tileStream = {
        createFilterSubscription: vi.fn((definition, _coverage, callbacks) => {
            const ref = {
                definition,
                callbacks,
                generation: 1,
                suspended: false,
                isPending: vi.fn(() => true),
                setCoverage: vi.fn(),
                replace: vi.fn(),
                release: vi.fn(),
                suspend: vi.fn(),
                resume: vi.fn(),
                refresh: vi.fn()
            };
            filterRefs.push(ref);
            return ref;
        }),
        parseMapPartitionKeySafe: vi.fn(() => [
            "Map",
            "Road",
            tilePartition(545379780)
        ]),
        retainTileAttachment: vi.fn()
    };
    const mapInfo = {...spatialPolicyHarness(),
        mapgetLayer: vi.fn(),
        tileLayerParser: { readTileSubsetLayer: vi.fn() }
    };
    const service = new HoverDetailService(
        state as never,
        mapInfo as never,
        tileStream as never, state as never as never
    );
    const mapgetLayer = new MapgetLayer(
        "source",
        "pool",
        "Map",
        "Road",
        {} as never
    );
    return { service, state, tileStream, filterRefs, mapInfo, mapgetLayer };
}

describe("HoverDetailService", () => {
    it("shows picked samples including zero and repeated readings without a new filter", () => {
        const {service, state, filterRefs} = createHarness([]);
        const target = {
            mapTileKey: "tile", featureId: "Lane.2", vertexPosition: [11, 48, 0] as [number, number, number],
            pointValues: ["curvature", 0, "1/m", "slope", -5, "%", "slope", "unknown", ""]
        };
        expect(service.detailsFor(0, [target])[0].fields.map(f => [f.key, f.value])).toEqual([
            ["Longitude", "11°"], ["Latitude", "48°"], ["Height", "0 m"],
            ["curvature", "0 1/m"], ["slope", "-5 %"], ["slope", "unknown"]
        ]);
        state.hoverPointValuesState.next(false);
        expect(service.detailsFor(0, [target])).toEqual([]);
        expect(filterRefs).toHaveLength(0);
        service.ngOnDestroy();
    });

    it("decodes local descriptions when ordinary hover labels and their projection are disabled", () => {
        const {service, filterRefs, mapInfo} = createHarness([], false);
        const layer = new MapgetLayer('source', 'pool', 'Map', 'Road', {} as never, 'virtual');
        mapInfo.mapgetLayer.mockReturnValue(layer);
        const partition = tilePartition(545379780), mapTileKey = coreLib.getTileFeatureLayerKey('Map', 'Road', partition.id);
        service.reconcileView(0, [{mapgetLayer: layer, partitions: [partition], priorityPartitions: [partition]}]);
        mapInfo.tileLayerParser.readTileSubsetLayer.mockReturnValue({
            channelSchema: () => ({featureFields: ['attributes.drawing.description'], entryCount: 1}),
            entryRange: () => [{mapTileKey, featureId: 'DrawingFeature.1', values: [['Local description']]}], delete: vi.fn()
        });
        filterRefs[0].callbacks.onTile({blob: new Uint8Array([1]), filterId: 'hover-details', generation: 1,
            mapId: 'Map', layerId: 'Road', partition, partitionKey: partitionKey(partition), mapTileKey, stringPoolId: 'pool',
            dependencies: [], issues: [], info: {}, numEntries: 1, geometryVertexCount: 0, glbAttachmentName: '', receivedAt: 1});
        expect(service.detailsFor(0, [{mapTileKey, featureId: 'DrawingFeature.1'}])[0].fields[0].value).toBe('Local description');
        service.ngOnDestroy();
    });

    it("derives concise display keys from leaf field names", () => {
        expect(defaultHoverLabelFieldKey("abc.speedLimit")).toBe("speedLimit");
        expect(defaultHoverLabelFieldKey("typeId")).toBe("typeId");
    });

    it("renders the intrinsic feature id without creating a filter subscription", () => {
        const { service, tileStream, mapgetLayer } = createHarness([{
            expression: "id",
            customExpression: false
        }]);
        service.reconcileView(0, [{
            mapgetLayer,
            partitions: [tilePartition(545379780)],
            priorityPartitions: [tilePartition(545379780)]
        }]);
        const target: TileFeatureId = {
            mapTileKey: "Features:Map:Road:42:0",
            featureId: "Road.42:attribute#1"
        };

        expect(service.detailsFor(0, [target])).toEqual([{
            featureId: "Road.42",
            showFeatureId: true,
            fields: []
        }]);
        expect(tileStream.createFilterSubscription).not.toHaveBeenCalled();
        service.ngOnDestroy();
    });

    it("projects configured fields through a zero-geometry feature channel", () => {
        const { service, tileStream, filterRefs, mapgetLayer } =
            createHarness([
                { expression: "id", customExpression: false },
                { expression: "typeId", customExpression: false }
            ]);
        service.reconcileView(0, [{
            mapgetLayer,
            partitions: [tilePartition(545379780)],
            priorityPartitions: [tilePartition(545379780)]
        }]);

        expect(tileStream.createFilterSubscription).toHaveBeenCalledOnce();
        expect(filterRefs[0].definition.channels).toEqual([expect.objectContaining({
            scope: "feature",
            featureFields: ["typeId"],
            entryFields: [],
            geometryTypes: 0
        })]);
        expect(filterRefs[0].definition.channels[0]).not.toHaveProperty(
            "geometryName"
        );
        service.ngOnDestroy();
        expect(filterRefs[0].release).toHaveBeenCalledOnce();
    });

    it("does not rescan unchanged viewport coverage on unrelated reconciliations", () => {
        const { service, filterRefs, mapgetLayer } = createHarness([
            { expression: "typeId", customExpression: false }
        ]);
        const partitions = [tilePartition(545379780)];
        const priorityPartitions = [tilePartition(545379780)];
        const coverage = [{ mapgetLayer, partitions, priorityPartitions }];

        service.reconcileView(0, coverage);
        service.reconcileView(0, coverage);

        expect(filterRefs[0].setCoverage).toHaveBeenCalledOnce();
        service.ngOnDestroy();
    });

    it("disables labels and releases projections without deleting their field configuration", () => {
        const { service, state, tileStream, filterRefs, mapgetLayer } =
            createHarness([
                { expression: "id", customExpression: false },
                { expression: "typeId", customExpression: false }
            ]);
        service.reconcileView(0, [{
            mapgetLayer,
            partitions: [tilePartition(545379780)],
            priorityPartitions: [tilePartition(545379780)]
        }]);

        expect(tileStream.createFilterSubscription).toHaveBeenCalledOnce();
        state.hoverLabelsEnabledState.next(false);

        expect(filterRefs[0].release).toHaveBeenCalledOnce();
        expect(service.detailsFor(0, [{
            mapTileKey: "Features:Map:Road:42:0",
            featureId: "Road.42"
        }])).toEqual([]);
        expect(state.hoverLabelFieldsState.getValue()).toHaveLength(2);
        service.ngOnDestroy();
    });

    it.each([
        { results: [], display: null },
        { results: [null, undefined], display: null },
        { results: [80], display: "80" },
        { results: [80, 90, 80], display: "80, 90, 80" },
        { results: [80, null, undefined, 90], display: "80, 90" },
        { results: [[80, 90]], display: "[80,90]" },
        { results: [false, 0, "unlimited"], display: "false, 0, unlimited" }
    ])("shows the resident expression matches without loading on hover: $results", ({ results, display }) => {
        const { service, tileStream, filterRefs, mapInfo, mapgetLayer } =
            createHarness([
                { expression: "id", customExpression: false },
                { expression: "**.speedLimitKmh", customExpression: true }
            ]);
        const tileId = 545379780;
        const partition = tilePartition(tileId);
        const mapTileKey = coreLib.getTileFeatureLayerKey("Map", "Road", tileId);
        service.reconcileView(0, [{
            mapgetLayer,
            partitions: [partition],
            priorityPartitions: [partition]
        }]);
        mapInfo.tileLayerParser.readTileSubsetLayer.mockReturnValue({
            channelSchema: vi.fn(() => ({
                featureFields: ["**.speedLimitKmh"],
                entryCount: 1
            })),
            entryRange: vi.fn(() => [{
                mapTileKey,
                featureId: "Road.42",
                resultIndex: 0,
                values: [results]
            }]),
            delete: vi.fn()
        });
        filterRefs[0].callbacks.onTile({
            blob: new Uint8Array([1]),
            filterId: "hover-details",
            generation: 1,
            mapId: "Map",
            layerId: "Road",
            partition,
            partitionKey: partitionKey(partition),
            mapTileKey,
            stringPoolId: "pool",
            dependencies: [{
                sourceTileKey: mapTileKey,
                mapId: "Map",
                layerId: "Road",
                partition,
                sourceFeatureCount: 1
            }],
            issues: [],
            info: {},
            numEntries: 1,
            geometryVertexCount: 0,
            glbAttachmentName: "",
            receivedAt: 1
        });

        expect(service.detailsFor(0, [{
            mapTileKey,
            featureId: "Road.42"
        }])).toEqual([{
            featureId: "Road.42",
            showFeatureId: true,
            fields: display === null ? [] : [{
                key: "speedLimitKmh", value: display, colorKey: "**.speedLimitKmh"
            }]
        }]);
        expect(tileStream.parseMapPartitionKeySafe).toHaveBeenCalledOnce();
        expect(tileStream.createFilterSubscription).toHaveBeenCalledOnce();
        service.ngOnDestroy();
    });

    it("uses a configured display key for projected values", () => {
        const { service, filterRefs, mapInfo, mapgetLayer } = createHarness([{
            expression: "properties.rules.speedLimit",
            customExpression: false,
            displayKey: "limit"
        }]);
        const tileId = 545379780;
        const partition = tilePartition(tileId);
        const mapTileKey = coreLib.getTileFeatureLayerKey("Map", "Road", tileId);
        service.reconcileView(0, [{
            mapgetLayer,
            partitions: [partition],
            priorityPartitions: [partition]
        }]);
        mapInfo.tileLayerParser.readTileSubsetLayer.mockReturnValue({
            channelSchema: vi.fn(() => ({
                featureFields: ["properties.rules.speedLimit"],
                entryCount: 1
            })),
            entryRange: vi.fn(() => [{
                mapTileKey,
                featureId: "Road.42",
                resultIndex: 0,
                values: [[80]]
            }]),
            delete: vi.fn()
        });
        filterRefs[0].callbacks.onTile({
            blob: new Uint8Array([1]),
            filterId: "hover-details",
            generation: 1,
            mapId: "Map",
            layerId: "Road",
            partition,
            partitionKey: partitionKey(partition),
            mapTileKey,
            stringPoolId: "pool",
            dependencies: [],
            issues: [],
            info: {},
            numEntries: 1,
            geometryVertexCount: 0,
            glbAttachmentName: "",
            receivedAt: 1
        });

        expect(service.detailsFor(0, [{ mapTileKey, featureId: "Road.42" }]))
            .toEqual([{
                featureId: "Road.42",
                showFeatureId: false,
                fields: [{
                    key: "limit",
                    value: "80",
                    colorKey: "properties.rules.speedLimit"
                }]
            }]);
        service.ngOnDestroy();
    });
});
