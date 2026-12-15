import {drawingBlockedByModal} from './drawing-focus.util';
import {DrawingDocumentsService} from './drawing-documents.service';
import {
    AfterViewChecked,
    AfterViewInit,
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    ElementRef,
    HostListener,
    OnDestroy,
    QueryList,
    ViewChild,
    ViewChildren
} from '@angular/core';
import {Select} from 'primeng/select';
import {Popover} from 'primeng/popover';
import {ColorPickerChangeEvent} from 'primeng/colorpicker';
import {Subscription} from 'rxjs';
import {MenuItem} from 'primeng/api';
import {DRAWING_TOOLS, placementTool, DRAWING_UNITS, DrawingMeasurements, DrawingUnit} from './drawing.model';
import {DRAWING_MEASUREMENT_GROUPS} from './drawing-measurements.util';
import {DrawingToolsService} from './drawing-tools.service';
import type {DrawingTool} from './drawing.model';
import {AppDragController} from '../layout/app-drag.controller';
import {LayoutService} from '../layout/layout.service';

/** Compact nonmodal map tools; contextual settings and the independent tray share one dock anchor. */
@Component({
    selector: 'drawing-toolbar',
    host: {'[class.floating]': '!!position'},
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './drawing-toolbar.component.html'
})
export class DrawingToolbarComponent implements AfterViewInit, AfterViewChecked, OnDestroy {
    readonly modes = DRAWING_TOOLS;
    readonly units = Object.entries(DRAWING_UNITS).map(([value, {label}]) => ({label, value}));
    panel: 'menu' | 'measurements' | 'color' = 'menu';
    menuItems: MenuItem[] = [];
    private popupTrigger?: HTMLElement;
    position: {left: number; top: number} | null;
    collapsed = false;
    expanded = false;
    availableWidth = window.innerWidth;
    stripHeight = window.innerHeight;
    trayHeight = 320;
    trayTop = 48;
    trayRight = 0;
    flyoutRight = 0;
    minimumWidth = 0;
    trayWidth = window.innerWidth;
    private menubar!: HTMLElement;
    private element!: HTMLElement;
    private buttonCount = 0;
    private observer?: ResizeObserver;
    private overlayEvents?: AbortController;
    private focusAfterLayout = false;
    private roving?: HTMLButtonElement;
    private observedOptions?: HTMLElement;
    private frame?: number;
    private readonly dragController = new AppDragController();
    private readonly subscription: Subscription;
    @ViewChild('options') options?: Popover;
    @ViewChild('bar') private bar!: ElementRef<HTMLElement>;
    @ViewChild('launcher') private launcher?: ElementRef<HTMLButtonElement>;
    @ViewChildren(Select) private selects!: QueryList<Select>;
    @ViewChild('tray', {read: ElementRef}) set tray(value: ElementRef<HTMLElement> | undefined) {
        if (this.trayElement) this.observer?.unobserve(this.trayElement);
        this.trayElement = value?.nativeElement;
        if (this.trayElement) this.observer?.observe(this.trayElement);
        this.scheduleLayout();
    }
    private trayElement?: HTMLElement;

    /** Observe the slot independently of its absolutely positioned content. */
    ngAfterViewInit(): void {
        this.element = this.bar.nativeElement;
        this.menubar = this.host.nativeElement.closest<HTMLElement>('.main-bar')!;
        this.observer = new ResizeObserver(() => this.scheduleLayout());
        // On small screens the fixed-width launcher moves when a sibling status control appears.
        const slot = this.host.nativeElement;
        for (const element of [slot, slot.parentElement, this.menubar, this.element, this.trayElement])
            if (element) this.observer.observe(element);
        this.scheduleLayout();
    }

