import {Directive, inject, input, output, TemplateRef} from "@angular/core";

/**
 * Declares one display setting next to its optional detail controls. The view
 * header uses the same value and setter for its icon and its dropdown switch.
 */
@Directive({selector: "ng-template[mapDisplayOption]"})
export class MapDisplayOptionDirective {
    readonly key = input.required<string>({alias: "mapDisplayOption"});
    readonly label = input.required<string>();
    readonly icon = input.required<string>();
    readonly enabled = input.required<boolean>();
    readonly enabledChange = output<boolean>();
    /** A mode selector can replace the binary switch in the settings row. */
    readonly headerControl = input<TemplateRef<unknown>>();
    readonly details = inject<TemplateRef<unknown>>(TemplateRef);
}
