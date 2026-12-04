import {Component, EventEmitter, Input, Output} from '@angular/core';

/** Reusable exact XYZ inputs; the owner decides when an entire position is committed. */
@Component({selector:'drawing-coordinate-fields',standalone:false,template:`
    <div class="drawing-xyz">
        @for (axis of axes; track $index) {
            <label><span>{{ $index === 2 && delta !== undefined ? 'Δ altitude (m)' : axis }}@if ($index === 2) {<button type="button" class="delta-toggle" [disabled]="disabled" [attr.aria-pressed]="delta !== undefined" aria-label="Toggle altitude change" (click)="deltaChange.emit(delta === undefined ? '0' : undefined)">Δ</button>}</span><input pInputText type="text" inputmode="decimal" autocomplete="off"
                [attr.aria-label]="$index === 2 && delta !== undefined ? 'Altitude change (m)' : axis" [disabled]="disabled" [value]="$index === 2 && delta !== undefined ? delta : values[$index] || ''"
                (input)="input($index,$any($event.target).value)"
                (keydown.enter)="enter($event)"/></label>
        }
    </div>
`,styles:[`.drawing-xyz{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,5rem),1fr));gap:.35rem}label{display:flex;flex-direction:column;gap:.2rem;font-size:.75rem;color:var(--p-text-muted-color)}.delta-toggle{float:right;border:0;border-radius:3px;background:var(--p-content-hover-background);color:var(--p-primary-color);cursor:pointer;padding:0 .25rem;font:inherit}input{width:100%;min-width:0;padding:.4rem;font-variant-numeric:tabular-nums}`]})
export class DrawingCoordinateFieldsComponent {
    @Input() values:readonly string[]=[];
    @Input() disabled=false;
    @Input() delta?:string;
    @Output() deltaChange=new EventEmitter<string|undefined>();
    @Output() coordinateChange=new EventEmitter<{axis:number;value:string}>();
    @Output() apply=new EventEmitter<void>();
    readonly axes=['Longitude (°)','Latitude (°)','Altitude (m)'];
    /** Route absolute and relative altitude through the same shared draft owner. */
    input(axis:number,value:string):void {if(axis===2&&this.delta!==undefined)this.deltaChange.emit(value);else this.coordinateChange.emit({axis,value});}
    /** Enter applies once and never bubbles into drawing continuation or a containing form. */
    enter(event:Event):void {
        if((event as KeyboardEvent).isComposing)return;
        event.preventDefault();event.stopPropagation();this.apply.emit();
    }
}
