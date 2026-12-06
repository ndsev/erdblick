import {NgTemplateOutlet} from "@angular/common";
import {Component, computed, contentChildren, input, output} from "@angular/core";
import {FormsModule} from "@angular/forms";
import {ChevronDownIcon} from "primeng/icons/chevrondown";
import {Popover, PopoverModule} from "primeng/popover";
import {ToggleSwitchModule} from "primeng/toggleswitch";
import {TooltipModule} from "primeng/tooltip";
import {MapSymbolScaleComponent} from "../mapview/map-symbol-scale.component";
import {MapDisplayOptionDirective} from "./map-display-option.directive";

/** One group of independent map display toggles and a shared settings dropdown per view. */
@Component({
    selector: "map-display-options",
    imports: [FormsModule, NgTemplateOutlet, ChevronDownIcon, PopoverModule, ToggleSwitchModule, TooltipModule, MapSymbolScaleComponent],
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
                (click)="menuToggle.emit({event: $event, popover: menu})"
                (keydown.escape)="closeWithEscape($event, menu, chevron)">
            <svg data-p-icon="chevron-down" aria-hidden="true"></svg>
        </button>
        <p-popover #menu styleClass="map-display-popover" ariaLabel="Map display settings" appendTo="body"
                   [baseZIndex]="30000" (onShow)="alignMenu(menu, chevron)" (onHide)="menuHidden.emit(menu)">
            <ng-template #content>
                <span class="map-display-pointer" aria-hidden="true"></span>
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
    readonly menuToggle = output<{event: MouseEvent; popover: Popover}>();
    readonly generalPreferencesRequested = output<void>();
    readonly menuHidden = output<Popover>();
    protected readonly options = contentChildren(MapDisplayOptionDirective);
    protected readonly menuId = computed(() => `map-display-options-${this.viewIndex()}`);

    /**
     * Anchor the pointer to the button itself. Leave room for the pointer's
     * base on the straight edge of the panel, including at the viewport edges.
     * In a split view, prefer opening sideways to covering the other view's button.
     */
    protected alignMenu(menu: Popover, trigger: HTMLButtonElement): void {
        const panel = menu.container;
        if (!panel) return;

        const doc = trigger.ownerDocument;
        const viewport = doc.documentElement;
        const button = trigger.getBoundingClientRect();
        const centerX = button.left + button.width / 2;
        const centerY = button.top + button.height / 2;
        panel.removeAttribute('data-constrained');
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        const gutter = 8;
        const pointerInset = 20;
        // The omnibar stays above map dialogs, including their scrolling popups.
        const toolbarBottom = doc.querySelector('main-bar .p-menubar')?.getBoundingClientRect().bottom ?? 0;
        const topEdge = Math.min(button.top, Math.max(0, toolbarBottom)) + gutter;
        const fit = (start: number, extent: number, limit: number, minimum = gutter) =>
            Math.max(minimum, Math.min(start, limit - extent - gutter));
        let left = fit(centerX - pointerInset, width, viewport.clientWidth);

        const above = button.top - gutter - topEdge;
        const below = viewport.clientHeight - button.bottom - 2 * gutter;
        let clearAbove = above;
        let clearBelow = below;
        for (const other of doc.querySelectorAll<HTMLButtonElement>('.map-display-chevron')) {
            if (other === trigger) continue;
            const rect = other.getBoundingClientRect();
            if (!rect.width || rect.right <= left || rect.left >= left + width) continue;
            if (rect.top >= button.bottom) clearBelow = Math.min(clearBelow, rect.top - button.bottom - 2 * gutter);
            if (rect.bottom <= button.top) clearAbove = Math.min(clearAbove, button.top - rect.bottom - 2 * gutter);
        }

        let side: 'below' | 'above' | 'right' | 'left';
        if (clearBelow >= height) side = 'below';
        else if (clearAbove >= height) side = 'above';
        else if (button.right + width + 2 * gutter <= viewport.clientWidth) side = 'right';
        else if (button.left >= width + 2 * gutter) side = 'left';
        else side = below >= above ? 'below' : 'above';
        const vertical = side === 'above' || side === 'below';
        const available = vertical ? Math.max(0, side === 'above' ? above : below) : viewport.clientHeight - topEdge - gutter;
        const visibleHeight = Math.min(height, available);
        let top: number;
        if (vertical) {
            top = side === 'below' ? button.bottom + gutter : button.top - gutter - visibleHeight;
        } else {
            left = side === 'right' ? button.right + gutter : button.left - gutter - width;
            top = fit(centerY - pointerInset, visibleHeight, viewport.clientHeight, topEdge);
        }

        panel.setAttribute('data-placement', side);
        Object.assign(panel.style, {
            position: 'fixed', left: `${left}px`, top: `${top}px`,
            transformOrigin: 'var(--pointer-x) var(--pointer-y)'
        });
        panel.style.setProperty('--pointer-offset', `${vertical ? centerX - left - panel.clientLeft : centerY - top - panel.clientTop}px`);
        // Leave nested pickers free to extend outside a menu that fits in full.
        if (height > available) {
            panel.setAttribute('data-constrained', '');
            panel.style.setProperty('--menu-height', `${available - 2 * panel.clientTop}px`);
        }
    }

    /** Escape returns keyboard focus to the chevron in the view that opened the dropdown. */
    protected closeWithEscape(event: Event, menu: Popover, chevron: HTMLButtonElement): void {
        if (menu.overlayVisible && !event.defaultPrevented) {
            event.stopPropagation();
            menu.hide();
            chevron.focus();
        }
    }
}
