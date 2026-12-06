import {NgTemplateOutlet} from "@angular/common";
import {Component, computed, contentChildren, input, output} from "@angular/core";
import {FormsModule} from "@angular/forms";
import {Popover, PopoverModule} from "primeng/popover";
import {ToggleSwitchModule} from "primeng/toggleswitch";
import {TooltipModule} from "primeng/tooltip";
import {MapSymbolScaleComponent} from "../mapview/map-symbol-scale.component";
import {MapDisplayOptionDirective} from "./map-display-option.directive";

/** One group of independent map display toggles and a shared settings dropdown per view. */
@Component({
    selector: "map-display-options",
    imports: [FormsModule, NgTemplateOutlet, PopoverModule, ToggleSwitchModule, TooltipModule, MapSymbolScaleComponent],
    // Let each button handle its own keys and clicks inside the Maps accordion title.
    host: {
        role: "group",
        "aria-label": "Map display controls",
        "(mousedown)": "$event.stopPropagation()",
        "(click)": "$event.stopPropagation()",
        "(keydown)": "$event.stopPropagation()"
    },
    template: `
        @for (option of options(); track option.key()) {
            <button type="button" class="p-button map-display-toggle"
                    [attr.aria-label]="option.label()" [attr.aria-pressed]="option.enabled()"
                    [attr.data-testid]="option.key() + '-button-' + viewIndex()"
                    [class.p-button-success]="option.enabled()"
                    [pTooltip]="option.label()" tooltipPosition="bottom"
                    (click)="option.enabledChange.emit(!option.enabled())">
                <span class="material-symbols-outlined" aria-hidden="true">{{ option.icon() }}</span>
            </button>
        }
        <button #chevron type="button" class="p-button map-display-chevron" aria-haspopup="dialog"
                aria-label="Map display settings" pTooltip="Map display settings" tooltipPosition="bottom"
                [attr.aria-expanded]="menu.overlayVisible" [attr.aria-controls]="menu.overlayVisible ? menuId() : null"
                [attr.data-testid]="'map-display-options-button-' + viewIndex()"
                (click)="menuToggle.emit({event: $event, popover: menu, anchor: menuAnchor})"
                (keydown.escape)="closeWithEscape($event, menu, chevron)">
            <span class="pi pi-chevron-down" aria-hidden="true"></span>
            <span #menuAnchor class="map-display-anchor" aria-hidden="true"></span>
        </button>
        <p-popover #menu styleClass="map-display-popover" ariaLabel="Map display settings"
                   [baseZIndex]="30000" (onHide)="menuHidden.emit(menu)">
            <ng-template #content>
                <div class="map-display-settings" [id]="menuId()" [attr.data-testid]="menuId()"
                     [attr.inert]="menu.overlayVisible ? null : ''"
                     (keydown.escape)="closeWithEscape($event, menu, chevron)">
                    @for (option of options(); track option.key(); let first = $first) {
                        @let switchId = option.key() + '-enabled-' + viewIndex();
                        <section class="map-display-section" [attr.aria-labelledby]="switchId + '-label'">
                            <div class="map-header-switch-row">
                                @if (option.headerControl(); as control) {
                                    <span [id]="switchId + '-label'">{{ option.label() }}</span>
                                    <ng-container [ngTemplateOutlet]="control"/>
                                } @else {
                                    <label [id]="switchId + '-label'" [for]="switchId">{{ option.label() }}</label>
                                    <p-toggleswitch [inputId]="switchId" [attr.data-testid]="switchId"
                                                    [autofocus]="first" [ngModel]="option.enabled()"
                                                    (ngModelChange)="option.enabledChange.emit($event)"/>
                                }
                            </div>
                            <ng-container [ngTemplateOutlet]="option.details"/>
                        </section>
                    }
                    <map-symbol-scale [inputId]="'symbol-scale-' + viewIndex()"/>
                    <button class="p-button p-button-text map-display-more" type="button"
                            (click)="menu.hide(); generalPreferencesRequested.emit()">
                        <span class="pi pi-cog" aria-hidden="true"></span>More settings
                    </button>
                </div>
            </ng-template>
        </p-popover>
    `
})
export class MapDisplayOptionsComponent {
    readonly viewIndex = input.required<number>();
    readonly menuToggle = output<{event: MouseEvent; popover: Popover; anchor: HTMLElement}>();
    readonly generalPreferencesRequested = output<void>();
    readonly menuHidden = output<Popover>();
    protected readonly options = contentChildren(MapDisplayOptionDirective);
    protected readonly menuId = computed(() => `map-display-options-${this.viewIndex()}`);

    /** Escape returns keyboard focus to the chevron in the view that opened the dropdown. */
    protected closeWithEscape(event: Event, menu: Popover, chevron: HTMLButtonElement): void {
        if (menu.overlayVisible && !event.defaultPrevented) {
            event.stopPropagation();
            menu.hide();
            chevron.focus();
        }
    }
}