    /** Track contextual actions even in a closed launcher, and keep one tab stop. */
    ngAfterViewChecked(): void {
        if (!this.element) return;
        const count = this.element.getElementsByTagName('button').length - Number(!!this.position);
        if (count !== this.buttonCount) {
            this.buttonCount = count;
            this.scheduleLayout();
        }
        if (this.element.hidden || (this.roving?.isConnected && !this.roving.disabled)) return;
        const button = this.element.querySelector<HTMLButtonElement>('[data-focus="select"]:enabled') ??
            this.element.querySelector<HTMLButtonElement>('button:enabled');
        if (button) this.setTabStop(button);
    }

    /** Keep control and document state owned by their services. */
    constructor(
        public readonly tools: DrawingToolsService,
        public readonly documents: DrawingDocumentsService,
        private readonly cdr: ChangeDetectorRef,
        private readonly host: ElementRef<HTMLElement>,
        private readonly layout: LayoutService
    ) {
        this.position = tools.state.toolbarPosition.value;
        this.subscription = tools.changed.subscribe(() => this.cdr.markForCheck());
        this.subscription.add(tools.state.compactToolbar.subscribe(() => this.scheduleLayout()));
        this.subscription.add(layout.mapAreaChanged.subscribe(() => this.scheduleLayout()));
        // Numeric results live in Deck; only changed guidance needs a toolbar check.
        let guidance = '';
        this.subscription.add(
            tools.readoutChanged.subscribe(() => {
                const next = JSON.stringify([tools.placementHint, tools.metricsHint]);
                if (next !== guidance) {
                    guidance = next;
                    this.cdr.markForCheck();
                }
            })
        );
        this.subscription.add(documents.changed.subscribe(() => this.cdr.markForCheck()));
    }

