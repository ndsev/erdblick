import {resolveDisplayLabels} from "../mapdata/display-labels.adapter";
import {CommonModule} from "@angular/common";
import {Component, OnDestroy, OnInit} from "@angular/core";
import {FormsModule} from "@angular/forms";
import {ButtonModule} from "primeng/button";
import {InputTextModule} from "primeng/inputtext";
import {SelectModule} from "primeng/select";
import {Subscription} from "rxjs";
import {MapDataService} from "../mapdata/mapdata.service";
import {dataSourceCatalogStatus} from "../mapdata/source-catalog.model";
import {DisplayLabelRule, DisplayLabelTarget, literalLabelSelector} from "../mapdata/display-labels.model";

/** A local editor row supports both map captions and map-qualified layer captions. */
interface LabelRow { kind: "map" | "layer"; mapId: string; layerId: string; label: string; }

/** Edits browser-local captions as one validated draft without changing source identifiers. */
@Component({
    selector: "map-layer-labels-preferences",
    standalone: true,
    imports: [CommonModule, FormsModule, ButtonModule, InputTextModule, SelectModule],
    template: `
        <p>Personal labels override datasource labels. Select an ID or type a pattern using *.
            Matching is case-sensitive; exact targets win, then the last matching rule.</p>
        <div class="label-rows">
            @for (row of rows; track row; let index = $index) {
                <div class="label-row">
                    <p-select [options]="kinds" [(ngModel)]="row.kind" (ngModelChange)="validate()"
                              ariaLabel="Label target type" />
                    <p-select [options]="maps" [(ngModel)]="row.mapId" [editable]="true" [filter]="true"
                              placeholder="Map ID or pattern" ariaLabel="Map ID or pattern" (ngModelChange)="validate()" />
                    @if (row.kind === 'layer') {
                        <p-select [options]="layers" [(ngModel)]="row.layerId" [editable]="true" [filter]="true"
                                  placeholder="Layer ID or pattern" ariaLabel="Layer ID or pattern" (ngModelChange)="validate()" />
                    }
                    <input pInputText [(ngModel)]="row.label" (ngModelChange)="validate()" placeholder="Display label"
                           aria-label="Display label" />
                    <span class="match-count">{{ matches[index] || 0 }} matches</span>
                    <p-button icon="pi pi-trash" severity="secondary" [text]="true" ariaLabel="Delete label mapping"
                              (onClick)="remove(index)" />
                </div>
            }
        </div>
        @if (error) { <p role="alert" class="error">{{ error }}</p> }
        <p>Labels affect leaf names only. Use \\* for a literal asterisk. Rules with no current matches are retained.</p>
        <div class="actions">
            <p-button icon="pi pi-plus" label="Add mapping" [disabled]="rows.length >= 512" (onClick)="add()" />
            <p-button label="Apply" icon="pi pi-check" [disabled]="!!error || !dirty" (onClick)="apply()" />
            <p-button label="Discard changes" severity="secondary" [disabled]="!dirty" (onClick)="reset()" />
        </div>
    `,
    styles: [`
        .label-rows {display:flex;flex-direction:column;gap:.75rem}
        .label-row {display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
        .label-row p-select {min-width:9rem;max-width:20rem}
        .match-count {font-size:.85em;color:var(--p-text-muted-color)}
        .error {color:var(--p-red-500)}
        .actions {display:flex;gap:.5rem}
    `]
})
export class MapLayerLabelsComponent implements OnInit, OnDestroy {
    rows: LabelRow[] = [];
    maps: Array<{label: string; value: string}> = [];
    layers: Array<{label: string; value: string}> = [];
    kinds = [{label: "Map", value: "map"}, {label: "Layer", value: "layer"}];
    matches: number[] = [];
    error = "";
    dirty = false;
    private targets: DisplayLabelTarget[] = [];
    private baseline = "";
    private readonly subscriptions = new Subscription();

    /** The catalog supplies choices while the existing state owner persists accepted rules. */
    constructor(private readonly mapData: MapDataService) {}

    /** Refreshes live choices without discarding the local draft on catalog changes. */
    ngOnInit(): void {
        this.reset();
        this.subscriptions.add(this.mapData.maps$.subscribe(tree => {
            const maps = [...tree.maps.values()].filter(map => dataSourceCatalogStatus(map.info) === "ready");
            this.maps = maps.map(map => ({label: map.id, value: literalLabelSelector(map.id)}));
            this.layers = [...new Set(maps.flatMap(map => [...map.layers.keys()]))].sort()
                .map(id => ({label: id, value: literalLabelSelector(id)}));
            this.targets = maps.flatMap(map => [{mapId: map.id},
                ...[...map.layers.values()].map(layer => ({mapId: map.id, layerId: layer.id}))]);
            this.validate();
        }));
    }

    /** Releases catalog observation when the preferences dialog closes. */
    ngOnDestroy(): void { this.subscriptions.unsubscribe(); }

    /** Converts the shared row shape to the public rule contract. */
    private rules(): DisplayLabelRule[] {
        return this.rows.map(row => row.kind === "map"
            ? {mapId: row.mapId, mapLabel: row.label.trim()}
            : {mapId: row.mapId, layerId: row.layerId, layerLabel: row.label.trim()});
    }

    /** Uses the native matcher for validation and live counts, including unmatched patterns. */
    validate(): void {
        const result = resolveDisplayLabels(this.rules(), this.targets);
        this.error = result.error || "";
        this.matches = result.matches;
        this.dirty = JSON.stringify(this.rows) !== this.baseline;
    }

    /** Starts a new row without implicitly applying incomplete rules. */
    add(): void {
        this.rows.push({kind: "map", mapId: this.maps[0]?.value || "", layerId: "", label: ""});
        this.validate();
    }

    /** Removes one draft mapping; Apply commits the resulting deletion. */
    remove(index: number): void { this.rows.splice(index, 1); this.validate(); }

    /** Publishes one validated change to all label projections. */
    apply(): void {
        this.validate();
        if (this.error) return;
        this.mapData.state.mapLayerLabelOverrides.next(this.rules());
        this.reset();
    }

    /** Restores the last accepted rules, including IDs absent from the current catalog. */
    reset(): void {
        this.rows = this.mapData.state.mapLayerLabelOverrides.getValue().map(rule => "layerLabel" in rule
            ? {kind: "layer", mapId: rule.mapId, layerId: rule.layerId, label: rule.layerLabel}
            : {kind: "map", mapId: rule.mapId, layerId: "", label: rule.mapLabel});
        this.baseline = JSON.stringify(this.rows);
        this.validate();
    }
}
