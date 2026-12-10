import "@angular/compiler";
import { Subject } from "rxjs";
import { WebMercatorViewport } from "@deck.gl/core";
import { addMetersToLngLat } from "@math.gl/web-mercator";
import { describe, expect, it, vi } from "vitest";
import type { TileFeatureId } from "../../../../app/inspection/inspection.model";
import { DeckMapView2D } from "../../../../app/mapview/deck/deck-view2d.controller";
import { DeckMapView3D } from "../../../../app/mapview/deck/deck-view3d.controller";
import { ErdblickVectorLayer } from "../../../../app/mapview/deck/erdblick-vector.layer";
import { DeckGltfNodeLayer, DeckGltfPickProxyLayer } from "../../../../app/mapview/deck/deck-gltf-node.layer";
import { VIEW_VERTEX_STYLE_ORDER } from "../../../../app/mapview/deck/tile-subset-interaction.model";
import {
    DECK_MAP_FAR_Z_MULTIPLIER,
    DECK_MAP_FOV_DEGREES,
    DECK_MAP_NEAR_Z_MULTIPLIER
} from "../../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter";

function createView() {
    const view = new DeckMapView2D(
        0,
        "canvas",
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { state: {} } as never,
        {} as never,
        {} as never,
        {} as never, Object.assign({} as never, { viewIdAt: (index: number) => String(index), viewIds: ["0", "1"], focusedView: 0 }) as never, { state: {} } as never, {} as never as never, {} as never
    );
    return view;
}

/** Creates the perspective sibling used when a test exercises depth reconstruction. */
function create3DView(viewIds = ["0", "1"]) {
    return new DeckMapView3D(
        0,
        "canvas",
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { state: {} } as never,
        {} as never,
        {} as never,
        {} as never, Object.assign({} as never, { viewIdAt: (index: number) => viewIds[index], viewIds, mapZoomStep: 0.2,
            focusedView: 0, focusedViewIdState: new Subject<string>() }) as never, { state: {} } as never, {} as never as never, {} as never
    );
}

function subsetPickResolver(
    mapTileKey: string
): (address: number) => TileFeatureId[] {
    return address => [{
        mapTileKey,
        featureId: `feature-${address}`
    }];
}