    get selectedMode(): DrawingTool | undefined {
        if (!this.tools.workspaceOpen) return undefined;
        return this.tools.interaction === 'draw' ? placementTool(this.tools.mode).id : 'select';
    }
    get pinLabel(): string {
        return (this.position ? 'Dock' : 'Undock') + ' drawing toolbar';
    }
    readonly measurementGroups = DRAWING_MEASUREMENT_GROUPS;
    get unit() {
        return DRAWING_UNITS[this.tools.measurementUnit];
    }
    get measurementInterval(): number {
        return (this.tools.configuredMeasurements.intervalMeters ?? 100) / this.unit.meters;
    }
    get curveAction(): string {
        return this.tools.selectedSegmentCurved ? 'Straighten segment' : 'Add curve handles';
    }
    /** Keep context available to assistive technology and on the active tool's tooltip. */
    get toolDescription(): string {
        const t = this.tools;
        const details = [t.statusLabel];
        if (t.mode !== 'select' && (t.active || t.points.length))
            details.push(t.points.length + (t.points.length === 1 ? ' position' : ' positions'));
        if (t.shift) details.push('45° constraint');
        if (t.snapTarget) details.push(t.snapTarget);
        if (t.placingVertex) details.push('Click the vertex destination · Escape cancels');
        if (t.active && t.space === '3d' && (t.metricsHint || t.placementHint))
            details.push(t.metricsHint || t.placementHint);
        if (!t.compatibleView) details.push('Drawing view unavailable');
        return details.join(' · ');
    }
    get busy(): boolean {
        return (
            this.documents.restoring ||
            this.documents.switchingDocument ||
            this.tools.preparing ||
            this.tools.clearing ||
            this.tools.measurementBusy ||
            this.tools.measurementLoading ||
            !!this.documents.workspaceBusy
        );
    }
    /** One anchored popover shows only the controls requested by its invoking button. */
    openPanel(panel: DrawingToolbarComponent['panel'], event: Event): void {
        const same = this.panel === panel;
        this.panel = panel;
        this.popupTrigger = event.currentTarget as HTMLElement;
        if (panel === 'menu') {
            const drawing = this.documents.activeDocument;
            this.menuItems = [
                {
                    label: 'New drawing / measurement',
                    disabled: this.busy,
                    command: () => {
                        this.dismiss();
                        void this.tools.newDocument();
                    }
                },
                {
                    label: 'Edit GeoJson',
                    disabled: !this.documents.activeId,
                    command: () => {
                        this.dismiss();
                        void this.openEditor();
                    }
                },
                {
                    label: 'Export GeoJSON',
                    disabled: this.busy || !this.documents.canExport(drawing),
                    command: () => {
                        this.dismiss();
                        this.documents.beginExport(drawing);
                    }
                },
                {
                    label: (this.tools.state.editingPopovers.value ? 'Hide' : 'Show') + ' editing popovers',
                    command: () => this.toggleEditingPopovers()
                }
            ];
        }
        if (same) this.options?.toggle(event, this.popupTrigger);
        else this.options?.show(event, this.popupTrigger);
        this.scheduleLayout();
    }
    /** Remember helper visibility without discarding unapplied coordinate or label fields. */
    toggleEditingPopovers(): void {
        try {
            this.tools.setEditingPopovers(!this.tools.state.editingPopovers.value);
            this.options?.hide();
        } catch (error) {
            this.documents.notify('fields', error);
        }
    }
    /** Explicit raw editing uses the same quiescence and field validation as the tray. */
    async openEditor(): Promise<void> {
        try {
            await this.documents.open(this.documents.activeId);
        } catch (error) {
            this.documents.notify('editor', error);
        }
    }
    /** Report domain failures while preserving the current object and input owner. */
    async measurement(value: DrawingMeasurements, unit?: DrawingUnit): Promise<void> {
        try {
            if (!(await this.documents.leaveEditor(true))) return;
            await this.tools.configureMeasurements(value, unit);
        } catch (error) {
            this.documents.notify('measurements', error);
        }
    }
    /** Checkbox choices remain configured while the master display toggle is off. */
    measurementOption(key: keyof DrawingMeasurements, checked: boolean): void {
        void this.measurement({[key]: checked});
    }
    /** Store physical marker distance; changing units only changes its displayed number. */
    interval(event: Event): void {
        void this.measurement({
            intervalMeters: +(event.target as HTMLInputElement).value * this.unit.meters
        });
    }
    /** Context actions keep errors in the same notification owner as object edits. */
    async context(action: 'new' | 'clear'): Promise<void> {
        try {
            if (action === 'new') await this.tools.newDrawing();
            else await this.tools.clear();
        } catch (error) {
            this.documents.notify('tool', error);
        }
    }
    /** Report failed tool transitions without an unhandled event promise. */
    async select(mode: DrawingTool): Promise<void> {
        try {
            await this.tools.select(mode, true);
        } catch (error) {
            this.documents.notify('tool', error);
        }
    }
    /** Snap is independent of the held Shift angle constraint. */
    snap(): void {
        this.tools.snapGeometry = !this.tools.snapGeometry;
        this.tools.changed.next();
    }
    /** Exit drawing mode without changing the saved presentation. */
    async exit(): Promise<void> {
        try {
            await this.tools.close();
            if (!this.tools.workspaceOpen) this.tools.focusView();
        } catch (error) {
            this.documents.notify('close', error);
        }
    }

