import {ViewStylePlans, regularReplacementSlot} from "../../../app/mapview/view-style-plans.model";
import {ViewLayerCoverage} from "../../../app/mapview/view-layer-coverage.controller";
import type {ObjectDiscoveryCoverage} from "../../../app/mapdata/map-tile-stream.service";
import type {MapgetLayer} from "../../../app/mapdata/mapget-layer.model";
import {spatialPolicyHarness} from "../../support/spatial-policy";
import {Subject} from "rxjs";
import {DEFAULT_POINT_CLOUD_POLICY} from "../../../app/mapview/point-cloud-policy.model";
import "@angular/compiler";
import {
    describe,
    expect,
    it,
    vi
} from "vitest";
import {ViewLayerController} from "../../../app/mapview/view-layer.controller";
import {GpuMaterialBufferExhaustedError} from
    "../../../app/mapview/deck/gpu-primitive-store.util";
import {TileSubsetLayerVisualization} from
    "../../../app/mapview/deck/tile-subset-layer.visualization";
import {coreLib} from "../../../app/integrations/wasm.adapter";
import type {FilterSubscriptionDefinition} from
    "../../../app/mapdata/filter-subscription.model";
import {
    objectPartition,
    partitionKey,
    tilePartition
} from "../../../app/mapdata/partition.model";

const tileKey = (id: number) => partitionKey(tilePartition(id));