describe("Deck rendered-feature picking", () => {
    it("opens the painted GLTF mesh and places the marker on its roof when another box overlaps", async () => {
        const view = createView() as any;
        const tileKey = "Island-3D/Display3D/545666604";
        const proxy = new DeckGltfPickProxyLayer({
            id: "building bounds", tileKey, drillPickEligible: true,
            coordinateOrigin: [0, 0, 0], contributions: [],
            subsetPickResolver: subsetPickResolver(tileKey)
        } as never);
        const painted = new DeckGltfNodeLayer({id: "buildings", markerAnchorEligible: true} as never);
        const roof = {mapTileKey: tileKey, featureId: "DisplayMesh.545666604.6"};
        vi.spyOn(painted, "resolveSurfaceFeatures").mockReturnValue([roof]);
        const coordinate = [13.404332, 52.519602, 36.22];
        const boxHit = {x: 400, y: 240, index: 0, object: {featureAddress: 52}, layer: proxy};
        const surfaceRead = vi.fn().mockResolvedValue({index: 5, coordinate, layer: painted});
        view.inspectionState = {state: {drillPickRadius: 2, inspectionsLimit: 10}};
        view.deck = {props: {layers: [proxy, painted]}, pickObjectAsync: surfaceRead};

        const click = await view.picking.click(boxHit, "touch");
        expect(click).toEqual({featureIds: [roof], markerPosition: coordinate});
        expect(surfaceRead).toHaveBeenCalledWith({
            x: 400, y: 240, radius: 2, layerIds: ["buildings"], unproject3D: true
        });
    });

    it("acquires navigation targets through the real view wiring before and after reordering", () => {
        const viewIds = ["4", "7"];
        const view = create3DView(viewIds) as any;
        const target = {position: [11, 48, 0], origin: "ground"};
        const resolve = vi.spyOn(view, "resolveControllerNavigationTarget").mockReturnValue(target);
        const controller = view.createDeckControllerOptions();
        for (const reordered of [false, true]) {
            if (reordered) viewIds.reverse();
            const deckView = view.createMapDeckView(controller);
            const viewport = deckView.makeViewport({width: 1000, height: 700,
                viewState: {longitude: 11, latitude: 48, zoom: 16, pitch: 55}});
            const acquired = controller.getInteractionTarget({
                viewId: deckView.id, viewport, screenPosition: [500, 350],
                operation: "rotate", source: "pointer"
            });
            expect(deckView.id).toBe("4");
            expect(acquired?.coordinate).toEqual(target.position);
            expect(view.createFirstPersonDeckView().id).toBe(deckView.id);
        }
        expect(resolve).toHaveBeenCalledTimes(2);
    });

    it("uses one configured-radius deep query, excludes untagged layers, and continues after an unresolved hit", async () => {
        const view = createView();
        const unselectableLayer = {
            id: "base-unselectable",
            props: {
                drillPickEligible: true,
                tileKey: "map-a/tile",
                featureAddresses: [0xffffffff],
                subsetPickResolver: subsetPickResolver("map-a/tile")
            }
        };
        const selectableLayer = {
            id: "base-selectable",
            props: {
                drillPickEligible: true,
                tileKey: "map-b/tile",
                featureAddresses: [7],
                subsetPickResolver: subsetPickResolver("map-b/tile")
            }
        };
        const highlightLayer = {
            id: "selection-highlight",
            props: { pickable: true, drillPickEligible: false }
        };
        const searchLayer = {
            id: "search-results",
            props: { pickable: true }
        };
        const pickMultipleObjects = vi.fn(() => [
            { layer: unselectableLayer, index: 0 },
            { layer: selectableLayer, index: 0 }
        ]);
        (view as any).deck = {
            props: { layers: [unselectableLayer, selectableLayer, highlightLayer, searchLayer] },
            pickMultipleObjects
        };

        const result = await view.drillPickFeatures({ x: 12, y: 24 }, 3, 5);

        expect(pickMultipleObjects).toHaveBeenCalledOnce();
        expect(pickMultipleObjects).toHaveBeenCalledWith({
            x: 12,
            y: 24,
            radius: 3,
            depth: 5,
            layerIds: ["base-unselectable", "base-selectable"],
            unproject3D: false
        });
        expect(result).toEqual({
            topFeatureIds: [{ mapTileKey: "map-b/tile", featureId: "feature-7" }],
            featureIds: [{ mapTileKey: "map-b/tile", featureId: "feature-7" }]
        });
    });

    it("flattens merged objects and deduplicates by the full tile-feature identity", async () => {
        const view = createView();
        const mergedLayer = {
            id: "merged-base",
            props: {
                drillPickEligible: true,
                subsetPickResolver: (address: number): TileFeatureId[] => [{
                    mapTileKey: address === 0
                        ? "map-a/tile"
                        : "map-b/tile",
                    featureId: address === 2 ? "feature-5" : "feature-4"
                }]
            }
        };
        const pickMultipleObjects = vi.fn(() => [
            {
                layer: mergedLayer,
                object: {
                    featureAddresses: [0, 0, 1]
                }
            },
            {
                layer: mergedLayer,
                object: {
                    featureAddresses: [2]
                }
            }
        ]);
        (view as any).deck = {
            props: { layers: [mergedLayer] },
            pickMultipleObjects
        };

        expect(await view.drillPickFeatures({ x: 0, y: 0 }, 1, 3)).toEqual({
            topFeatureIds: [
                { mapTileKey: "map-a/tile", featureId: "feature-4" },
                { mapTileKey: "map-b/tile", featureId: "feature-4" }
            ],
            featureIds: [
                { mapTileKey: "map-a/tile", featureId: "feature-4" },
                { mapTileKey: "map-b/tile", featureId: "feature-4" },
                { mapTileKey: "map-b/tile", featureId: "feature-5" }
            ]
        });
    });

    it("orders vector candidates by z-index without moving external picks", async () => {
        const view = createView() as any;
        const layer = new ErdblickVectorLayer({
            id: "gpu-scene",
            data: [],
            scene: {} as never,
            flattenZ: false,
            drillPickEligible: true
        });
        const externalLayer = {
            id: "external",
            props: {
                drillPickEligible: true,
                tileKey: "external/tile",
                featureAddresses: [7],
                subsetPickResolver: subsetPickResolver("external/tile")
            }
        };
        const orders = [
            { zIndex: 5, primitiveOrder: 2 },
            { zIndex: 10, primitiveOrder: 1 },
            { zIndex: 10, primitiveOrder: 2 }
        ];
        view.gpu.scene = {
            pickOrder: (index: number) => orders[index],
            resolvePick: (index: number): TileFeatureId[] => [{
                mapTileKey: "map/tile",
                featureId: `feature-${index}`
            }]
        };
        view.deck = {
            props: { layers: [layer, externalLayer] },
            pickMultipleObjects: vi.fn(() => [
                { layer, object: { globalPickIndex: 0 }, index: 0 },
                { layer: externalLayer, index: 0 },
                { layer, object: { globalPickIndex: 1 }, index: 1 },
                { layer, object: { globalPickIndex: 2 }, index: 2 }
            ])
        };

        const result = await view.drillPickFeatures({ x: 0, y: 0 }, 4, 4);
        expect(result.topFeatureIds).toEqual([
            { mapTileKey: "map/tile", featureId: "feature-2" }
        ]);
        expect(result.featureIds).toEqual([
            { mapTileKey: "map/tile", featureId: "feature-2" },
            { mapTileKey: "external/tile", featureId: "feature-7" },
            { mapTileKey: "map/tile", featureId: "feature-1" },
            { mapTileKey: "map/tile", featureId: "feature-0" }
        ]);
    });

    it("keeps the bridge as the first hit when drilling reveals a hidden vertex and its line", async () => {
        const view = createView() as any;
        const ids = ["Bridge", "Line", "Hidden vertex", "Adjacent exposed vertex"];
        view.gpu.scene = {
            showOccludedVertices: false,
            pickOrder: (index: number) => ({
                styleOrder: index >= 2 ? VIEW_VERTEX_STYLE_ORDER : 20,
                zIndex: index >= 2 ? 1000000 : 0,
                primitiveOrder: index
            }),
            resolvePick: (index: number) => [{mapTileKey: "tile", featureId: ids[index]}]
        };
        const layer = new ErdblickVectorLayer({
            id: "gpu-scene", data: [], scene: view.gpuScene, flattenZ: false, drillPickEligible: true
        });
        const hits = ids.map((_, index) => ({layer, index, object: {globalPickIndex: index}}));
        view.deck = {
            props: {layers: [layer]},
            getCanvas: () => ({clientWidth: 800, clientHeight: 600}),
            pickMultipleObjects: () => hits,
            pickObjectsAsync: async () => [hits[0], hits[3]]
        };
        const picks = await view.drillPickFeatures({x: 30, y: 40}, 1, 4);
        expect(picks.topFeatureIds).toEqual([{mapTileKey: "tile", featureId: "Bridge"}]);
        expect(picks.featureIds.map((pick: TileFeatureId) => pick.featureId))
            .toEqual(["Bridge", "Adjacent exposed vertex", "Line"]);
    });

    it("selects only the top unique feature on primary click", async () => {
        const view = createView() as any;
        const top = { mapTileKey: "map/tile", featureId: "top" };
        const lower = { mapTileKey: "map/tile", featureId: "lower" };
        view.picking.desktopDrillPickingEnabled = true;
        view.inspectionState = {
            focusedView: 0,
            state: { drillPickRadius: 2, inspectionsLimit: 10, selectionState: new Subject() },
            unsetUnlockedSelections: vi.fn()
        };
        view.inspectionSelection = { inspectFeatureIds: vi.fn() };
        view.coordinatesService = {
            state: { marker: false },
            mouseClickCoordinates: { next: vi.fn() }
        };
        view.menuService = { tileOutline: { next: vi.fn() } };
        view.picking.drillPickFeatures = vi.fn(() => ({
            topFeatureIds: [top],
            featureIds: [top, lower]
        }));
        view.pickCartographic = vi.fn(() => null);

        await view.onClick(
            { x: 10, y: 20 },
            { srcEvent: { button: 0, pointerType: "mouse", ctrlKey: false } }
        );

        expect(view.inspectionSelection.inspectFeatureIds)
            .toHaveBeenCalledWith([top], false);
    });

    it.each(["selection", "background click"])("ignores a late located click after a newer %s", async change => {
        const view = createView() as any;
        const selectionState = new Subject();
        view.picking.desktopDrillPickingEnabled = true;
        view.inspectionState = {
            state: {drillPickRadius: 2, inspectionsLimit: 10, selectionState},
            unsetUnlockedSelections: vi.fn()
        };
        view.inspectionSelection = {inspectFeatureIds: vi.fn()};
        view.menuService = {tileOutline: {next: vi.fn()}};
        let finish!: (value: unknown) => void;
        view.picking.drillPickFeatures = vi.fn(() => new Promise(resolve => { finish = resolve; }));
        const pending = view.onClick({x: 10, y: 20}, {srcEvent: {button: 0}});
        if (change === "selection") selectionState.next([]);
        else await view.onClick(undefined, {srcEvent: {button: 0}});
        finish({topFeatureIds: [{mapTileKey: "remote", featureId: "Road.7"}], featureIds: []});
        await pending;
        expect(view.inspectionSelection.inspectFeatureIds).not.toHaveBeenCalled();
        expect(selectionState.observed).toBe(false);
    });

    it("selects every member of the top merged point without selecting lower objects", async () => {
        const view = createView() as any;
        const first = { mapTileKey: "map/tile", featureId: "merged-a" };
        const second = { mapTileKey: "map/tile", featureId: "merged-b" };
        const lower = { mapTileKey: "map/tile", featureId: "lower" };
        view.picking.desktopDrillPickingEnabled = true;
        view.inspectionState = {
            focusedView: 0,
            state: { drillPickRadius: 2, inspectionsLimit: 10, selectionState: new Subject() },
            unsetUnlockedSelections: vi.fn()
        };
        view.inspectionSelection = { inspectFeatureIds: vi.fn() };
        view.coordinatesService = {
            state: { marker: false },
            mouseClickCoordinates: { next: vi.fn() }
        };
        view.menuService = { tileOutline: { next: vi.fn() } };
        view.picking.drillPickFeatures = vi.fn(() => ({
            topFeatureIds: [first, second],
            featureIds: [first, second, lower]
        }));
        view.pickCartographic = vi.fn(() => null);

        await view.onClick(
            { x: 10, y: 20 },
            { srcEvent: { button: 0, pointerType: "mouse", ctrlKey: false } }
        );

        expect(view.inspectionSelection.inspectFeatureIds)
            .toHaveBeenCalledWith([first, second], false);
    });

    it("picks after a touch tap when no pointer-down picking info is available", async () => {
        const view = createView() as any;
        const tapped = { mapTileKey: "map/tile", featureId: "tapped" };
        view.picking.desktopDrillPickingEnabled = false;
        view.inspectionState = {
            focusedView: 0,
            state: { drillPickRadius: 5, inspectionsLimit: 10, selectionState: new Subject() },
            unsetUnlockedSelections: vi.fn()
        };
        view.inspectionSelection = { inspectFeatureIds: vi.fn() };
        view.coordinatesService = {
            state: { marker: false },
            mouseClickCoordinates: { next: vi.fn() }
        };
        view.menuService = { tileOutline: { next: vi.fn() } };
        view.picking.drillPickFeatures = vi.fn(() => ({
            topFeatureIds: [tapped],
            featureIds: [tapped]
        }));
        view.pickCartographic = vi.fn(() => null);

        await view.onClick(
            { x: 10, y: 20 },
            { srcEvent: { button: 0, pointerType: "touch", ctrlKey: false } }
        );

        expect(view.picking.drillPickFeatures).toHaveBeenCalledWith({ x: 10, y: 20 }, 5, 1);
        expect(view.inspectionSelection.inspectFeatureIds)
            .toHaveBeenCalledWith([tapped], false);
    });

    it("preserves merged membership from the direct touch pick", async () => {
        const view = createView() as any;
        const first = { mapTileKey: "map/tile", featureId: "merged-a" };
        const second = { mapTileKey: "map/tile", featureId: "merged-b" };
        const mergedLayer = {
            props: {
                subsetPickResolver: (address: number) =>
                    address === 1 ? [first] : [second]
            }
        };
        view.picking.desktopDrillPickingEnabled = false;
        view.inspectionState = {
            focusedView: 0,
            state: { drillPickRadius: 5, inspectionsLimit: 10, selectionState: new Subject() },
            unsetUnlockedSelections: vi.fn()
        };
        view.inspectionSelection = { inspectFeatureIds: vi.fn() };
        view.coordinatesService = {
            state: { marker: false },
            mouseClickCoordinates: { next: vi.fn() }
        };
        view.menuService = { tileOutline: { next: vi.fn() } };
        view.picking.drillPickFeatures = vi.fn();
        view.pickCartographic = vi.fn(() => null);

        await view.onClick(
            {
                x: 10,
                y: 20,
                layer: mergedLayer,
                object: { featureAddresses: [1, 2] }
            },
            { srcEvent: { button: 0, pointerType: "touch", ctrlKey: false } }
        );

        expect(view.picking.drillPickFeatures).not.toHaveBeenCalled();
        expect(view.inspectionSelection.inspectFeatureIds)
            .toHaveBeenCalledWith([first, second], false);
    });

    it("separates the configured-radius anchor and deep hover queries", async () => {
        const view = createView() as any;
        const baseLayer = {
            id: "base-path",
            props: {
                drillPickEligible: true,
                navigationAnchorEligible: true,
                featureAddresses: [7],
                subsetPickResolver: subsetPickResolver("map/tile")
            }
        };
        const pickObjectAsync = vi.fn(async () => ({ layer: baseLayer, index: 0 }));
        const pickObjectsAsync = vi.fn(async () => [{ layer: baseLayer, index: 0 }]);
        view.picking.deckCanvasPointerInside = true;
        view.picking.latestHoverPosition = { x: 12, y: 24 };
        view.inspectionState = { state: { drillPickRadius: 6 } };
        view.inspectionSelection = { setHoveredFeatures: vi.fn() };
        view.picking.groundNavigationTarget = vi.fn(() => ({ position: [11, 48, 0] }));
        view.setHoverNavigationPivot = vi.fn();
        view.deck = {
            props: { layers: [baseLayer] },
            getCanvas: () => ({ clientWidth: 100, clientHeight: 100 }),
            pickObjectAsync,
            pickObjectsAsync,
            setProps: vi.fn()
        };

        await view.picking.processHoverAnchorPick({ x: 12, y: 24 });

        expect(pickObjectAsync).toHaveBeenCalledWith({
            x: 12,
            y: 24,
            radius: 6,
            layerIds: ["base-path"],
            unproject3D: false
        });
        expect(pickObjectsAsync).not.toHaveBeenCalled();
        expect(view.inspectionSelection.setHoveredFeatures)
            .toHaveBeenCalledWith([{
                mapTileKey: "map/tile",
                featureId: "feature-7"
            }]);

        await view.picking.processHoverDetailPick({ x: 12, y: 24 });

        expect(pickObjectsAsync).toHaveBeenCalledWith({
            x: 6,
            y: 18,
            width: 13,
            height: 13,
            layerIds: ["base-path"],
            maxObjects: 10
        });
        expect(view.inspectionSelection.setHoveredFeatures)
            .toHaveBeenCalledWith([{
                mapTileKey: "map/tile",
                featureId: "feature-7"
            }]);
        // The deep pick resolved to the same logical stack, so it is not republished.
        expect(view.inspectionSelection.setHoveredFeatures).toHaveBeenCalledTimes(1);
    });

    it("does not let a fast anchor collapse a settled drill-pick stack", async () => {
        const view = createView() as any;
        const baseLayer = {
            id: "base-path",
            props: {
                drillPickEligible: true,
                navigationAnchorEligible: true,
                featureAddresses: [7],
                subsetPickResolver: subsetPickResolver("map/tile")
            }
        };
        const top = { mapTileKey: "map/tile", featureId: "feature-7" };
        const lower = { mapTileKey: "map/tile", featureId: "feature-8" };
        view.picking.deckCanvasPointerInside = true;
        view.picking.latestHoverPosition = { x: 12, y: 24 };
        view.inspectionState = { state: { drillPickRadius: 6 } };
        view.inspectionSelection = { setHoveredFeatures: vi.fn() };
        view.hoveredFeatureIds.next([top, lower]);
        view.deck = {
            props: { layers: [baseLayer] },
            pickObjectAsync: vi.fn(async () => ({ layer: baseLayer, index: 0 })),
            setProps: vi.fn()
        };

        await view.picking.processHoverAnchorPick({ x: 12, y: 24 });

        expect(view.hoveredFeatureIds.getValue()).toEqual([top, lower]);
        expect(view.inspectionSelection.setHoveredFeatures).not.toHaveBeenCalled();
    });

    it("reads mesh depth once the hover settles and keeps moving highlights inexpensive", async () => {
        const view = create3DView() as any;
        const layer = {
            id: "gpu-vector",
            props: {
                drillPickEligible: true,
                navigationAnchorEligible: true,
                subsetPickResolver: subsetPickResolver("map/tile"),
                featureAddresses: [7]
            }
        };
        const position = {x: 12, y: 24};
        const identity = {layer, index: 0, coordinate: [11, 48], ...position};
        const surface = [11.001, 48.001, 29.13];
        const pickObjectAsync = vi.fn()
            .mockResolvedValueOnce(identity)
            .mockResolvedValueOnce({...identity, coordinate: surface});
        view.inspectionState = {state: {drillPickRadius: 6}};
        view.inspectionSelection = {setHoveredFeatures: vi.fn()};
        view.setHoverNavigationPivot = vi.fn();
        view.picking.deckCanvasPointerInside = true;
        view.picking.latestHoverPosition = position;
        view.deck = {
            props: {layers: [layer]}, setProps: vi.fn(),
            getCanvas: () => ({clientWidth: 100, clientHeight: 100}),
            pickObjectAsync, pickObjectsAsync: vi.fn(async () => [identity])
        };

        await view.picking.processHoverAnchorPick(position);
        expect(pickObjectAsync).toHaveBeenNthCalledWith(1, {
            ...position, radius: 6, layerIds: ["gpu-vector"], unproject3D: false
        });
        expect(view.setHoverNavigationPivot).toHaveBeenLastCalledWith(null);
        expect(view.inspectionSelection.setHoveredFeatures).toHaveBeenCalledWith([
            {mapTileKey: "map/tile", featureId: "feature-7"}
        ]);

        await view.picking.processHoverDetailPick(position);
        expect(pickObjectAsync).toHaveBeenNthCalledWith(2, {
            ...position, radius: 6, layerIds: ["gpu-vector"], unproject3D: true
        });
        expect(view.setHoverNavigationPivot).toHaveBeenLastCalledWith({
            position: surface, origin: "feature"
        });
    });

    it("samples one exact top surface from the controller's view-local acquisition", () => {
        const view = create3DView() as any;
        const viewport = new WebMercatorViewport({
            id: "deck-0",
            x: 40,
            y: 60,
            width: 1000,
            height: 700,
            longitude: 11,
            latitude: 48,
            zoom: 17,
            pitch: 55,
            bearing: 30
        });
        const depthCoordinate: [number, number, number] = [11.25, 48.5, 123];
        const baseLayer = {
            id: "gpu-vector",
            props: { navigationAnchorEligible: true }
        };
        const pickObject = vi.fn(() => ({
            layer: baseLayer,
            index: 0,
            coordinate: depthCoordinate
        }));
        view.inspectionState = { state: { drillPickRadius: 6 } };
        view.deck = {
            props: { layers: [baseLayer] },
            getViewports: () => [viewport],
            pickObject
        };
        view.picking.groundNavigationTarget = vi.fn();
        const preventDefault = vi.fn();

        view.deckCanvasPointerDown({
            button: 2,
            preventDefault
        });
        const target = view.resolveControllerNavigationTarget({
            viewId: "deck-0",
            operation: "rotate",
            source: "pointer",
            screenPosition: [12, 24],
            viewport
        });

        expect(preventDefault).toHaveBeenCalledOnce();
        expect(pickObject).toHaveBeenCalledWith({
            x: 52,
            y: 84,
            radius: 6,
            layerIds: ["gpu-vector"],
            unproject3D: true
        });
        expect(target).toEqual({
            position: depthCoordinate,
            origin: "feature"
        });
        expect(view.picking.groundNavigationTarget).not.toHaveBeenCalled();
    });

    it("uses the local surface height at each press on the same sloped mesh", () => {
        const view = create3DView() as any;
        const viewport = new WebMercatorViewport({
            width: 1000, height: 700, longitude: 11, latitude: 48, zoom: 17, pitch: 65
        });
        const layer = {id: "gpu-vector", props: {navigationAnchorEligible: true}};
        const pickObject = vi.fn(({x, y}: {x: number; y: number}) => ({
            layer, index: 47, object: {globalPickIndex: 47},
            coordinate: viewport.unproject([x, y], {targetZ: x === 480 ? 8.64 : 29.13})
        }));
        view.deck = {props: {layers: [layer]}, pickObject};
        view.inspectionState = {state: {drillPickRadius: 6}};
        for (const [x, height] of [[480, 8.64], [520, 29.13]]) {
            const target = view.resolveControllerNavigationTarget({
                viewId: "deck-0", operation: "rotate", source: "pointer",
                screenPosition: [x, 350], viewport
            });
            expect(target.origin).toBe("feature");
            expect(target.position[2]).toBeCloseTo(height, 7);
            expect(viewport.project(target.position)[0]).toBeCloseTo(x, 3);
        }
    });

    it("does not move the navigation pivot or start a hover pick while dragging", () => {
        const view = createView() as any;
        view.picking.deckCanvasPointerInside = true;
        view.coordinatesService = { mouseMoveCoordinates: { next: vi.fn() } };
        view.pickCartographic = vi.fn(() => ({ lon: 11, lat: 48, alt: 0 }));
        view.picking.groundNavigationTarget = vi.fn();
        view.setHoverNavigationPivot = vi.fn();
        view.picking.queueHoverPicks = vi.fn();

        view.onCanvasPointerMove({ offsetX: 12, offsetY: 24, buttons: 1 });

        expect(view.setHoverNavigationPivot).not.toHaveBeenCalled();
        expect(view.picking.groundNavigationTarget).not.toHaveBeenCalled();
        expect(view.picking.queueHoverPicks).not.toHaveBeenCalled();
    });

    it("keeps camera interaction active while a wheel target is retained between packets", () => {
        const view = create3DView() as any;
        view.layerController = { setCameraInteracting: vi.fn() };
        view.picking.cancelHoverPickScheduling = vi.fn();
        view.picking.queueHoverPicks = vi.fn();
        view.picking.latestHoverPosition = { x: 12, y: 24 };
        view.picking.pointerEnter();

        view.noteCameraInteraction({
            interactionTargetPosition: [11, 48, 120]
        });

        expect(view.isCameraInteracting).toBe(true);
        expect(view.layerController.setCameraInteracting).toHaveBeenCalledWith(true);
        expect(view.picking.queueHoverPicks).not.toHaveBeenCalled();

        view.noteCameraInteraction({ interactionTargetPosition: undefined });

        expect(view.isCameraInteracting).toBe(false);
        expect(view.layerController.setCameraInteracting).toHaveBeenLastCalledWith(false);
        expect(view.picking.queueHoverPicks).toHaveBeenCalledWith({ x: 12, y: 24 });
    });

    it("applies feature clearance only to renderer feature origins", () => {
        const view = create3DView() as any;
        view.viewSettings.featureZoomClearanceMeters = 20;

        expect(view.minimumTargetDistanceForOrigin("feature")).toBe(20);
        expect(view.minimumTargetDistanceForOrigin("path")).toBe(20);
        expect(view.minimumTargetDistanceForOrigin("gltf-proxy")).toBe(20);
        expect(view.minimumTargetDistanceForOrigin("ground")).toBeUndefined();
        expect(view.minimumTargetDistanceForOrigin("unknown")).toBeUndefined();

        view.viewSettings.featureZoomClearanceMeters = 0;
        expect(view.minimumTargetDistanceForOrigin("feature")).toBeUndefined();
    });

    it("waits for pointer idle before starting the deep hover query", async () => {
        vi.useFakeTimers();
        try {
            const view = createView() as any;
            const position = { x: 12, y: 24 };
            view.picking.deckCanvasPointerInside = true;
            view.picking.pendingHoverDetailPosition = position;
            view.picking.hoverDetailPickDueAtMs = performance.now() + 120;
            view.picking.processHoverDetailPick = vi.fn(async () => undefined);

            view.picking.scheduleHoverDetailPick();
            await vi.advanceTimersByTimeAsync(119);
            expect(view.picking.processHoverDetailPick).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);
            expect(view.picking.processHoverDetailPick).toHaveBeenCalledWith(position);
        } finally {
            vi.useRealTimers();
        }
    });

    it("snaps a thick picked path ribbon to its base XYZ centerline", () => {
        const view = createView();
        const origin: [number, number, number] = [11, 48, 100];
        const positions = new Float32Array([
            0, 0, 0,
            100, 0, 0
        ]);
        const pathLayer = {
            id: "base-path",
            props: {
                navigationAnchorEligible: true,
                tileKey: "map/tile",
                featureAddressesByPath: [12],
                subsetPickResolver: subsetPickResolver("map/tile"),
                pathCenterline: {
                    positions,
                    startIndices: new Uint32Array([0, 2]),
                    coordinateOrigin: origin
                }
            }
        };
        const viewport = new WebMercatorViewport({
            width: 1000,
            height: 700,
            longitude: 11,
            latitude: 48,
            zoom: 17,
            pitch: 55,
            bearing: 30
        });
        (pathLayer as any).projectPosition = (position: number[]) =>
            viewport.projectPosition(addMetersToLngLat(origin, position));
        const ribbonCoordinate = addMetersToLngLat(origin, [50, 8, 0]);
        const expected = addMetersToLngLat(origin, [50, 0, 0]);
        const cursor = viewport.project(expected);
        const pickMultipleObjects = vi.fn(() => [{
            layer: pathLayer,
            index: 0,
            coordinate: ribbonCoordinate,
            viewport,
            x: cursor[0],
            y: cursor[1]
        }]);
        (view as any).deck = { pickMultipleObjects };

        const target = view.pickNavigationTarget({ x: cursor[0], y: cursor[1] });

        expect(target?.featureIds).toEqual([
            { mapTileKey: "map/tile", featureId: "feature-12" }
        ]);
        expect(target?.position[0]).toBeCloseTo(expected[0], 7);
        expect(target?.position[1]).toBeCloseTo(expected[1], 7);
        expect(target?.position[2]).toBeCloseTo(expected[2], 7);
        expect(target?.origin).toBe("path");
        expect(pickMultipleObjects).toHaveBeenCalledWith({
            x: cursor[0],
            y: cursor[1],
            radius: 4,
            depth: 32,
            unproject3D: true
        });
    });

    it("rejects a thick ribbon hit outside the configured centreline tolerance", () => {
        const view = createView();
        const origin: [number, number, number] = [11, 48, 100];
        const pathLayer = {
            id: "base-path",
            props: {
                navigationAnchorEligible: true,
                tileKey: "map/tile",
                featureAddressesByPath: [12],
                subsetPickResolver: subsetPickResolver("map/tile"),
                pathCenterline: {
                    positions: new Float32Array([
                        0, 0, 0,
                        100, 0, 0
                    ]),
                    startIndices: new Uint32Array([0, 2]),
                    coordinateOrigin: origin
                }
            }
        };
        const viewport = new WebMercatorViewport({
            width: 1000,
            height: 700,
            longitude: 11,
            latitude: 48,
            zoom: 17,
            pitch: 55,
            bearing: 30
        });
        (pathLayer as any).projectPosition = (position: number[]) =>
            viewport.projectPosition(addMetersToLngLat(origin, position));
        const ribbonCoordinate = addMetersToLngLat(origin, [50, 20, 0]);
        const cursor = viewport.project(ribbonCoordinate);
        (view as unknown as { deck: unknown }).deck = {
            pickMultipleObjects: vi.fn(() => [{
                layer: pathLayer,
                index: 0,
                coordinate: ribbonCoordinate,
                viewport,
                x: cursor[0],
                y: cursor[1]
            }])
        };

        const target = view.pickNavigationTarget({ x: cursor[0], y: cursor[1] });

        expect(target).toBeUndefined();
    });

    it("uses the configured pick radius when snapping a path navigation target", () => {
        const view = createView();
        const origin: [number, number, number] = [11, 48, 100];
        const pathLayer = {
            id: "base-path",
            props: {
                navigationAnchorEligible: true,
                featureAddressesByPath: [12],
                subsetPickResolver: subsetPickResolver("map/tile"),
                pathCenterline: {
                    positions: new Float32Array([0, 0, 0, 100, 0, 0]),
                    startIndices: new Uint32Array([0, 2]),
                    coordinateOrigin: origin
                }
            }
        };
        const viewport = new WebMercatorViewport({
            width: 1000,
            height: 700,
            longitude: 11,
            latitude: 48,
            zoom: 17,
            pitch: 55,
            bearing: 30
        });
        (pathLayer as any).projectPosition = (position: number[]) =>
            viewport.projectPosition(addMetersToLngLat(origin, position));
        const expected = addMetersToLngLat(origin, [50, 0, 0]);
        const projected = viewport.project(expected);
        const firstProjected = viewport.project(origin);
        const secondProjected = viewport.project(
            addMetersToLngLat(origin, [100, 0, 0])
        );
        const direction = [
            secondProjected[0] - firstProjected[0],
            secondProjected[1] - firstProjected[1]
        ];
        const directionLength = Math.hypot(direction[0], direction[1]);
        const cursor = [
            projected[0] - direction[1] * 8 / directionLength,
            projected[1] + direction[0] * 8 / directionLength
        ];
        const pickMultipleObjects = vi.fn(() => [{
            layer: pathLayer,
            index: 0,
            viewport,
            x: cursor[0],
            y: cursor[1]
        }]);
        (view as any).inspectionState = { state: { drillPickRadius: 10 } };
        (view as any).deck = { pickMultipleObjects };

        const target = view.pickNavigationTarget({ x: cursor[0], y: cursor[1] });

        expect(target?.position[0]).toBeCloseTo(expected[0], 7);
        expect(target?.position[1]).toBeCloseTo(expected[1], 7);
        expect(pickMultipleObjects).toHaveBeenCalledWith({
            x: cursor[0],
            y: cursor[1],
            radius: 10,
            depth: 32,
            unproject3D: true
        });
    });

    it("snaps a path correctly when its other endpoint is behind the camera", () => {
        const view = createView();
        const origin: [number, number, number] = [11.62353515625, 48.27392578125, 0];
        const pathLayer = {
            id: "base-path",
            props: {
                navigationAnchorEligible: true,
                featureAddressesByPath: [12],
                subsetPickResolver: subsetPickResolver("map/tile"),
                pathCenterline: {
                    positions: new Float32Array([
                        361.51239013671875, -6038.67333984375, 536.7999877929688,
                        375.9411926269531, -5995.0078125, 536.75
                    ]),
                    startIndices: new Uint32Array([0, 2]),
                    coordinateOrigin: origin
                }
            }
        };
        const viewport = new WebMercatorViewport({
            width: 1555,
            height: 1391,
            longitude: 11.625705744539573,
            latitude: 48.231868116614734,
            zoom: 16.173423152264448,
            pitch: 68.44308175262151,
            bearing: 350.39624489258654,
            fovy: DECK_MAP_FOV_DEGREES,
            nearZMultiplier: DECK_MAP_NEAR_Z_MULTIPLIER,
            farZMultiplier: DECK_MAP_FAR_Z_MULTIPLIER
        });
        (pathLayer as any).projectPosition = (position: number[]) =>
            viewport.projectPosition(addMetersToLngLat(origin, position));
        const coordinate: [number, number, number] = [
            11.628603850518628,
            48.21999052746244,
            536.7616557379134
        ];
        const expected = addMetersToLngLat(origin, [
            375.9411926269531,
            -5995.0078125,
            536.75
        ]);
        const cursor = viewport.project(expected);
        (view as unknown as { deck: unknown }).deck = {
            pickMultipleObjects: vi.fn(() => [{
                layer: pathLayer,
                index: 0,
                coordinate,
                viewport,
                x: cursor[0],
                y: cursor[1]
            }])
        };

        const target = view.pickNavigationTarget({ x: cursor[0], y: cursor[1] });
        const projected = viewport.project(target!.position);

        expect(Math.hypot(projected[0] - cursor[0], projected[1] - cursor[1])).toBeLessThanOrEqual(4);
        expect(projected[2]).toBeGreaterThan(0);
        expect(projected[2]).toBeLessThan(1);
    });

    it("returns the normalized surface orientation with an ordinary surface target", () => {
        const view = createView();
        const surfaceLayer = {
            id: "base-surface",
            props: {
                navigationAnchorEligible: true,
                tileKey: "map/tile",
                featureAddresses: [12],
                surfaceNormals: new Float32Array([0, -2, 2]),
                subsetPickResolver: subsetPickResolver("map/tile")
            }
        };
        const coordinate: [number, number, number] = [11, 48, 120];
        (view as unknown as { deck: unknown }).deck = {
            pickMultipleObjects: vi.fn(() => [{
                layer: surfaceLayer,
                index: 0,
                coordinate
            }])
        };

        const target = view.pickNavigationTarget({ x: 500, y: 350 });

        expect(target?.position).toEqual(coordinate);
        expect(target?.surfaceNormal?.[0]).toBe(0);
        expect(target?.surfaceNormal?.[1]).toBeCloseTo(-Math.SQRT1_2, 6);
        expect(target?.surfaceNormal?.[2]).toBeCloseTo(Math.SQRT1_2, 6);
        expect(target?.origin).toBe("feature");
    });

    it("uses the sampled device pixel when the pick radius reaches a nearby edge", () => {
        const view = create3DView();
        const viewport = new WebMercatorViewport({
            x: 40, y: 60, width: 1000, height: 700, longitude: 11, latitude: 48,
            zoom: 17, pitch: 65, bearing: 30
        });
        const cursor = [620, 390];
        const expected = viewport.unproject([623.25, 391.75], {targetZ: 120});
        // Deck returns the requested CSS ray with depth sampled on the nearby
        // physical pixel. The framebuffer uses a bottom-left origin and 2x DPR.
        const coordinate = viewport.unproject([...cursor, viewport.project(expected)[2]]);
        const layer = {
            id: "gpu-vector", props: {navigationAnchorEligible: true},
            context: {device: {canvasContext: {getDrawingBufferSize: () => [2400, 1800]}}}
        };
        (view as unknown as {deck: unknown}).deck = {
            pickMultipleObjects: vi.fn(() => [{
                layer, index: 47, viewport, coordinate, pixelRatio: 2,
                devicePixel: [1326, 896]
            }])
        };

        const target = view.pickNavigationTarget({x: viewport.x + cursor[0], y: viewport.y + cursor[1]});
        const hit = viewport.project(target!.position);
        expect(hit[0]).toBeCloseTo(623.25, 2);
        expect(hit[1]).toBeCloseTo(391.75, 2);
        expect(target!.position[2]).toBeCloseTo(120, 1);
    });

    it("accepts an eligible physical surface without a logical feature identity", () => {
        const view = createView();
        const coordinate: [number, number, number] = [11, 48, 120];
        (view as unknown as { deck: unknown }).deck = {
            pickMultipleObjects: vi.fn(() => [{
                layer: { props: { navigationAnchorEligible: true } },
                coordinate
            }])
        };

        const target = view.pickNavigationTarget({ x: 500, y: 350 });

        expect(target?.position).toEqual(coordinate);
        expect(target?.featureIds).toEqual([]);
    });

    it("uses a deeper surface orientation for the same topmost path feature", () => {
        const view = createView();
        const origin: [number, number, number] = [11, 48, 100];
        const pathLayer = {
            id: "base-path",
            props: {
                navigationAnchorEligible: true,
                featureAddressesByPath: [12],
                subsetPickResolver: subsetPickResolver("map/tile"),
                pathCenterline: {
                    positions: new Float32Array([0, 0, 0, 100, 0, 0]),
                    startIndices: new Uint32Array([0, 2]),
                    coordinateOrigin: origin
                }
            }
        };
        const surfaceLayer = {
            id: "base-surface",
            props: {
                navigationAnchorEligible: true,
                featureAddresses: [12],
                surfaceNormals: new Float32Array([0, -2, 2]),
                subsetPickResolver: subsetPickResolver("map/tile")
            }
        };
        const viewport = new WebMercatorViewport({
            width: 1000,
            height: 700,
            longitude: 11,
            latitude: 48,
            zoom: 17,
            pitch: 55,
            bearing: 30
        });
        (pathLayer as any).projectPosition = (position: number[]) =>
            viewport.projectPosition(addMetersToLngLat(origin, position));
        const pathCoordinate = addMetersToLngLat(origin, [50, 8, 0]);
        const expected = addMetersToLngLat(origin, [50, 0, 0]);
        const cursor = viewport.project(expected);
        (view as unknown as { deck: unknown }).deck = {
            pickMultipleObjects: vi.fn(() => [
                {
                    layer: pathLayer,
                    index: 0,
                    coordinate: pathCoordinate,
                    viewport,
                    x: cursor[0],
                    y: cursor[1]
                },
                { layer: surfaceLayer, index: 0, coordinate: [11, 48, 120], viewport }
            ])
        };

        const target = view.pickNavigationTarget({ x: cursor[0], y: cursor[1] });

        expect(target?.position[0]).toBeCloseTo(expected[0], 7);
        expect(target?.position[1]).toBeCloseTo(expected[1], 7);
        expect(target?.surfaceNormal?.[1]).toBeCloseTo(-Math.SQRT1_2, 6);
        expect(target?.surfaceNormal?.[2]).toBeCloseTo(Math.SQRT1_2, 6);
    });

    it("skips a nonphysical label and anchors navigation and markers to the feature point", () => {
        const view = createView();
        const targetFeature = { mapTileKey: "map/tile", featureId: "feature-12" };
        const labelLayer = {
            id: "base-label",
            props: {
                drillPickEligible: true,
                tileKey: targetFeature.mapTileKey,
                featureAddresses: [12],
                subsetPickResolver: subsetPickResolver(
                    targetFeature.mapTileKey
                )
            }
        };
        const origin: [number, number, number] = [11, 48, 100];
        const pointLayer = {
            id: "base-point",
            props: {
                drillPickEligible: true,
                navigationAnchorEligible: true,
                markerAnchorEligible: true,
                tileKey: targetFeature.mapTileKey,
                featureAddresses: [12],
                subsetPickResolver: subsetPickResolver(
                    targetFeature.mapTileKey
                ),
                coordinateOrigin: origin,
                anchorPositions: new Float32Array([10, 20, 30])
            }
        };
        const pickMultipleObjects = vi.fn(() => [
            { layer: labelLayer, index: 0, coordinate: [11, 48, 999] },
            { layer: pointLayer, index: 0, coordinate: [11, 48, 0] }
        ]);
        (view as any).deck = {
            props: { layers: [labelLayer, pointLayer] },
            pickMultipleObjects
        };

        const navigationTarget = view.pickNavigationTarget({ x: 500, y: 350 });
        const position = (view as any).picking.markerPositionForFeature(
            { layer: labelLayer, index: 0, coordinate: [11, 48, 999] },
            { x: 500, y: 350 },
            targetFeature,
            1,
            10
        );
        const expected = addMetersToLngLat(origin, [10, 20, 30]);

        expect(navigationTarget?.featureIds).toEqual([targetFeature]);
        expect(navigationTarget?.position[0]).toBeCloseTo(expected[0], 7);
        expect(navigationTarget?.position[1]).toBeCloseTo(expected[1], 7);
        expect(navigationTarget?.position[2]).toBeCloseTo(expected[2], 7);
        expect(position[0]).toBeCloseTo(expected[0], 7);
        expect(position[1]).toBeCloseTo(expected[1], 7);
        expect(position[2]).toBeCloseTo(expected[2], 7);
        expect(pickMultipleObjects).toHaveBeenCalledWith({
            x: 500,
            y: 350,
            radius: 1,
            depth: 10,
            layerIds: ["base-point"],
            unproject3D: true
        });
    });
});
