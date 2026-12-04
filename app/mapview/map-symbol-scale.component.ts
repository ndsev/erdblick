import {Component, computed, inject, input} from "@angular/core";
import {toSignal} from "@angular/core/rxjs-interop";
import {MapViewState} from "./mapview.state";

/** Both the view header and General Preferences edit the browser's map symbol scale live. */
@Component({
    selector: "map-symbol-scale",
    styleUrl: "../scss/map-symbol-scale.component.scss",
    template: `
        <label [for]="inputId()">Map symbol scale (all views)</label>
        <div class="scale-controls">
            <output [attr.for]="inputId()">{{ percent() }}%</output>
            <input #slider type="range" min="50" max="250" step="5" [id]="inputId()"
                   [value]="percent()" [attr.aria-valuetext]="percent() + '%'"
                   (input)="scale.next(slider.valueAsNumber / 100)"/>
        </div>
    `
})
export class MapSymbolScaleComponent {
    readonly inputId = input.required<string>();
    protected readonly scale = inject(MapViewState).mapSymbolScaleState;
    private readonly value = toSignal(this.scale, {requireSync: true});
    protected readonly percent = computed(() => Math.round(this.value() * 100));
}
