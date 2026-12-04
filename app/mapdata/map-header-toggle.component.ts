import {Component, computed, input, output} from "@angular/core";
import {FormsModule} from "@angular/forms";
import {Popover, PopoverModule} from "primeng/popover";
import {ToggleSwitchModule} from "primeng/toggleswitch";
import {TooltipModule} from "primeng/tooltip";

/**
 * One setting in a Maps view header. The icon and the first switch in the
 * dropdown edit the same value. The panel coordinates dropdowns across views.
 */
@Component({
    selector: "map-header-toggle",
    imports: [FormsModule, PopoverModule, ToggleSwitchModule, TooltipModule],
    // The surrounding accordion handles clicks and arrow keys on its own title.
    host: {
        "(mousedown)": "$event.stopPropagation()",
        "(click)": "$event.stopPropagation()",
        "(keydown)": "$event.stopPropagation()"
    },
    template: `
        <button type="button" class="p-button map-header-primary"
                [attr.aria-label]="label()" [attr.aria-pressed]="enabled()"
                [attr.data-testid]="key() + '-button-' + viewIndex()"
                [class.p-button-success]="enabled()"
                [pTooltip]="label()" tooltipPosition="bottom"
                (click)="enabledChange.emit(!enabled())">
            <span class="material-symbols-outlined" aria-hidden="true">{{ icon() }}</span>
        </button>
        <button #chevron type="button" class="p-button map-header-chevron" aria-haspopup="dialog"
                [attr.aria-label]="optionsLabel()" [attr.aria-expanded]="menu.overlayVisible"
                [attr.aria-controls]="menu.overlayVisible ? menuId() : null"
                [attr.data-testid]="key() + '-menu-button-' + viewIndex()"
                [pTooltip]="optionsLabel()" tooltipPosition="bottom"
                (click)="menuToggle.emit({event: $event, popover: menu})"
                (keydown.escape)="closeWithEscape($event, menu, chevron)">
            <span class="pi pi-chevron-down" aria-hidden="true"></span>
        </button>
        <p-popover #menu [ariaLabel]="optionsLabel()" [baseZIndex]="30000"
                   (onHide)="menuHidden.emit(menu)">
            <div class="map-header-options" [attr.data-control]="key()" [id]="menuId()"
                 [attr.data-testid]="menuId()" [attr.inert]="menu.overlayVisible ? null : ''"
                 (keydown.escape)="closeWithEscape($event, menu, chevron)">
                <div class="map-header-switch-row">
                    <label [for]="switchId()">{{ label() }}</label>
                    <p-toggleswitch [inputId]="switchId()" [attr.data-testid]="switchId()"
                                    [autofocus]="true" [ngModel]="enabled()"
                                    (ngModelChange)="enabledChange.emit($event)"/>
                </div>
                <ng-content/>
            </div>
        </p-popover>
    `
})
export class MapHeaderToggleComponent {
    readonly key = input.required<string>();
    readonly viewIndex = input.required<number>();
    readonly label = input.required<string>();
    readonly optionsLabel = input.required<string>();
    readonly icon = input.required<string>();
    readonly enabled = input.required<boolean>();
    readonly enabledChange = output<boolean>();
    readonly menuToggle = output<{event: MouseEvent; popover: Popover}>();
    readonly menuHidden = output<Popover>();
    protected readonly menuId = computed(() => `${this.key()}-popover-${this.viewIndex()}`);
    protected readonly switchId = computed(() => `${this.key()}-enabled-${this.viewIndex()}`);

    /** Return keyboard users to this view's chevron when leaving its options. */
    protected closeWithEscape(event: Event, menu: Popover, chevron: HTMLButtonElement): void {
        if (menu.overlayVisible && !event.defaultPrevented) {
            event.stopPropagation();
            menu.hide();
            chevron.focus();
        }
    }
}
