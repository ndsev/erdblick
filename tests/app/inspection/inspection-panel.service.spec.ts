import {MapViewState} from "../../../app/mapview/mapview.state";
import { InspectionState } from "../../../app/inspection/inspection.state";
import { LayoutState } from "../../../app/layout/layout.state";
import "@angular/compiler";
import { describe, expect, it } from "vitest";
import { testPersistence } from "../../support/state-owners";
import { LayoutService } from "../../../app/layout/layout.service";
import { InspectionPanelService } from "../../../app/inspection/inspection-panel.service";

const mapTileKey = "Features:map:layer:42";

function createFixture() {
    const persistence = testPersistence();
    const layout = new LayoutService(persistence, new LayoutState(persistence));
    const owner = new InspectionPanelService(persistence, layout, {} as never, new InspectionState(persistence, new MapViewState(persistence)));
    const first = owner.setSelection([{ mapTileKey, featureId: "Road.1" }], undefined, true, true)!;
    const second = owner.setSelection([{ mapTileKey, featureId: "Road.2" }], undefined, true, true)!;
    return { persistence, layout, owner, first, second };
}

describe("InspectionPanelService completed edits", () => {
    it("recolors a docked map pick without locking, resizing or refocusing its panel", () => {
        const {owner, layout, second} = createFixture();
        const picked = owner.setSelection([{mapTileKey, featureId: "Road.1:shapepoint#0.2@feed"}], undefined, true)!;
        owner.setInspectionPanelSize(picked, [36, 21]);
        owner.setFocusedInspectionPanel(second);
        layout.state.dockActiveTab = "search";
        const before = owner.panelPresentation(picked);
        expect(before).toMatchObject({undocked: false, locked: false, focused: false});

        owner.setPanelPresentation(picked, {...before, color: "#00cfdf"});

        expect(owner.panelPresentation(picked)).toEqual({...before, color: "#00cfdf"});
        expect(owner.state.selection.find(panel => panel.id === picked)?.size).toEqual([36, 21]);
        expect(owner.focusedInspectionPanelId).toBe(second);
        expect(layout.state.dockActiveTab).toBe("search");
    });

    it("opens the current host for one expired vertex while retaining another vertex on that host", () => {
        const {owner} = createFixture();
        const a = {mapTileKey, featureId: "Road.1:shapepoint#1.2@feed"};
        const b = {mapTileKey, featureId: "Road.1:shapepoint#0.2@feed"};
        const panelId = owner.setSelection([a, b], undefined, true, true)!;
        owner.openInspectionTarget(panelId, mapTileKey, a.featureId, "Road.1");
        expect(owner.state.selection.find(panel => panel.id === panelId)?.features)
            .toEqual([{mapTileKey, featureId: "Road.1"}, b]);
        owner.openInspectionTarget(panelId, mapTileKey, "Road.1", b.featureId);
        expect(owner.state.selection.find(panel => panel.id === panelId)?.features).toEqual([b]);
    });

    it.each(["one panel", "unlocked panels"])("removes %s together with comparison and layout references", removal => {
        const { persistence, layout, owner, first, second } = createFixture();
        owner.setInspectionPanelLockedState(second, true);
        owner.setInspectionDialogPosition(first, { left: 10, top: 20 });
        owner.setInspectionDialogPosition(second, { left: 30, top: 40 });
        owner.setInspectionTreeHiddenColumns(first, ["schemaType"]);
        const entry = (panelId: number) => ({
            panelId,
            label: "Panel " + panelId,
            mapId: "map",
            featureIds: owner.state.selection.find(panel => panel.id === panelId)!.features
        });
        owner.openInspectionComparison({ base: entry(first), others: [entry(second)] });
        const previousSelection = owner.state.selection;
        const observed: unknown[] = [];
        const subscription = persistence.observe(() => ({
            ids: owner.state.selection.map(panel => panel.id),
            comparedIds: owner.state.inspectionComparison
                ? [owner.state.inspectionComparison.base, ...owner.state.inspectionComparison.others].map(item => item.panelId)
                : [],
            layoutIds: Object.keys(layout.state.dialogLayoutsState.value),
            columnIds: Object.keys(owner.state.inspectionTreeHiddenColumnsState.value)
        })).subscribe(value => observed.push(value));

        if (removal === "one panel") owner.unsetPanel(first);
        else owner.unsetUnlockedSelections();

        expect(observed).toEqual([
            {
                ids: [first, second], comparedIds: [first, second],
                layoutIds: ["inspection:" + first, "inspection:" + second], columnIds: [String(first)]
            },
            { ids: [second], comparedIds: [second], layoutIds: ["inspection:" + second], columnIds: [] }
        ]);
        expect(previousSelection.map(panel => panel.id)).toEqual([first, second]);
        subscription.unsubscribe();
    });

    it("docks and focuses a panel with the final lock and dock tab in one commit", () => {
        const { persistence, layout, owner, first, second } = createFixture();
        layout.state.dockActiveTab = "search";
        const observed: unknown[] = [];
        const subscription = persistence.observe(() => ({
            panels: owner.state.selection.map(panel => ({
                id: panel.id, undocked: panel.undocked, locked: panel.locked, focused: !!panel.focused
            })),
            dockOpen: layout.state.isDockOpen,
            tab: layout.state.dockActiveTab
        })).subscribe(value => observed.push(value));

        owner.setInspectionPanelUndockedState(first, false);

        expect(observed).toEqual([
            {
                panels: [
                    { id: first, undocked: true, locked: false, focused: false },
                    { id: second, undocked: true, locked: false, focused: true }
                ],
                dockOpen: false, tab: "search"
            },
            {
                panels: [
                    { id: first, undocked: false, locked: true, focused: true },
                    { id: second, undocked: true, locked: false, focused: false }
                ],
                dockOpen: true, tab: "inspection"
            }
        ]);
        subscription.unsubscribe();
    });

    it("publishes a validity highlight with its final focus and visible dock", () => {
        const { persistence, layout, owner, first, second } = createFixture();
        owner.setInspectionPanelUndockedState(first, false);
        owner.setFocusedInspectionPanel(second);
        layout.state.isDockOpen = false;
        layout.state.dockActiveTab = "search";
        const previousSelection = owner.state.selection;
        const observed: unknown[] = [];
        const subscription = persistence.observe(() => ({
            features: owner.state.selection.map(panel => panel.features[0].featureId),
            focused: owner.focusedInspectionPanelId,
            dockOpen: layout.state.isDockOpen,
            tab: layout.state.dockActiveTab
        })).subscribe(value => observed.push(value));

        owner.toggleInspectionFeatureHighlight(first, mapTileKey, "Road.1:attribute#0");

        expect(observed).toEqual([
            { features: ["Road.1", "Road.2"], focused: second, dockOpen: false, tab: "search" },
            { features: ["Road.1:attribute#0", "Road.2"], focused: first, dockOpen: true, tab: "inspection" }
        ]);
        expect(previousSelection[0].features[0].featureId).toBe("Road.1");
        subscription.unsubscribe();
    });
});
