import {Component, computed, inject, input} from "@angular/core";
import {toSignal} from "@angular/core/rxjs-interop";
import {FormsModule} from "@angular/forms";
import {SliderModule} from "primeng/slider";
import {MapViewState} from "./mapview.state";

/** Both the view header and General Preferences edit the browser's map symbol scale live. */
@Component({
    selector: "map-symbol-scale",
    imports: [FormsModule, SliderModule],
    styleUrl: "../scss/map-symbol-scale.component.scss",
    template: `
        <label [id]="inputId() + '-label'" [for]="inputId()" (click)="slider.sliderHandle?.nativeElement.focus()">
            Map symbol scale (all views)
        </label>
        <div class="scale-controls">
            <output [attr.for]="inputId()">{{ percent() }}%</output>
            <p-slider #slider [min]="50" [max]="250" [step]="5"
                      [ariaLabelledBy]="inputId() + '-label'"
                      [pt]="{handle: {id: inputId(), 'aria-valuetext': percent() + '%'}}"
                      [ngModel]="percent()" (ngModelChange)="scale.next($event / 100)"/>
        </div>
    `
})
export class MapSymbolScaleComponent {
    readonly inputId = input.required<string>();
    protected readonly scale = inject(MapViewState).mapSymbolScaleState;
    private readonly value = toSignal(this.scale, {requireSync: true});
    protected readonly percent = computed(() => Math.round(this.value() * 100));
}