    /** Canonical PrimeNG picker keeps focus while dragging its spectrum. */
    color(event: ColorPickerChangeEvent): void {
        event.originalEvent.preventDefault();
        if (typeof event.value === 'string')
            this.tools.setColor(event.value.startsWith('#') ? event.value : '#' + event.value);
    }
    /** Exact color entry is available without manipulating the picker spectrum. */
    colorText(event: Event): void {
        const value = (event.target as HTMLInputElement).value;
        if (/^#[0-9a-f]{6}$/i.test(value)) this.tools.setColor(value);
        else this.documents.notify('color', 'Enter a six-digit color such as #2266cc.', 'warning');
    }
    /** Read-only selection enters editing through the same helper path as Enter. */
    async editSelection(): Promise<void> {
        try {
            await this.tools.openSelectedHelpers();
        } catch (error) {
            this.documents.notify('tool', error);
        }
    }
    /** Only overlays owned by this toolbar participate in its dismiss and Escape sequence. */
    private watchOverlays(): void {
        if (this.overlayEvents) return;
        this.overlayEvents = new AbortController();
        const listener = {capture: true, signal: this.overlayEvents.signal};
        document.addEventListener('pointerdown', event => {
            const path = event.composedPath();
            if (path.includes(this.element) || (this.launcher && path.includes(this.launcher.nativeElement)) ||
                (this.observedOptions && path.includes(this.observedOptions)) ||
                (event.target as Element).closest('.drawing-settings-select')) return;
            this.dismiss();
        }, listener);
        // Zone.js shares the document capture listener with the CDK's passive keyboard observer.
        // Capture at the window so Escape stays cancelable before it reaches nested overlays.
        window.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || drawingBlockedByModal()) return;
            const child = this.selects.find(select => !!select.overlayVisible);
            if (!child && !this.options?.overlayVisible && !this.expanded) return;
            event.preventDefault();
            event.stopPropagation();
            if (child) child.hide(true);
            else if (this.options?.overlayVisible) {
                this.options.hide();
                this.popupTrigger?.focus({preventScroll: true});
            } else {
                this.dismiss();
                this.launcher?.nativeElement.focus();
            }
        }, {...listener, passive: false});
    }

    /** Outside clicks retain their target, including the first click on the map. */
    private dismiss(): void {
        this.options?.hide();
        this.expanded = false;
        this.overlayEvents?.abort();
        this.overlayEvents = undefined;
        this.cdr.markForCheck();
        this.scheduleLayout();
    }

    /** Expand the same strip vertically, preserving canvas ownership on click-off. */
    toggleFlyout(): void {
        if (this.expanded) return this.dismiss();
        this.expanded = true;
        this.watchOverlays();
        this.cdr.detectChanges();
        const current = this.selectedMode;
        const button = current && this.element.querySelector<HTMLButtonElement>('[data-focus="' + current + '"]:enabled');
        (button || this.element.querySelector<HTMLButtonElement>('button:enabled'))?.focus();
        this.scheduleLayout();
    }

    /** Stop observing detached settings without taking focus away from a form or dialog. */
    panelHidden(): void {
        if (this.observedOptions) this.observer?.unobserve(this.observedOptions);
        this.observedOptions = undefined;
        if (!this.expanded && !this.options?.overlayVisible) {
            this.overlayEvents?.abort();
            this.overlayEvents = undefined;
        }
    }
    /** Move keyboard focus into the requested settings without leaving it on a removed menu item. */
    focusPanel(): void {
        this.watchOverlays();
        this.observedOptions = this.options?.container ?? undefined;
        if (this.observedOptions) this.observer?.observe(this.observedOptions);
        this.fitOptions();
        this.options?.container
            ?.querySelector<HTMLElement>('[role="menu"],[role="combobox"]:not([aria-disabled="true"]),button:not([disabled]),input:not([disabled])')
            ?.focus();
    }
    /** Keep the flipped PrimeNG popover inside the usable viewport, including its padding. */
    fitOptions(): void {
        const panel = this.options?.container,
            target = this.options?.target as HTMLElement | undefined;
        if (!panel || !target) return;
        const bounds = target.getBoundingClientRect(),
            area = this.layout.mapAreaBounds?.(),
            gap = 8;
        const minX = (area?.left ?? 0) + gap,
            maxX = (area?.right ?? window.innerWidth) - gap;
        const minY = Math.max(this.menubar.getBoundingClientRect().bottom, area?.top ?? 0) + gap,
            maxY = (area?.bottom ?? window.innerHeight) - gap;
        panel.style.maxWidth = Math.max(0, maxX - minX) + 'px';
        panel.style.maxHeight = Math.max(0, maxY - minY) + 'px';
        panel.style.overflowY = 'auto';
        const left = Math.max(minX, Math.min(bounds.left, maxX - panel.offsetWidth));
        const flipped =
            bounds.bottom + gap + panel.offsetHeight > maxY && bounds.top - panel.offsetHeight - gap >= minY;
        const top = Math.max(
            minY,
            Math.min(
                flipped ? bounds.top - panel.offsetHeight - gap : bounds.bottom + gap,
                maxY - panel.offsetHeight
            )
        );
        // PrimeNG's theme margin otherwise adds a second offset after positioning.
        panel.style.margin = '0';
        panel.classList.toggle('p-popover-flipped', flipped);
        panel.setAttribute('data-p-popover-flipped', String(flipped));
        panel.style.left = left + window.scrollX + 'px';
        panel.style.top = top + window.scrollY + 'px';
        panel.style.setProperty(
            '--p-popover-arrow-left',
            `calc(${bounds.left + bounds.width / 2 - left}px - var(--p-popover-arrow-offset))`
        );
    }
    /** Batch layout changes without doing DOM work for every drawing update. */
    @HostListener('window:resize')
    scheduleLayout(): void {
        if (this.frame !== undefined) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = undefined;
            this.layoutStrip();
            this.fitOptions();
        });
    }

    /** Share one pin transition between the last button and a completed drag. */
    pin(): void {
        const slot = this.host.nativeElement.getBoundingClientRect();
        const width = Math.min(this.availableWidth, this.rowWidth(true));
        const floating = this.position ? null : {left: Math.max(0, slot.right - width), top: this.trayTop};
        this.dismiss();
        this.tools.state.toolbarPosition.next(floating);
        this.focusAfterLayout = true;
        this.layoutStrip();
    }

    /** Captured events still report the pointer position over the actual menubar. */
    private overBar(event: PointerEvent): boolean {
        const rect = this.menubar.getBoundingClientRect();
        return event.clientX >= rect.left && event.clientX <= rect.right &&
            event.clientY >= rect.top && event.clientY <= rect.bottom;
    }

    /** Capture the grip so moving the toolbar cannot draw or pan. */
    beginDrag(event: PointerEvent): void {
        if (
            this.element &&
            this.dragController.begin(
                event,
                event.currentTarget as HTMLElement,
                this.element.getBoundingClientRect()
            )
        )
            this.options?.hide();
    }
    /** Apply deltas to the captured starting bounds. */
    drag(event: PointerEvent): void {
        const position = this.dragController.move(event);
        if (!position) return;
        this.menubar.classList.toggle('drawing-drop-target', this.overBar(event));
        this.layoutStrip(position);
    }
    /** Lost capture and cancellation restore the committed position without a write. */
    endDrag(event: PointerEvent): void {
        if (!this.dragController.finish(event)) return;
        this.menubar.classList.remove('drawing-drop-target');
        if (event.type === 'pointerup') {
            if (this.overBar(event)) return this.pin();
            this.tools.state.toolbarPosition.next(this.position);
        }
        this.scheduleLayout();
    }
    /** Moving the grip is available to keyboard users too. */
    moveWithKeyboard(event: KeyboardEvent): void {
        if (!this.element || !event.altKey || !event.key.startsWith('Arrow')) return;
        event.preventDefault();
        event.stopPropagation();
        const bounds = this.element.getBoundingClientRect(),
            step = event.shiftKey ? 40 : 10;
        this.layoutStrip({
            left: bounds.left + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0),
            top: bounds.top + (event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0)
        });
        this.tools.state.toolbarPosition.next(this.position);
    }

    /** Arrow keys follow the displayed orientation. Modified keys belong to the viewer. */
    navigate(event: KeyboardEvent): void {
        const [back, forward] = this.collapsed ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            ![back, forward, 'Home', 'End'].includes(event.key)) return;
        const controls = Array.from(this.element.querySelectorAll<HTMLButtonElement>('button:enabled'));
        const index = controls.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 :
            (index + (event.key === back ? -1 : 1) + controls.length) % controls.length;
        event.preventDefault();
        event.stopPropagation();
        controls[next].focus();
    }

    /** Roving focus is local to the toolbar, outside the settings and the tray. */
    trackFocus(event: FocusEvent): void {
        this.setTabStop(event.target as HTMLButtonElement);
    }

    /** Remember the current focus even if the user activates another control by mouse. */
    private setTabStop(button: HTMLButtonElement): void {
        if (this.roving) this.roving.tabIndex = -1;
        this.roving = button;
        button.tabIndex = 0;
    }

    /** The floating grip and frame are separate from the shared row of buttons. */
    private rowWidth(floating: boolean): number {
        const styles = getComputedStyle(this.host.nativeElement);
        return this.buttonCount * parseFloat(styles.getPropertyValue('--drawing-step')) +
            parseFloat(styles.getPropertyValue('--drawing-row-extra')) +
            (floating ? parseFloat(styles.getPropertyValue('--drawing-float-extra')) : 0);
    }

    /** Size the strip against its own slot and the tray against the shared map area. */
    private layoutStrip(drag?: {left: number; top: number}): void {
        if (!this.element || (this.dragController.active && !drag)) return;
        const slot = this.host.nativeElement.getBoundingClientRect();
        const menu = this.menubar.getBoundingClientRect();
        const area = this.layout.mapAreaBounds?.();
        const left = Math.max(0, area?.left ?? 0), right = Math.min(innerWidth, area?.right ?? innerWidth);
        const top = Math.max(menu.bottom, area?.top ?? 0) + 8;
        // Leave the bottom row of projection, scale and coordinate controls reachable.
        const bottom = Math.min(innerHeight, area?.bottom ?? innerHeight) - 48;
        const saved = drag ?? this.tools.state.toolbarPosition.value;
        const width = this.rowWidth(!!saved);
        const collapsed = !saved && (this.tools.state.compactToolbar.value || slot.width < width);
        if (collapsed !== this.collapsed) {
            this.focusAfterLayout ||= this.element.contains(document.activeElement) ||
                this.launcher?.nativeElement === document.activeElement;
            this.dismiss();
            this.collapsed = collapsed;
            // The inset launcher is created by the next view update.
            if (collapsed) this.scheduleLayout();
        }
        this.availableWidth = Math.max(0, right - left - 16);
        this.stripHeight = Math.max(44, bottom - top - 108);
        const anchor = collapsed && this.launcher ? this.launcher.nativeElement.getBoundingClientRect() : slot;
        let edge = Math.min(right, anchor.right);
        this.trayTop = top;
        this.minimumWidth = width;
        if (saved) {
            this.minimumWidth = Math.min(width, this.availableWidth);
            this.position = {
                left: Math.max(left + 8, Math.min(saved.left, right - this.minimumWidth - 8)),
                top: Math.max(top, Math.min(saved.top, bottom - this.element.offsetHeight - 108))
            };
            edge = this.position.left + this.minimumWidth;
            this.trayTop = this.position.top + this.element.offsetHeight + 8;
        } else this.position = null;
        this.trayRight = innerWidth - edge;
        this.trayWidth = Math.max(0, edge - left);
        this.trayHeight = Math.max(80, bottom - this.trayTop);
        const tray = this.trayElement?.offsetWidth ?? 0;
        const flyoutWidth = this.collapsed && this.expanded ? this.element.offsetWidth : 0;
        this.flyoutRight = this.trayRight + (tray && tray + 8 + flyoutWidth <= this.trayWidth ? tray + 8 : 0);
        this.cdr.detectChanges();
        if (this.focusAfterLayout) {
            this.focusAfterLayout = false;
            (this.launcher?.nativeElement ?? this.roving)?.focus({preventScroll: true});
        }
        this.tools.surfacesChanged.next();
    }

    /** Retire pointer, observer and frame lifetimes on teardown. */
    ngOnDestroy(): void {
        this.dragController.finish();
        this.menubar?.classList.remove('drawing-drop-target');
        this.overlayEvents?.abort();
        this.observer?.disconnect();
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.subscription.unsubscribe();
    }
}
