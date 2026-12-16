import "@angular/compiler";
import {describe, expect, it} from "vitest";

import {SearchStyleColorComponent} from "../../../app/search/search-style-color.component";
import {defaultSearchStyleColorDraft} from "../../../app/search/search-style-color.util";
import {paletteCategoryColor} from "../../../app/search/search-palette.model";

describe("SearchStyleColorComponent", () => {
    it("refreshes observed colors without binding a source or restoring deleted overrides", () => {
        const component = new SearchStyleColorComponent() as any;
        component.draft = {...defaultSearchStyleColorDraft("speed"), specialStops: []};
        component.ngOnChanges({draft: {}});
        const type = {schemaId: "new-schema-version", typeId: 19, typeName: "Speed",
            namedValues: [{name: "UNLIMITED", value: 255, valueType: "integer", role: "special",
                meaning: "unbounded", deprecated: false, removed: false}]};
        const retained = component.observedColorBinding({schemaType: type});
        expect(retained).not.toHaveProperty("schemaTypes");
        expect(retained.specialStops).toEqual([]);

        component.viewDraft.specialStops = undefined;
        const initialized = component.observedColorBinding({schemaType: type});
        expect(initialized).not.toHaveProperty("schemaTypes");
        expect(initialized.specialStops.map((stop: {value: number}) => stop.value)).toEqual([255]);
    });

    it("keeps category select options stable until the selected field changes", () => {
        const component = new SearchStyleColorComponent() as any;
        component.draft = {
            ...defaultSearchStyleColorDraft("status"),
            mode: "categories"
        };
        component.fieldOptions = [
            {
                label: "Status",
                value: "status",
                valueKind: "enum",
                enumValues: ["OPEN", "CLOSED"]
            },
            {
                label: "Direction",
                value: "direction",
                valueKind: "enum",
                enumValues: ["FORWARD", "BACKWARD"]
            }
        ];
        component.ngOnChanges({draft: {}, fieldOptions: {}});

        const statusOptions = component.categoryValueOptions;
        expect(statusOptions).toEqual([
            {label: "OPEN", value: "OPEN"},
            {label: "CLOSED", value: "CLOSED"}
        ]);
        expect(component.categoryValueOptions).toBe(statusOptions);

        component.draft = structuredClone(component.draft);
        component.ngOnChanges({draft: {}});
        expect(component.categoryValueOptions).toBe(statusOptions);

        component.setField("direction");

        expect(component.categoryValueOptions).not.toBe(statusOptions);
        expect(component.categoryValueOptions).toEqual([
            {label: "FORWARD", value: "FORWARD"},
            {label: "BACKWARD", value: "BACKWARD"}
        ]);
    });

    it("uses OnPush change detection to prune idle color editors", () => {
        expect((SearchStyleColorComponent as any).ɵcmp.onPush).toBe(true);
    });
});

describe("Gradient range controls", () => {
    it("keeps a category preset on field changes and selects a compatible default when changing color modes", () => {
        const component = new SearchStyleColorComponent() as any;
        component.draft = {...defaultSearchStyleColorDraft("status"), mode: "categories", paletteId: "tab10"};
        component.fieldOptions = [
            {label: "Status", value: "status", valueKind: "enum", enumValues: ["OPEN", "CLOSED"]},
            {label: "Direction", value: "direction", valueKind: "enum", enumValues: ["FORWARD", "BACKWARD"]},
            {label: "Speed", value: "speed", valueKind: "integer", numericRange: {min: 0, max: 255}}
        ];
        component.ngOnChanges({draft: {}, fieldOptions: {}});
        component.setField("direction");
        expect(component.viewDraft.categoryStops[0].color).toBe(paletteCategoryColor("FORWARD", "tab10"));
        component.setMode("gradient");
        expect(component.viewDraft.field).toBe("speed");
        expect(component.viewDraft.paletteId).toBeUndefined();
        expect(component.viewDraft.gradientStops.length).toBeGreaterThan(0);
    });

    it("retains Custom stops while switching modes and copies the displayed scale on Edit stops", () => {
        const component = new SearchStyleColorComponent() as any;
        component.draft = {...defaultSearchStyleColorDraft("speed"), rangeMode: "custom",
            gradientStops: [{id: 1, value: 12, color: "#123456"}], specialStops: [], fallbackEnabled: false};
        component.ngOnChanges({draft: {}});
        component.setRangeMode("present");
        component.gradientProjection = {mode: "present", status: "ready", reason: "",
            stops: [{value: 20, color: "#0000ff"}, {value: 30, color: "#ff0000"}]};
        expect(component.effectiveDraft.gradientStops.map((stop: any) => stop.value)).toEqual([20, 30]);
        expect(component.viewDraft.gradientStops[0].value).toBe(12);
        component.setRangeMode("custom");
        expect(component.viewDraft.gradientStops[0].color).toBe("#123456");
        component.setRangeMode("present");
        component.editAutomaticStops();
        expect(component.viewDraft.rangeMode).toBe("custom");
        expect(component.viewDraft.gradientStops.map((stop: any) => stop.value)).toEqual([20, 30]);
        expect(component.viewDraft.specialStops).toEqual([]);
        expect(component.viewDraft.fallbackEnabled).toBe(false);
    });

    it("retains edited category colors when restoring schema categories", () => {
        const component = new SearchStyleColorComponent() as any;
        component.draft = {...defaultSearchStyleColorDraft("status"), mode: "categories", paletteId: "tab10",
            categoryStops: [{id: 1, valueText: "OPEN", color: "#123456"}]};
        component.fieldOptions = [{label: "Status", value: "status", valueKind: "enum", enumValues: ["OPEN", "CLOSED"]}];
        component.ngOnChanges({draft: {}, fieldOptions: {}});
        component.useSchemaCategories();
        expect(component.viewDraft.categoryStops.find((stop: any) => stop.valueText === "OPEN").color).toBe("#123456");
        expect(component.viewDraft.categoryStops.length).toBe(2);
    });
});
