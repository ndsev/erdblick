import "@angular/compiler";
import { TestBed } from "@angular/core/testing";
import { BehaviorSubject, of } from "rxjs";
import {HttpResponse} from "@angular/common/http";
import {
    afterEach,
    describe,
    expect,
    it,
    vi
} from "vitest";
import { stateOwners, testPersistence } from "../../support/state-owners";
import { MapViewService } from "../../../app/mapview/mapview.service";
import type { MapPresetService } from "../../../app/mapstyle/map-preset.service";
import type { MapStyleService } from "../../../app/mapstyle/mapstyle.service";
import type { ErdblickStyle } from "../../../app/mapstyle/mapstyle.model";
import { MapDataService } from "../../../app/mapdata/mapdata.service";
import { MapPanelComponent } from "../../../app/mapdata/map-panel.component";
import { layerStyleOptions, MapLayerTree, MapTreeViewNode } from "../../../app/mapdata/map-tree.controller";
import { MapInfoItem } from "../../../app/mapdata/source-catalog.model";

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).reverse().forEach(destroy => destroy()));

function fixture() {
    const persistence = testPersistence();
    const owners = stateOwners(persistence);
    owners.layerState.groupLocalRemoteSources.next(false);
    owners.viewSettings.importViews(["0"]);
    owners.layerState.setMapLayerConfig("Map", "Roads", [{ visible: false, level: 8, autoLevel: false }]);
    owners.layerState.setStyleOptionValues("Map", "Roads", "roads", "details", [true]);
    const style = {
        id: "roads", shortId: "roads", visible: true, presets: [],
        options: [{
            id: "details", label: "Details", description: "Details",
            type: "Bool", defaultValue: false, internal: false
        }],
        featureLayerStyle: { hasLayerAffinity: () => true }
    } as unknown as ErdblickStyle;
    const styles = {
        styles: new Map([[style.id, style]]),
        styleGroups: new BehaviorSubject([])
    } as unknown as MapStyleService;
    const presets = {
        presets: [], presets$: new BehaviorSubject([]),
        isAvailable: () => true, presetsForLayer: () => [], matchesPresetValues: () => false
    } as unknown as MapPresetService;
    const httpGet = vi.fn();
    const maps = new MapDataService(
        {get: httpGet} as never, persistence, styles, presets, {} as never,
        owners.layerState, owners.viewSettings, owners.inspectionState
    );
    // The runtime coordinator exists before the network catalog installs its
    // replacement tree. Its completed observer must still see refreshed caches.
    const views = new MapViewService(persistence, maps, owners.viewSettings, owners.configService);
    const metadata: MapInfoItem = {
        mapId: "Map", sourceId: "Map", stringPoolId: "Map", maxParallelJobs: 0,
        extraJsonAttachment: {}, addOn: false,
        protocolVersion: { major: 1, minor: 0, patch: 0 },
        layers: {
            Roads: {
                layerId: "Roads", type: "Features", canRead: true, canWrite: false,
                coverage: [], featureTypes: [], zoomLevels: [13],
                version: { major: 1, minor: 0, patch: 0 }
            }
        }
    };
    const tree = new MapLayerTree(
        [metadata], persistence, styles, presets, owners.viewSettings, owners.layerState
    );
    maps.maps.destroy();
    maps.maps$.next(tree);
    cleanup.push(() => tree.destroy());
    const panel = TestBed.runInInjectionContext(() => new MapPanelComponent(
        {documents: new Map(), changed: of()} as never, {} as never, maps, views, {} as never, persistence, { registerShortcut: vi.fn() } as never,
        owners.configService, {} as never, owners.searchService, {} as never, {} as never,
        presets, styles, owners.layerState, owners.layout.state, owners.inspectionState, owners.viewSettings, {markForCheck: vi.fn()} as never
    ));
    cleanup.push(() => panel.ngOnDestroy());
    cleanup.push(() => maps.tileLayerParser.delete());
    const projections: MapTreeViewNode[][][] = [];
    const subscription = panel.mapTreeView$.subscribe(value => projections.push(value.nodesByView));
    cleanup.push(() => subscription.unsubscribe());
    const layer = (nodes: MapTreeViewNode[]) => nodes[0].children!.find(node => node.id === "Roads")!;
    const values = () => projections.at(-1)!.map((nodes, index) => {
        const projectedLayer = layer(nodes);
        const option = projectedLayer.children!.find(node => node.id === "details")!;
        return { ...projectedLayer.viewConfig![index], details: option.value![index] };
    });
    return { persistence, owners, maps, panel, tree, projections, layer, values, metadata, styles, presets, httpGet };
}