describe("ViewLayerController", () => {
    it("retires only changed-map owners, including presentation fallbacks", () => {
        const controller = Object.create(ViewLayerController.prototype) as any;
        const changed = {layer: {mapgetLayer: {mapId: "Changed"}}};
        const sibling = {layer: {mapgetLayer: {mapId: "Sibling"}}};
        const fallback = {layer: {mapgetLayer: {mapId: "Changed"}}};
        controller.styledLayers = new Map([["changed", changed], ["sibling", sibling]]);
        controller.retiringRegularLayers = new Map([["old", {owned: fallback}]]);
        controller.destroyOwnedLayer = vi.fn();

        controller.retireDataSources(["Changed"]);

        expect(controller.destroyOwnedLayer.mock.calls).toEqual([[changed], [fallback]]);
        expect([...controller.styledLayers.values()]).toEqual([sibling]);
        expect(controller.retiringRegularLayers.size).toBe(0);
    });

    it("retires old-policy LOD fallbacks before considering a reversal", () => {
        const fallback = {layer: {usesSameMapCoverage: () => false}};
        const retiring = new Map([["slot", {key: "old", owned: fallback}]]);
        const destroy = vi.fn();
        const controller = Object.assign(Object.create(ViewLayerController.prototype), {
            viewIndex: 0, retiringRegularLayers: retiring, styledLayers: new Map(),
            mapInfo: {...spatialPolicyHarness(), mapgetLayers: () => {
                expect(retiring.size).toBe(0);
                expect(destroy).toHaveBeenCalledWith(fallback);
                return [];
            }},
            destroyOwnedLayer: destroy, styleService: {styles: new Map()},
            viewState: {state: {verticesState: {getValue: () => false}}},
            hoverDetails: {reconcileView: vi.fn()}, reconcileSearchLayers: vi.fn(),
            interactionReconcileRequired: false, lastInteractionViewportSignature: "same",
            interactionViewportSignature: () => "same", diagnostics: {notifyChanged: vi.fn()},
            occupancyChanged: {next: vi.fn()}, schedulePendingTiles: vi.fn()
        }) as ViewLayerController;
        controller["reconcile"]();
        expect(destroy).toHaveBeenCalledOnce();
    });

    it("advances pending work on worker completion without replanning the view", () => {
        const idle = new Subject<any>();
        const capacity = new Subject<void>();
        const reconcile = vi.spyOn(ViewLayerController.prototype as any, "scheduleReconcile").mockImplementation(() => {});
        const dispatch = vi.spyOn(ViewLayerController.prototype as any, "schedulePendingTiles").mockImplementation(() => {});
        try {
            const perView = {subscribe: (_index: number, fn: () => void) => idle.subscribe(fn)};
            const controller = new ViewLayerController(0,
                {maps$: idle, dataSourceInfoChanged: idle, layerStateChanged: idle, styleOptionsChanged: idle} as any,
                {viewStateChanged: idle, state: {verticesState: perView, digitizationDirectionState: perView}} as any,
                {} as any,
                {styleAddedForId: idle, styleRemovedForId: idle, styleGroups: idle} as any,
                {pointCloudPolicy: DEFAULT_POINT_CLOUD_POLICY, pointCloudPolicyChanged: idle,
                    capacityChanged: capacity} as any,
                {searchPresentationsChanged: idle} as any,
                {selectionIdsTopic: idle, hoverIdsTopic: idle} as any,
                {} as any, {register: () => () => {}} as any, {} as any, {} as any, {} as any);
            reconcile.mockClear();
            for (let i = 0; i < 100; ++i) capacity.next();
            expect(dispatch).toHaveBeenCalledTimes(100);
            expect(reconcile).not.toHaveBeenCalled();
            (controller as any).subscriptions.forEach((subscription: any) => subscription.unsubscribe());
        } finally {
            reconcile.mockRestore();
            dispatch.mockRestore();
        }
    });

    it("owns mixed feature/row highlight plans independently and reuses them", () => {
        const controller = Object.create(ViewLayerController.prototype);
        const partition = tilePartition(coreLib.getTileIdFromPosition(11, 48, 13));
        const features = [
            {mapTileKey: "tile", featureId: "Lane.1"},
            {mapTileKey: "tile", featureId: "Lane.2:relation#3"}
        ];
        const mapgetLayer = {key: "Map/Lane", mapId: "Map", layerId: "Lane"};
        const style = {id: "DrivePaths", source: "style", sourceRef: {}, options: []};
        controller.viewIndex = 0;
        controller.inspection = {
            selectionIdsTopic: {getValue: () => [{id: 1, features}]},
            hoverIdsTopic: {getValue: () => []}
        };
        controller.mapInfo = {...spatialPolicyHarness(),maps: {getLayerStyleOptions: () => ({})}};
        controller.viewState = {styleLod: () => 7};
        controller.resolveInteractionTargetLayer = () => ({
            mapgetLayer, partition
        });
        controller.stylePlans = {};
        controller.stylePlans.hasInteractionLayerAffinity = () => true;
        controller.stylePlans.interactionEffect = () => null;
        controller.stylePlans.interactionFilterPlan = () => ({
            valid: true,
            issues: [],
            channels: [{
                channelId: "style-rule:0", scope: "relation", rewrite: false,
                featureTypes: ["Lane"], featureFields: [], entryFields: [],
                geometryTypes: 0, geometryName: "*",
                relation: {recursive: true, mergeTwoway: false}
            }]
        });
        controller.tileStream = {
            createFilterSubscription: vi.fn(
                (_definition: FilterSubscriptionDefinition) => ({
                    generation: 0,
                    setCoverage: vi.fn(),
                    isPending: () => false
                })
            )
        };
        controller.styledLayers = new Map();
        controller.subscribeToStyledLayer = () => ({unsubscribe: vi.fn()});
        controller.reconcileOwnedVisualizations = vi.fn();
        controller.destroyOwnedLayer = vi.fn();
        controller.localInteractionVisualizations = () => new Set();
        controller.localInteractionVisualizationsWithOverlays = new Set();

        controller.reconcileHighlightLayers([style]);

        const create = controller.tileStream.createFilterSubscription;
        expect(create).toHaveBeenCalledTimes(2);
        expect(create.mock.calls.map(([definition]: [FilterSubscriptionDefinition]) =>
            definition.channels[0])).toMatchObject([
            {featureFilter: 'id == "Lane.1"'},
            {featureFilter: 'id == "Lane.2"',
                entryFilter: '($source.id == "Lane.2" and $relationIndex == 3)'}
        ]);
        expect(create.mock.calls[0][0].channels[0].entryFilter).toBeUndefined();
        for (const [index, featureId] of ["Lane.1", "Lane.2"].entries()) {
            expect(create.mock.results[index].value.setCoverage)
                .toHaveBeenCalledWith({
                    partitions: [partition],
                    priorityPartitions: [partition],
                    roots: [{partition, featureId}]
                });
        }
        expect(controller.styledLayers.size).toBe(2);

        controller.reconcileHighlightLayers([style]);
        expect(create).toHaveBeenCalledTimes(2);
        expect(controller.destroyOwnedLayer).not.toHaveBeenCalled();

        features.pop();
        controller.reconcileHighlightLayers([style]);
        expect(create).toHaveBeenCalledTimes(2);
        expect(controller.styledLayers.size).toBe(1);
        expect(controller.destroyOwnedLayer).toHaveBeenCalledOnce();
        expect(controller.destroyOwnedLayer.mock.calls[0][0]
            .layer.filterPlan.channels[0].featureFilter).toBe('id == "Lane.2"');
    });

    it("rerenders camera-dependent line detail on the retained tile owner", () => {
        const controller = Object.create(ViewLayerController.prototype) as any;
        const state = {partitionKey: tileKey(7), status: "ready", subsetBlob: new Uint8Array([1])};
        const visualization = {
            state,
            setLod: vi.fn(),
            setLineSimplificationTolerance: vi.fn(),
            setDigitizationDirection: vi.fn(),
            setPointCloudScale: vi.fn(),
            isCurrentPresentationInstalled: vi.fn(() => false)
        };
        const owned = {
            layer: {tileStates: new Map([[state.partitionKey, state]])},
            visualizations: new Map([["visual", visualization]]),
            visualizationKeyByPartition: new Map([[state.partitionKey, "visual"]]),
            pendingPartitions: new Map()
        };
        controller.presentationStillDemanded = vi.fn(() => true);
        controller.presentationLod = vi.fn(() => 3);
        controller.lineSimplificationToleranceMeters = vi.fn(() => 2);
        controller.viewState = {viewStateFor: () => ({metersPerPixel: 1}), state: {digitizationDirectionState: {getValue: () => true}}};
        controller.shouldVisualize = vi.fn(() => true);
        controller.replaceVisualization = vi.fn();
        controller.queueVisualizationRender = vi.fn();
        controller.schedulePendingTiles = vi.fn();

        controller.reconcileOwnedVisualizations(owned);

        expect(visualization.setLineSimplificationTolerance).toHaveBeenCalledWith(2);
        expect(visualization.setDigitizationDirection).toHaveBeenCalledWith(true);
        expect(controller.queueVisualizationRender).toHaveBeenCalledWith(visualization);
        expect(controller.replaceVisualization).not.toHaveBeenCalled();
        expect(owned.visualizations.get("visual")).toBe(visualization);
    });

    it("reconciles hover masks without rebuilding regular presentation demand", async () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        controller.disposed = false;
        controller.reconcileQueued = false;
        controller.fullReconcileRequired = false;
        controller.interactionReconcileRequired = false;
        controller.lastViewportPresentationSignature = "viewport";
        controller.lastInteractionViewportSignature = "previous";
        controller.ngZone = {
            runOutsideAngular: (callback: () => void) => callback()
        };
        controller.styleService = {
            styles: new Map([
                ["visible", {visible: true}],
                ["hidden", {visible: false}]
            ])
        };
        controller.viewportPresentationSignature = vi.fn(() => "viewport");
        controller.interactionViewportSignature = vi.fn(() => "hover");
        controller.reconcile = vi.fn();
        controller.reconcileHighlightLayers = vi.fn();

        controller.scheduleInteractionReconcile();
        await Promise.resolve();

        expect(controller.reconcile).not.toHaveBeenCalled();
        expect(controller.reconcileHighlightLayers).toHaveBeenCalledWith([
            {visible: true}
        ]);
        expect(controller.lastInteractionViewportSignature).toBe("hover");
    });

    it("only keeps viewport tiles as a loading fallback within the same selected-feature scope", () => {
        const controller = Object.create(ViewLayerController.prototype) as any;
        const layer = {key: "Munich/Lane"};
        const style = {id: "Lanes", options: [
            {id: "selected", restrictsPointRulesToSelection: true, defaultValue: true}, {id: "color"}
        ]};
        controller.mapInfo = {maps: {getLayerStyleOptions: vi.fn(() => undefined)}};
        const initial = controller.styleBindings(layer, style);
        expect(initial).toEqual({selected: true});
        const selected = regularReplacementSlot(layer, style, initial);
        expect(regularReplacementSlot(layer, style, {...initial, color: "red"})).toBe(selected);
        controller.mapInfo.maps.getLayerStyleOptions.mockReturnValue({selected: false});
        const viewport = controller.styleBindings(layer, style);
        expect(viewport).toEqual({selected: false});
        expect(regularReplacementSlot(layer, style, viewport)).not.toBe(selected);
    });

    it("does not scan replacement coverage when no fallback exists", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        controller.retiringRegularLayers = new Map();
        controller.regularReplacementIsReady = vi.fn(() => false);

        controller.releaseRegularFallbackWhenReady({
            replacementSlot: "regular-slot"
        });

        expect(controller.regularReplacementIsReady).not.toHaveBeenCalled();
    });

    it("retires regular presentation when the current LOD has no active rules", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const style = {
            id: "style",
            visible: true,
            featureLayerStyle: {hasLayerAffinity: vi.fn(() => true)}
        };
        const mapgetLayer = {
            key: "Map/Road",
            mapId: "Map",
            layerId: "Road"
        };
        const existingLayer = {
            identity: {presentationKind: "regular"},
            dispose: vi.fn()
        };
        const existing = {
            layer: existingLayer,
            subscription: {unsubscribe: vi.fn()},
            visualizations: new Map(),
            visualizationKeyByPartition: new Map(),
            pendingPartitions: new Map(),
            disposeLayer: true,
            replacementSlot: "Map/Road/regular/style",
            replacementPartitionKeys: new Set()
        };
        controller.mapInfo = {...spatialPolicyHarness(),
            mapgetLayers: () => [mapgetLayer],
            maps: {
                getMapLayerVisibility: () => true
            },
            planStyleFilter: vi.fn(() => ({
                valid: true,
                channels: [],
                issues: []
            }))
        };
        const hidden = {getValue: () => false};
        controller.viewState = {
            state: {verticesState: hidden, digitizationDirectionState: hidden},
            getEffectiveMapLayerLevel: () => 13,
            visibleLayerTileIds: () => [7],
            styleLod: () => 2
        };
        controller.styleService = {styles: new Map([[style.id, style]])};
        controller.hoverDetails = {reconcileView: vi.fn()};
        controller.styledLayers = new Map([["previous-owner", existing]]);
        controller.retiringRegularLayers = new Map();
        controller.pendingVisualizationRenders = new Set();
        controller.localInteractionVisualizationsWithOverlays = new Set();
        controller.coverage = new ViewLayerCoverage(
            (layer, level) => controller.viewState.visibleLayerTileIds(controller.viewIndex, layer.mapId, layer.layerId, level),
            (layer, tiles, context) => controller.tileStream.discoverObjectPartitions(layer, tiles, context),
            () => controller.scheduleReconcile()
        );
        controller.featureSearch = {searchStyledLayersForView: () => []};
        controller.interactionReconcileRequired = false;
        controller.lastInteractionViewportSignature = "unchanged";
        controller.interactionViewportSignature = () => "unchanged";
        controller.occupancyChanged = {next: vi.fn()};
        controller.diagnostics = {notifyChanged: vi.fn(), notifyTileChanged: vi.fn()};
        controller.renderService = {pointCloudPolicy: {enabled: true}};

        controller.reconcile();

        expect(controller.styledLayers.size).toBe(0);
        expect(existing.subscription.unsubscribe).toHaveBeenCalledOnce();
        expect(existingLayer.dispose).toHaveBeenCalledOnce();
        expect(controller.retiringRegularLayers.size).toBe(0);
    });

    it("refreshes only non-search presentations for the selected map", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        controller.disposed = false;
        controller.sceneHandle = null;
        controller.occupancyChanged = {next: vi.fn()};
        controller.diagnostics = {notifyChanged: vi.fn(), notifyTileChanged: vi.fn()};
        controller.renderService = {pointCloudPolicy: {enabled: true}};
        controller.pendingVisualizationRenders = new Set();
        controller.localInteractionVisualizationsWithOverlays = new Set();
        controller.scheduleInteractionPresenceReconcile = vi.fn();

        const owned = (
            mapId: string,
            presentationKind: string,
            disposeLayer = true
        ) => {
            const visualization = {destroy: vi.fn()};
            const layer = {
                identity: {mapId, presentationKind},
                tileStates: new Map([[tileKey(7), {}]]),
                refresh: vi.fn(),
                dispose: vi.fn()
            };
            return {
                layer,
                subscription: {unsubscribe: vi.fn()},
                visualizations: new Map([["visual", visualization]]),
                visualizationKeyByPartition: new Map([[tileKey(7), "visual"]]),
                pendingPartitions: new Map(),
                disposeLayer,
                replacementSlot: null,
                replacementPartitionKeys: new Set(),
                visualization
            };
        };

        const regular = owned("MapA", "regular");
        const selection = owned("MapA", "selection");
        const search = owned("MapA", "search", false);
        const otherMap = owned("MapB", "regular");
        const fallback = owned("MapA", "regular");
        controller.styledLayers = new Map([
            ["regular", regular],
            ["selection", selection],
            ["search", search],
            ["other", otherMap]
        ]);
        controller.retiringRegularLayers = new Map([
            ["fallback-slot", {key: "fallback", owned: fallback}]
        ]);

        controller.refreshMap("MapA");

        expect(regular.visualization.destroy).toHaveBeenCalledOnce();
        expect(regular.layer.refresh).toHaveBeenCalledOnce();
        expect(selection.layer.refresh).toHaveBeenCalledOnce();
        expect(search.layer.refresh).not.toHaveBeenCalled();
        expect(search.visualization.destroy).not.toHaveBeenCalled();
        expect(otherMap.layer.refresh).not.toHaveBeenCalled();
        expect(fallback.subscription.unsubscribe).toHaveBeenCalledOnce();
        expect(fallback.layer.dispose).toHaveBeenCalledOnce();
        expect(controller.retiringRegularLayers.size).toBe(0);
        expect(controller.occupancyChanged.next).toHaveBeenCalledOnce();
        expect(controller.diagnostics.notifyChanged).toHaveBeenCalledOnce();
    });
    it("retires an inherited contribution when its pending successor is dropped", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        controller.sceneHandle = {scene: {}};
        controller.scheduleInteractionPresenceReconcile = vi.fn();
        const retireContribution = vi.spyOn(
            TileSubsetLayerVisualization,
            "retireContribution"
        ).mockImplementation(() => undefined);
        const owned = {
            layer: {identity: {presentationKind: "regular"}},
            pendingPartitions: new Map([[tileKey(7), {
                state: {},
                lod: 1,
                preservedContributionIdentity: "retained-contribution"
            }]])
        };

        try {
            controller.discardPendingTile(owned, tileKey(7));

            expect(owned.pendingPartitions.size).toBe(0);
            expect(retireContribution).toHaveBeenCalledWith(
                controller.sceneHandle,
                "retained-contribution"
            );
            expect(controller.scheduleInteractionPresenceReconcile)
                .toHaveBeenCalledWith(owned.layer, tileKey(7));
        } finally {
            retireContribution.mockRestore();
        }
    });

    it("keeps inherited contribution ownership across pending state updates", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        controller.presentationLod = vi.fn(() => 2);
        controller.lineSimplificationToleranceMeters = vi.fn(() => 4);
        controller.schedulePendingTiles = vi.fn();
        const previousState = {
            partition: tilePartition(7),
            partitionKey: tileKey(7)
        };
        const nextState = {
            partition: tilePartition(7),
            partitionKey: tileKey(7)
        };
        const owned = {
            layer: {},
            pendingPartitions: new Map([[tileKey(7), {
                state: previousState,
                lod: 1,
                preservedContributionIdentity: "retained-contribution"
            }]])
        };

        controller.enqueueTile(owned, nextState);

        expect(owned.pendingPartitions.get(tileKey(7))).toEqual({
            state: nextState,
            lod: 2,
            lineSimplificationToleranceMeters: 4,
            preservedContributionIdentity: "retained-contribution"
        });
    });

    it("dispatches queued rerenders only while global worker credit is free", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const first = {};
        const second = {};
        controller.sceneHandle = {scene: {}};
        controller.pendingVisualizationRenders = new Set([first, second]);
        controller.styledLayers = new Map();
        controller.renderService = {
            availableWorkerSlots: vi.fn()
                .mockReturnValueOnce(1)
                .mockReturnValueOnce(0)
        };
        controller.startVisualizationRender = vi.fn();

        controller.drainPendingTiles();

        expect(controller.startVisualizationRender).toHaveBeenCalledOnce();
        expect(controller.startVisualizationRender).toHaveBeenCalledWith(first);
        expect(controller.pendingVisualizationRenders).toEqual(new Set([second]));
    });

    it("interleaves new tile renders across styled layers", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const first = {id: "first"};
        const second = {id: "second"};
        const third = {id: "third"};
        let availableChecks = 0;
        const remaining = new Map([
            [first, 2],
            [second, 2],
            [third, 2]
        ]);
        controller.sceneHandle = {scene: {}};
        controller.nextStyledLayerDispatchIndex = 0;
        controller.pendingVisualizationRenders = new Set();
        controller.styledLayers = new Map([
            ["first", first],
            ["second", second],
            ["third", third]
        ]);
        controller.renderService = {
            availableWorkerSlots: vi.fn(() => availableChecks++ < 6 ? 1 : 0)
        };
        controller.dispatchOnePendingTile = vi.fn(owned => {
            const count = remaining.get(owned) ?? 0;
            if (!count) {
                return false;
            }
            remaining.set(owned, count - 1);
            return true;
        });

        controller.drainPendingTiles();

        expect(controller.dispatchOnePendingTile.mock.calls.map(
            ([owned]: [typeof first]) => owned.id
        )).toEqual([
            "first", "second", "third",
            "first", "second", "third"
        ]);
    });

    it("dispatches the measurement preview when ordinary render workers are occupied", () => {
        const controller = Object.create(ViewLayerController.prototype) as any;
        const ordinary = {owner: {mapgetLayer: {}}};
        const preview = {owner: {mapgetLayer: {renderLane: "drawing-preview"}}};
        controller.sceneHandle = {scene: {}};
        controller.pendingVisualizationRenders = new Set([ordinary, preview]);
        controller.styledLayers = new Map();
        const previewRenderer = {availableWorkerSlots: vi.fn().mockReturnValueOnce(1).mockReturnValue(0)};
        controller.renderService = {availableWorkerSlots: vi.fn(() => 0), previewRenderer: () => previewRenderer};
        controller.startVisualizationRender = vi.fn();
        controller.drainPendingTiles();
        expect(controller.startVisualizationRender).toHaveBeenCalledExactlyOnceWith(preview);
        expect(controller.pendingVisualizationRenders).toEqual(new Set([ordinary]));
    });

    it("reattaches scene owners by queueing rather than rendering immediately", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const regular = {reattach: vi.fn()};
        const retiring = {reattach: vi.fn()};
        controller.ngZone = {runOutsideAngular: (callback: () => void) => callback()};
        controller.styledLayers = new Map([["regular", {
            visualizations: new Map([["tile", regular]])
        }]]);
        controller.retiringRegularLayers = new Map([["slot", {owned: {
            visualizations: new Map([["tile", retiring]])
        }}]]);
        controller.queueVisualizationRender = vi.fn();
        controller.schedulePendingTiles = vi.fn();
        const scene = {scene: {}};

        controller.attachScene(scene);

        expect(regular.reattach).toHaveBeenCalledWith(scene);
        expect(retiring.reattach).toHaveBeenCalledWith(scene);
        expect(controller.queueVisualizationRender.mock.calls)
            .toEqual([[regular], [retiring]]);

        controller.detachScene();
        expect(regular.reattach).toHaveBeenLastCalledWith(null);
        expect(retiring.reattach).toHaveBeenLastCalledWith(null);
        expect(controller.queueVisualizationRender).toHaveBeenCalledTimes(2);
        expect(controller.schedulePendingTiles).toHaveBeenCalledOnce();
    });

    it("replays retained interaction masks after a contribution renders", async () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const visualization = {
            owner: {identity: {presentationKind: "regular"}},
            state: {
                partition: tilePartition(7),
                partitionKey: tileKey(7)
            },
            render: vi.fn().mockResolvedValue(true)
        };
        controller.sceneHandle = {scene: {}};
        controller.styledLayers = new Map();
        controller.applyLocalInteractionOverlays = vi.fn();
        controller.scheduleInteractionPresenceReconcile = vi.fn();
        controller.diagnostics = {notifyChanged: vi.fn(), notifyTileChanged: vi.fn()};
        controller.renderService = {pointCloudPolicy: {enabled: true}};
        controller.releaseRegularFallbackWhenReady = vi.fn();

        controller.startVisualizationRender(visualization);
        await vi.waitFor(() =>
            expect(controller.applyLocalInteractionOverlays)
                .toHaveBeenCalledOnce()
        );

        expect(controller.applyLocalInteractionOverlays)
            .toHaveBeenCalledWith(visualization);
        expect(controller.scheduleInteractionPresenceReconcile)
            .toHaveBeenCalledWith(visualization.owner, tileKey(7));
        expect(controller.diagnostics.notifyChanged).toHaveBeenCalledOnce();
    });

    it.each([
        new GpuMaterialBufferExhaustedError(11n, 256),
        new Error("Device upload failed")
    ])("reports a rejected render according to its failure type: %s", async error => {
        const controller = Object.create(ViewLayerController.prototype);
        controller.sceneHandle = {scene: {}};
        controller.infoMessages = {show: vi.fn()};
        controller.ngZone = {run: vi.fn(callback => callback())};
        const logError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            controller.startVisualizationRender({render: vi.fn().mockRejectedValue(error)});
            await vi.waitFor(() => {
                if (error instanceof GpuMaterialBufferExhaustedError) {
                    expect(controller.infoMessages.show).toHaveBeenCalledOnce();
                    expect(controller.ngZone.run).toHaveBeenCalledOnce();
                    expect(logError).not.toHaveBeenCalled();
                } else {
                    expect(logError).toHaveBeenCalledExactlyOnceWith("TileSubsetLayer visualization failed.", error);
                    expect(controller.infoMessages.show).not.toHaveBeenCalled();
                }
            });
        } finally {
            logError.mockRestore();
        }
    });

    it("retires batched tiles and pending successors while preserving siblings and reconciling presence", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const layer = {
            ownerId: "owner",
            identity: {presentationKind: "regular"},
            filterPlan: {channels: []},
            retainTileState: vi.fn(),
            releaseTileState: vi.fn()
        };
        const renderer = {cancel: vi.fn(), unregisterPointCloud: vi.fn()};
        const tile = (id: number) => {
            const state = {partition: tilePartition(id), partitionKey: tileKey(id), mapTileKey: `tile-${id}`};
            const visualization = new TileSubsetLayerVisualization(layer as never, state as never,
                `tile-${id}`, null, renderer as never, {} as never, 13, 0, 0, vi.fn()) as any;
            const gltf = {destroy: vi.fn()};
            const picks = {delete: vi.fn()};
            visualization.gltfPresentation = gltf;
            visualization.pickSubset = picks;
            return {state, visualization, gltf, picks, identity: [...visualization.contributionIdentities][0]};
        };
        const removed = tile(7), sibling = tile(8);
        const pending = {partitionKey: tileKey(9)};
        const installed = new Set([removed.identity, sibling.identity, "pending-9"]);
        const removeContributions = vi.fn((identities: string[]) => {
            identities.forEach(identity => installed.delete(identity));
        });
        const removeMask = vi.fn();
        const registry = {};
        const owned = {
            layer,
            pendingPartitions: new Map([[tileKey(9), {preservedContributionIdentity: "pending-9"}]]),
            visualizations: new Map([["tile-7", removed.visualization], ["tile-8", sibling.visualization]]),
            visualizationKeyByPartition: new Map([[tileKey(7), "tile-7"], [tileKey(8), "tile-8"]])
        };
        controller.sceneHandle = {scene: {
            gpuScene: {removeContributions}, gpuMaskController: {removeOwner: removeMask}, layerRegistry: registry
        }};
        controller.styledLayers = new Map([["style", owned]]);
        controller.pendingVisualizationRenders = new Set([removed.visualization, sibling.visualization]);
        controller.localInteractionVisualizationsWithOverlays = new Set(controller.pendingVisualizationRenders);
        controller.scheduleInteractionPresenceReconcile = vi.fn();
        controller.occupancyChanged = {next: vi.fn()};
        controller.diagnostics = {notifyChanged: vi.fn()};

        controller.handleStyledLayerEvent(layer, {type: "tiles-removed", states: [removed.state, pending]});

        expect(owned.pendingPartitions.size).toBe(0);
        expect([...owned.visualizationKeyByPartition]).toEqual([[tileKey(8), "tile-8"]]);
        expect([...owned.visualizations.values()]).toEqual([sibling.visualization]);
        expect([...controller.pendingVisualizationRenders]).toEqual([sibling.visualization]);
        expect([...controller.localInteractionVisualizationsWithOverlays]).toEqual([sibling.visualization]);
        expect(removeContributions.mock.calls).toEqual([[["pending-9"]], [[removed.identity]]]);
        expect([...installed]).toEqual([sibling.identity]);
        expect(removeMask.mock.calls).toEqual([
            [`interaction-mask\u0000pending-9`], [`interaction-mask\u0000${removed.identity}`]
        ]);
        expect(removed.gltf.destroy).toHaveBeenCalledExactlyOnceWith(registry);
        expect(removed.picks.delete).toHaveBeenCalledOnce();
        expect(renderer.cancel).toHaveBeenCalledExactlyOnceWith(removed.visualization.visualizationId);
        expect(renderer.unregisterPointCloud).toHaveBeenCalledExactlyOnceWith(removed.visualization.visualizationId);
        expect(layer.releaseTileState).toHaveBeenCalledExactlyOnceWith(removed.state);
        expect(sibling.gltf.destroy).not.toHaveBeenCalled();
        expect(sibling.picks.delete).not.toHaveBeenCalled();
        expect(controller.scheduleInteractionPresenceReconcile)
            .toHaveBeenCalledWith(layer, tileKey(9));
        expect(controller.scheduleInteractionPresenceReconcile).toHaveBeenLastCalledWith(layer);

        // Retiring the last local geometry must also refresh authored fallback demand.
        controller.scheduleInteractionPresenceReconcile.mockClear();
        controller.handleStyledLayerEvent(layer, {type: "tiles-removed", states: [sibling.state]});
        expect(owned.visualizations.size).toBe(0);
        expect(owned.visualizationKeyByPartition.size).toBe(0);
        expect(controller.pendingVisualizationRenders.size).toBe(0);
        expect(controller.localInteractionVisualizationsWithOverlays.size).toBe(0);
        expect(installed.size).toBe(0);
        expect(sibling.gltf.destroy).toHaveBeenCalledExactlyOnceWith(registry);
        expect(sibling.picks.delete).toHaveBeenCalledOnce();
        expect(controller.scheduleInteractionPresenceReconcile).toHaveBeenCalledExactlyOnceWith(layer);

        controller.scheduleInteractionPresenceReconcile.mockClear();
        for (const states of [[], [removed.state, pending]]) {
            controller.handleStyledLayerEvent(layer, {type: "tiles-removed", states});
        }
        expect(layer.releaseTileState).toHaveBeenCalledTimes(2);
        expect(removeMask).toHaveBeenCalledTimes(3);
        expect(controller.scheduleInteractionPresenceReconcile).not.toHaveBeenCalled();
        expect(controller.occupancyChanged.next).toHaveBeenCalledTimes(4);
        expect(controller.diagnostics.notifyChanged).toHaveBeenCalledTimes(4);
    });

    it("reconciles presence only for interaction targets in the changed tile", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const layer = {
            identity: {presentationKind: "regular"},
            mapgetLayer: {mapId: "Map", layerId: "Road"}
        };
        controller.inspection = {
            selectionIdsTopic: {getValue: () => [{features: [{
                mapTileKey: "tile-7",
                featureId: "Road.1:relation#2"
            }]}]},
            hoverIdsTopic: {getValue: () => []}
        };
        controller.parseFeaturePartition = vi.fn(target => ({
            mapId: "Map",
            layerId: "Road",
            partition: tilePartition(target.mapTileKey === "tile-7" ? 7 : 8)
        }));
        controller.scheduleInteractionReconcile = vi.fn();

        controller.scheduleInteractionPresenceReconcile(layer, tileKey(8));
        expect(controller.scheduleInteractionReconcile).not.toHaveBeenCalled();

        controller.scheduleInteractionPresenceReconcile(layer, tileKey(7));
        expect(controller.scheduleInteractionReconcile).toHaveBeenCalledOnce();
    });

    it("filters retained interaction targets against one local contribution", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const matching = {mapTileKey: "tile", featureId: "Road.1"};
        const missing = {mapTileKey: "tile", featureId: "Road.2"};
        const visualization = {
            owner: {
                identity: {presentationKind: "regular"},
                mapgetLayer: {key: "Map/Road"}
            },
            hasLocalInteractionTarget: vi.fn(target => target === matching),
            setInteractionOverlays: vi.fn()
        };
        controller.localInteractionOverlaysByLayer = new Map([["Map/Road", [{
            id: "selection",
            targets: [matching, missing],
            effect: {},
            order: 1
        }]]]);
        controller.localInteractionVisualizationsWithOverlays = new Set();

        controller.applyLocalInteractionOverlays(visualization);

        expect(visualization.setInteractionOverlays).toHaveBeenCalledWith([{
            id: "selection",
            targets: [matching],
            effect: {},
            order: 1
        }]);
    });

    it("resolves local interaction work directly from target tile ids", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const matching = {};
        const unrelated = {};
        controller.parseFeaturePartition = vi.fn(target => ({
            mapId: "Map",
            layerId: "Road",
            partition: tilePartition(target.featureId === "Road.7" ? 7 : 8)
        }));
        controller.styledLayers = new Map([["regular", {
            layer: {
                identity: {presentationKind: "regular"},
                mapgetLayer: {key: "Map/Road"}
            },
            visualizations: new Map([
                ["tile-7", matching],
                ["tile-8", unrelated]
            ]),
            visualizationKeyByPartition: new Map([
                [tileKey(7), "tile-7"],
                [tileKey(8), "tile-8"]
            ])
        }]]);
        controller.retiringRegularLayers = new Map();
        const overlays = new Map([["Map/Road", new Map([["hover", {
            id: "hover",
            targets: [{mapTileKey: "tile", featureId: "Road.7"}],
            effect: {},
            order: 1
        }]])]]);

        expect(controller.localInteractionVisualizations(overlays))
            .toEqual(new Set([matching]));
    });

    it("detects an exact relation already present in regular presentation", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const target = {
            mapTileKey: "tile",
            featureId: "Road.7:relation#2"
        };
        const visualization = {
            hasLocalInteractionTarget: vi.fn(() => true)
        };
        controller.parseFeaturePartition = vi.fn(() => ({
            mapId: "Map",
            layerId: "Road",
            partition: tilePartition(7)
        }));
        controller.styledLayers = new Map([["regular", {
            layer: {
                identity: {presentationKind: "regular"},
                mapgetLayer: {key: "Map/Road"}
            },
            visualizations: new Map([["tile-7", visualization]]),
            visualizationKeyByPartition: new Map([[tileKey(7), "tile-7"]])
        }]]);
        controller.retiringRegularLayers = new Map();

        expect(controller.hasLocalInteractionTarget({
            key: "Map/Road",
            mapId: "Map",
            layerId: "Road"
        }, target)).toBe(true);
        expect(visualization.hasLocalInteractionTarget)
            .toHaveBeenCalledWith(target);
    });

    it("keeps hidden sublayer fallback inside its visible map", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const mapgetLayer = {
            key: "Islands/Island-6-Local/Lane",
            mapId: "Islands/Island-6-Local",
            layerId: "Lane"
        };
        controller.viewIndex = 0;
        controller.parseFeaturePartition = vi.fn(() => ({
            mapId: mapgetLayer.mapId,
            layerId: mapgetLayer.layerId,
            partition: tilePartition(545379780)
        }));
        controller.mapInfo = {...spatialPolicyHarness(),
            mapgetLayer: vi.fn(() => mapgetLayer),
            maps: {
                maps: new Map([[mapgetLayer.mapId, {visible: [true, false]}]]),
                getMapLayerVisibility: vi.fn(() => false)
            }
        };
        controller.styledLayers = new Map();
        controller.viewState = {
            getEffectiveMapLayerLevel: vi.fn(() => 12)
        };

        expect(controller.resolveInteractionTargetLayer({
            mapTileKey: "Features:Islands/Island-6-Local:Lane:545379780:0",
            featureId: "Lane.545379780.75"
        })).toEqual({mapgetLayer, partition: tilePartition(545379780)});
        expect(controller.mapInfo.maps.getMapLayerVisibility)
            .not.toHaveBeenCalled();
        expect(controller.viewState.getEffectiveMapLayerLevel)
            .not.toHaveBeenCalled();
        controller.viewIndex = 1;
        expect(controller.resolveInteractionTargetLayer({mapTileKey: "tile", featureId: "Lane.545379780.75"})).toBeNull();
        controller.styledLayers.set("search", {layer: {identity: {presentationKind: "search", mapId: mapgetLayer.mapId, layerId: "Lane"}}});
        expect(controller.resolveInteractionTargetLayer({mapTileKey: "tile", featureId: "Lane.545379780.75"})).not.toBeNull();
    });

    it("reuses immutable interaction planning across hover targets", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        controller.stylePlans = new ViewStylePlans((...args) => controller.mapInfo.planStyleFilter(...args));
        const nativeStyle = {
            hasLayerAffinity: vi.fn(() => true),
            supportsHighlightMode: vi.fn(() => true),
            supportsInteractionEffect: vi.fn(() => true),
            interactionEffect: vi.fn(() => ({
                tint: [255, 0, 0, 255],
                tintMix: 1,
                opacity: 1,
                edgeWidth: 2,
                haloRadius: 0,
                haloOpacity: 0,
                stripeSpacing: 0,
                stripeWidth: 0,
                stripeOpacity: 0,
                stripeAngle: 45,
                stripeOffset: 0,
                stripeSoftness: 1
            }))
        };
        const style = {featureLayerStyle: nativeStyle};
        const mapgetLayer = {
            key: "Map/Road",
            mapId: "Map",
            layerId: "Road"
        };
        const plan = {valid: true, channels: [{}]};
        controller.mapInfo = {...spatialPolicyHarness(),planStyleFilter: vi.fn(() => plan)};
        const mode = coreLib.HighlightMode.HOVER_HIGHLIGHT;

        expect(controller.stylePlans.hasInteractionLayerAffinity(style, "Road")).toBe(true);
        expect(controller.stylePlans.hasInteractionLayerAffinity(style, "Road")).toBe(true);
        expect(controller.stylePlans.interactionFilterPlan(style, mapgetLayer, mode)).toBe(plan);
        expect(controller.stylePlans.interactionFilterPlan(style, mapgetLayer, mode)).toBe(plan);
        const firstEffect = controller.stylePlans.interactionEffect(
            style,
            mode,
            {},
            "options"
        );
        const secondEffect = controller.stylePlans.interactionEffect(
            style,
            mode,
            {},
            "options"
        );

        expect(firstEffect).toBe(secondEffect);
        expect(nativeStyle.hasLayerAffinity).toHaveBeenCalledOnce();
        expect(nativeStyle.supportsHighlightMode).toHaveBeenCalledOnce();
        expect(controller.mapInfo.planStyleFilter).toHaveBeenCalledOnce();
        expect(nativeStyle.supportsInteractionEffect).toHaveBeenCalledOnce();
        expect(nativeStyle.interactionEffect).toHaveBeenCalledOnce();
    });

    it("invalidates interaction planning after datasource metadata changes", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const style = {
            featureLayerStyle: {
                supportsHighlightMode: vi.fn(() => true)
            }
        };
        const mapgetLayer = {
            key: "Map/Road",
            mapId: "Map",
            layerId: "Road"
        };
        controller.styledLayers = new Map();
        controller.retiringRegularLayers = new Map();
        controller.stylePlans = new ViewStylePlans((...args) => controller.mapInfo.planStyleFilter(...args));
        controller.mapInfo = {...spatialPolicyHarness(),
            planStyleFilter: vi.fn(() => ({valid: true, channels: [{}]}))
        };

        controller.stylePlans.interactionFilterPlan(
            style,
            mapgetLayer,
            coreLib.HighlightMode.HOVER_HIGHLIGHT
        );
        controller.retireDataSources([]);
        controller.stylePlans.interactionFilterPlan(
            style,
            mapgetLayer,
            coreLib.HighlightMode.HOVER_HIGHLIGHT
        );

        expect(controller.mapInfo.planStyleFilter).toHaveBeenCalledTimes(2);
    });

    it("skips membership scans for identical regular coverage inputs", () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const layer = {mapgetLayer:{origin:'remote'},setPartitionCoverage: vi.fn()};
        const partitions = [1, 2, 3].map(tilePartition);
        const priorityPartitions = [2, 1, 3].map(tilePartition);
        controller.viewState={viewStateFor:vi.fn(()=>undefined)};
        controller.coverage = new ViewLayerCoverage(
            (layer, level) => controller.viewState.visibleLayerTileIds(controller.viewIndex, layer.mapId, layer.layerId, level),
            (layer, tiles, context) => controller.tileStream.discoverObjectPartitions(layer, tiles, context),
            () => controller.scheduleReconcile()
        );

        controller.coverage.setRegularCoverage(layer, partitions, priorityPartitions);
        controller.coverage.setRegularCoverage(layer, partitions, priorityPartitions);

        expect(layer.setPartitionCoverage).toHaveBeenCalledOnce();
    });

    it("keeps local coverage server-free while forwarding viewport measurement changes", () => {
        const discover = vi.fn(), visibleTiles = vi.fn();
        let basis: 'ground' | 'physical' = 'ground';
        const coverage = new ViewLayerCoverage(visibleTiles, discover, vi.fn(), () => ({
            west: 10, south: 48, width: 1, height: 1, camPosLon: 10.5, camPosLat: 48.5,
            metersPerPixel: 2, measurementBasis: basis
        }));
        const layer = {mapgetLayer: {origin: 'virtual'}, setPartitionCoverage: vi.fn()};
        const partitions = coverage.objectPartitionsForViewport(layer.mapgetLayer as never, spatialPolicyHarness().spatialRequestContext());
        expect(partitions).toEqual([{kind: 'object', id: '0'}]);
        expect(discover).not.toHaveBeenCalled();
        expect(visibleTiles).not.toHaveBeenCalled();
        coverage.setRegularCoverage(layer as never, partitions, partitions);
        basis = 'physical';
        coverage.setRegularCoverage(layer as never, partitions, partitions);
        expect(layer.setPartitionCoverage.mock.calls.map(call => call[3].measurementBasis)).toEqual(['ground', 'physical']);
        coverage.dispose();
    });

    it("retains object membership across a pan and retires it immediately on a policy change", async () => {
        const replies: Array<(result: ObjectDiscoveryCoverage) => void> = [];
        const visible = vi.fn(() => [101]);
        const coverage = new ViewLayerCoverage(visible, () => new Promise(resolve => replies.push(resolve)), vi.fn());
        const layer = {tileAssociationLevel: 13} as MapgetLayer;
        const context = spatialPolicyHarness().spatialRequestContext();
        const restricted = {...context, revision: "restricted"};
        const complete = async (index: number, id: string) => {
            replies[index]({associations: [{partition: objectPartition(id), discoveryTileId: 101}], expiresAtMs: null});
            await Promise.resolve();
        };
        try {
            expect(coverage.objectPartitionsForViewport(layer, context)).toEqual([]);
            await complete(0, "7");
            visible.mockReturnValue([102]);
            expect(coverage.objectPartitionsForViewport(layer, context)).toEqual([objectPartition("7")]);
            expect(coverage.objectPartitionsForViewport(layer, restricted)).toEqual([]);
            await complete(1, "8");
            expect(coverage.objectPartitionsForViewport(layer, restricted)).toEqual([]);
            await complete(2, "9");
            expect(coverage.objectPartitionsForViewport(layer, restricted)).toEqual([objectPartition("9")]);
        } finally {
            coverage.dispose();
        }
    });

    it("discovers object coverage at the advertised association level", async () => {
        const controller = Object.create(
            ViewLayerController.prototype
        ) as any;
        const layer = {
            mapId: "Map", layerId: "Objects", key: "SmartMap/Road",
            tileAssociationLevel: 13
        };
        const partitions = [
            objectPartition("9007199254740993"),
            objectPartition("18446744073709551615")
        ];
        controller.disposed = false;
        controller.viewIndex = 3;
        controller.mapInfo = spatialPolicyHarness();
        controller.coverage = new ViewLayerCoverage(
            (layer, level) => controller.viewState.visibleLayerTileIds(controller.viewIndex, layer.mapId, layer.layerId, level),
            (layer, tiles, context) => controller.tileStream.discoverObjectPartitions(layer, tiles, context),
            () => controller.scheduleReconcile()
        );
        controller.viewState = {
            visibleLayerTileIds: vi.fn(() => [101, 102])
        };
        controller.tileStream = {
            discoverObjectPartitions: vi.fn(async () => ({
                associations: partitions.map((partition, index) => ({
                    partition,
                    discoveryTileId: 101 + index
                })),
                expiresAtMs: null
            }))
        };
        controller.scheduleReconcile = vi.fn();

        expect(controller.coverage.objectPartitionsForViewport(layer, controller.mapInfo.spatialRequestContext())).toEqual([]);
        await vi.waitFor(() =>
            expect(controller.scheduleReconcile).toHaveBeenCalledOnce()
        );

        expect(controller.viewState.visibleLayerTileIds)
            .toHaveBeenCalledWith(3, "Map", "Objects", 13);
        expect(controller.tileStream.discoverObjectPartitions)
            .toHaveBeenCalledWith(layer, [101, 102], spatialPolicyHarness().spatialRequestContext());
        expect(controller.coverage.objectPartitionsForViewport(layer, controller.mapInfo.spatialRequestContext()))
            .toStrictEqual(partitions);
        expect(controller.tileStream.discoverObjectPartitions)
            .toHaveBeenCalledOnce();
    });
});
