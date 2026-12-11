import {Component, EventEmitter, Input, Output} from '@angular/core';

/** Plain annotation text is shared by pending creation and accepted-label helpers. */
@Component({
    selector: 'drawing-label-field',
    standalone: false,
    template: `
        <label>Text<input
                pInputText
                type="text"
                aria-label="Annotation text"
                autocomplete="off"
                [value]="value"
                [disabled]="disabled"
                (input)="valueChange.emit($any($event.target).value)"
                (keydown.enter)="enter($event)"
            />
        </label>
    `
})
export class DrawingLabelFieldComponent {
    @Input() value = '';
    @Input() disabled = false;
    @Output() valueChange = new EventEmitter<string>();
    @Output() apply = new EventEmitter<void>();
    /** Composition and native text undo remain owned by the textbox. */
    enter(event: Event): void {
        if ((event as KeyboardEvent).isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        this.apply.emit();
    }
}