describe("map panel owner projections", () => {
    it("projects coverage status for hidden layers and fetches geometry only on Focus activation", async () => {
        const test = fixture();
        test.metadata.layers['Roads'].zoomLevels = [8, 9, 13];
        test.metadata.layers['Roads'].spatialExtent = [{bounds: [10, 40, 11, 41]}];
        test.metadata.layers['Roads'].coverageComplete = false;
        const reload = async () => {
            test.httpGet.mockReturnValueOnce(of(new HttpResponse({body: structuredClone([test.metadata])})));
            expect(await test.maps.reloadDataSources()).toBe(true);
        };
        await reload();
        const summary = vi.spyOn(test.maps.tileLayerParser, "coverageSummary");
        const bounds = vi.spyOn(test.maps.tileLayerParser, "coverageDisplayBounds");
        const moves = vi.fn();
        const subscription = test.panel["viewState"].moveToRectangleTopic.subscribe(moves);
        cleanup.push(() => {subscription.unsubscribe(); summary.mockRestore(); bounds.mockRestore(); test.maps.maps.destroy();});
        const nodes = () => test.projections.at(-1)![0];
        expect(nodes()[0]).toMatchObject({canFocus: true, hasIncompleteSpatialExtent: true});
        expect(test.layer(nodes()).canFocus).toBe(true);
        expect(test.layer(nodes()).viewConfig![0].visible).toBe(false);
        test.panel.addView();
        expect(summary).not.toHaveBeenCalled();
        expect(bounds).not.toHaveBeenCalled();

        test.panel.focusMap(new Event("click"), 0, "Map");
        test.panel.focusMap(new Event("click"), 0, "Map");
        expect(bounds).toHaveBeenCalledExactlyOnceWith("Map", "Roads", -1, 8);
        expect(moves).toHaveBeenCalledTimes(2);
        test.panel["viewState"].setMapLayerLevel(0, "Map", "Roads", 9);
        expect(bounds).toHaveBeenCalledTimes(1);
        test.panel.focusMap(new Event("click"), 0, "Map");
        expect(bounds).toHaveBeenLastCalledWith("Map", "Roads", -1, 9);
        expect(bounds).toHaveBeenCalledTimes(2);

        test.metadata.layers['Roads'].spatialExtent = [];
        test.metadata.layers['Roads'].coverageComplete = true;
        await reload();
        expect(summary).toHaveBeenCalledOnce();
        expect(nodes()[0]).toMatchObject({canFocus: false, hasIncompleteSpatialExtent: false});
        test.panel.focusMap(new Event("click"), 0, "Map");
        expect(bounds).toHaveBeenCalledTimes(2);
        expect(moves).toHaveBeenCalledTimes(3);
    });

    it("publishes imported style options after a catalog replaces the tree beneath an open panel", () => {
        const test = fixture();
        // Catalog loading can replace the tree after the panel has subscribed.
        // A style imported afterwards must appear without closing the panel or
        // changing unrelated view state to provoke another projection.
        const replacement = new MapLayerTree(
            [test.metadata], test.persistence, test.styles, test.presets,
            test.owners.viewSettings, test.owners.layerState
        );
        test.maps.maps.destroy();
        test.maps.maps$.next(replacement);
        cleanup.push(() => replacement.destroy());
        const imported = {
            ...test.styles.styles.get("roads")!,
            id: "saved-search", shortId: "saved-search",
            options: [{
                id: "showSearchStyle", label: "Show saved search", description: "Show saved search",
                type: "Bool", defaultValue: true, internal: false
            }]
        } as ErdblickStyle;
        test.styles.styles.set(imported.id, imported);

        test.styles.styleGroups.next([...test.styles.styles.values()]);

        const options = test.layer(test.projections.at(-1)![0]).children!;
        expect(options.find(node => node.id === "showSearchStyle")?.value).toEqual([true]);
    });

    it("publishes configured layer and style values for every newly added view", () => {
        const test = fixture();
        expect(test.values()).toEqual([{ visible: false, level: 8, autoLevel: false, details: true }]);

        test.panel.addView();

        expect(test.values()).toEqual([
            { visible: false, level: 8, autoLevel: false, details: true },
            { visible: false, level: 8, autoLevel: false, details: true }
        ]);
        for (const projection of test.projections) {
            projection.forEach((nodes, index) => {
                // The actual template dereferences each entry; no emitted
                // presentation may rely on a later cache refresh to supply it.
                expect(test.layer(nodes).viewConfig![index]).toBeDefined();
            });
        }
        expect(test.owners.layerState.mapLayerConfig("Map", "Roads")).toEqual([
            { visible: false, level: 8, autoLevel: false },
            { visible: false, level: 8, autoLevel: false }
        ]);
    });

    it("reprojects unchanged-count reorder using the retained logical layer and style values", () => {
        const test = fixture();
        test.panel.addView();
        const right = test.owners.viewSettings.viewIdAt(1);
        test.owners.layerState.setMapLayerConfig("Map", "Roads", [
            { visible: false, level: 8, autoLevel: false },
            { visible: true, level: 12, autoLevel: true }
        ]);
        test.owners.layerState.setStyleOptionValues("Map", "Roads", "roads", "details", [true, false]);
        test.owners.layerState.setLayerSyncOption(1, true);
        test.maps.configureTreeParameters();
        const observedDuringSync: unknown[] = [];
        const applySync = test.maps.applySyncOptionsForView.bind(test.maps);
        vi.spyOn(test.maps, "applySyncOptionsForView").mockImplementation(index => {
            // Inspect the cache before executing real synchronization: checking
            // only the final projection would miss a stale intermediate read.
            const layer = test.tree.maps.get("Map")!.layers.get("Roads")!;
            observedDuringSync.push({
                viewId: test.owners.viewSettings.viewIdAt(index),
                config: { ...layer.viewConfig[index] },
                details: layerStyleOptions(layer).find(option => option.id === "details")!.value[index]
            });
            applySync(index);
        });

        test.owners.viewSettings.importViews([right, "0"]);

        expect(test.values()).toEqual([
            { visible: true, level: 12, autoLevel: true, details: false },
            { visible: false, level: 8, autoLevel: false, details: true }
        ]);
        expect(observedDuringSync).toEqual([{
            viewId: right,
            config: { visible: true, level: 12, autoLevel: true },
            details: false
        }]);
        expect(test.owners.layerState.mapLayerConfig("Map", "Roads")).toEqual([
            { visible: true, level: 12, autoLevel: true },
            { visible: false, level: 8, autoLevel: false }
        ]);
        expect(test.owners.layerState.styleOptionValues("Map", "Roads", "roads", "details", "Bool", false))
            .toEqual([false, true]);
    });

    it("refreshes cloned controls after an external-state replacement with unchanged membership", () => {
        const test = fixture();
        test.owners.layerState.setMapLayerConfig("Map", "Roads", [{ visible: true, level: 10, autoLevel: true }]);
        test.owners.layerState.setStyleOptionValues("Map", "Roads", "roads", "details", [false]);

        test.persistence.stateApplied.next();

        expect(test.values()).toEqual([{ visible: true, level: 10, autoLevel: true, details: false }]);
    });
});
