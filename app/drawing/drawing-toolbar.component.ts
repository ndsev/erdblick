import {DrawingDocumentsService} from './drawing-documents.service';
import {
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    ElementRef,
    HostListener,
    OnDestroy,
    ViewChild
} from '@angular/core';
import {Popover} from 'primeng/popover';
import {ColorPickerChangeEvent} from 'primeng/colorpicker';
import {Subscription} from 'rxjs';
import {MenuItem} from 'primeng/api';
import {DrawingMeasurements} from './drawing.model';
import {DRAWING_MEASUREMENT_OPTIONS} from './drawing-measurements.util';
import {DrawingToolsService} from './drawing-tools.service';
import type {DrawingTool} from './drawing.model';
import {AppDragController} from '../layout/app-drag.controller';
import {LayoutService} from '../layout/layout.service';

/** Compact nonmodal map tools; contextual settings and the independent tray share one dock anchor. */
@Component({
    selector: 'drawing-toolbar',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './drawing-toolbar.component.html'
})
export class DrawingToolbarComponent implements OnDestroy {
    readonly modes: {id: DrawingTool; label: string; icon: string}[] = [
        {id: 'select', label: 'Select / inspect', icon: 'near_me'},
        {id: 'polyline', label: 'Polyline', icon: 'polyline'},
        {id: 'pen', label: 'Free drawing', icon: 'draw'},
        {id: 'point', label: 'Point', icon: 'add_location_alt'},
        {id: 'polygon', label: 'Polygon', icon: 'pentagon'},
        {id: 'ellipse', label: 'Ellipse', icon: 'circle'},
        {id: 'annotation', label: 'Text annotation', icon: 'title'}
    ];
    readonly units = [
        {label: 'Meters', value: 'meters'},
        {label: 'Miles', value: 'miles'}
    ];
    focusKey = 'polyline';
    panel: 'menu' | 'measurements' | 'height' | 'color' | 'tools' = 'menu';
    heightDelta = 0;
    menuItems: MenuItem[] = [];
    private popupTrigger?: HTMLElement;
    docking = false;
    position: {left: number; top: number} | null = null;
    availableWidth = window.innerWidth - 16;
    trayHeight = 320;
    private element?: HTMLElement;
    private observer?: ResizeObserver;
    private observedOptions?: HTMLElement;
    private frame?: number;
    private readonly dragController = new AppDragController();
    private readonly subscription: Subscription;
    @ViewChild('options') options?: Popover;
    /** Observe the toolbar size, including wrapping and browser zoom. */
    @ViewChild('bar') set bar(value: ElementRef<HTMLElement> | undefined) {
        this.observer?.disconnect();
        this.element = value?.nativeElement;
        if (this.element) {
            this.observer = new ResizeObserver(() => this.scheduleLayout());
            this.observer.observe(this.element);
            if (this.element.parentElement) this.observer.observe(this.element.parentElement);
            this.scheduleLayout();
        }
    }
    /** Keep control and document state owned by their services. */
    constructor(
        public readonly tools: DrawingToolsService,
        public readonly documents: DrawingDocumentsService,
        private readonly cdr: ChangeDetectorRef,
        private readonly layout: LayoutService
    ) {
        this.position = tools.state.toolbarPosition.value;
        this.subscription = tools.changed.subscribe(() => {
            this.cdr.markForCheck();
            this.scheduleLayout();
        });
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
        this.subscription.add(
            documents.changed.subscribe(() => {
                if (documents.trayVisible) tools.visible = true;
                this.cdr.markForCheck();
                this.scheduleLayout();
            })
        );
    }
    get selectedMode(): DrawingTool {
        if (this.tools.interaction !== 'draw') return 'select';
        return ['distance', 'angle'].includes(this.tools.mode)
            ? 'polyline'
            : this.tools.mode === 'area'
              ? 'polygon'
              : this.tools.mode;
    }
    get selectedLabel(): string {
        return this.modes.find(item => item.id === this.selectedMode)?.label.toLowerCase() ?? '';
    }
    get compact(): boolean {
        return this.availableWidth < 500;
    }
    get visibleModes() {
        return this.compact
            ? this.modes.filter(
                  item =>
                      item.id === 'select' ||
                      item.id === (this.selectedMode === 'select' ? 'polyline' : this.selectedMode)
              )
            : this.modes;
    }
    readonly measurementOptions = DRAWING_MEASUREMENT_OPTIONS;
    get measurementInterval(): number {
        return (
            (this.tools.configuredMeasurements.intervalMeters ?? 100) /
            (this.tools.measurementUnit === 'miles' ? 1609.344 : 1)
        );
    }
    get documentStatus(): string {
        const doc = this.documents.activeDocument;
        return doc?.saving ? 'Saving…' : doc && this.documents.dirty(doc) ? 'Unsaved' : 'Saved';
    }
    get documentStatusHint(): string {
        const doc = this.documents.activeDocument;
        return (
            this.documentName +
            (doc && this.documents.dirty(doc)
                ? ' · Draft kept in this browser; Save keeps this document.'
                : ' · Saved in this browser')
        );
    }
    get documentName(): string {
        const name = this.documents.documents.get(this.documents.activeId)?.name;
        return name === 'Untitled drawing' ? 'Unnamed drawing' : name || 'No active document';
    }
    get busy(): boolean {
        return (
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
        if (panel === 'menu')
            this.menuItems = [
                {
                    label: 'New drawing / measurement',
                    disabled: this.busy,
                    command: () => {
                        this.options?.hide();
                        void this.tools.newDocument();
                    }
                },
                {
                    label: 'Open in Editor',
                    disabled: !this.documents.activeId,
                    command: () => {
                        this.options?.hide();
                        void this.openEditor();
                    }
                },
                {
                    label: (this.documents.trayVisible ? 'Hide' : 'Show') + ' Objects tray',
                    command: () => {
                        this.toggleTray();
                        this.options?.hide();
                    }
                },
                {
                    label: (this.tools.state.editingPopovers.value ? 'Hide' : 'Show') + ' editing popovers',
                    command: () => this.toggleEditingPopovers()
                },
                {
                    label: 'Dock at top-right',
                    command: () => {
                        this.snapTopRight();
                        this.options?.hide();
                    }
                }
            ];
        if (same) this.options?.toggle(event, this.popupTrigger);
        else this.options?.show(event, this.popupTrigger);
        requestAnimationFrame(() => this.fitOptions());
    }
    /** Remember helper visibility without discarding unapplied coordinate or label fields. */
    toggleEditingPopovers(): void {
        try {
            this.tools.setEditingPopovers(!this.tools.state.editingPopovers.value);
            this.options?.hide();
        } catch (error) {
            this.documents.notify('fields', String(error));
        }
    }
    /** Explicit raw editing uses the same quiescence and field validation as the tray. */
    async openEditor(): Promise<void> {
        try {
            await this.documents.open(this.documents.activeId);
        } catch (error) {
            this.documents.notify('editor', String(error));
        }
    }
    /** Report domain failures while preserving the current object and input owner. */
    async measurement(value: DrawingMeasurements, unit?: 'meters' | 'miles'): Promise<void> {
        try {
            if (!(await this.documents.leaveEditor(true))) return;
            await this.tools.configureMeasurements(value, unit);
        } catch (error) {
            this.documents.notify('measurements', String(error));
        }
    }
    /** Checkbox choices remain configured while the master display toggle is off. */
    measurementOption(key: keyof DrawingMeasurements, checked: boolean): void {
        void this.measurement({[key]: checked});
    }
    /** Store physical marker distance; changing units only changes its displayed number. */
    interval(event: Event): void {
        void this.measurement({
            intervalMeters:
                +(event.target as HTMLInputElement).value *
                (this.tools.measurementUnit === 'miles' ? 1609.344 : 1)
        });
    }
    /** Context actions keep errors in the same notification owner as object edits. */
    async context(action: 'new' | 'clear' | 'undo'): Promise<void> {
        try {
            if (action === 'new') await this.tools.newDrawing();
            else if (action === 'clear') await this.tools.clear();
            else this.tools.backspace();
        } catch (error) {
            this.documents.notify('tool', String(error));
        }
    }
    /** Report failed tool transitions without an unhandled event promise. */
    async select(mode: DrawingTool): Promise<void> {
        try {
            await this.tools.select(mode);
        } catch (error) {
            this.documents.notify('tool', String(error));
        }
    }
    /** Snap is independent of the held Shift angle constraint. */
    snap(): void {
        this.tools.snapGeometry = !this.tools.snapGeometry;
        this.tools.changed.next();
    }
    /** Hiding the tray preserves its workspace and editing target. */
    toggleTray(): void {
        this.documents.trayVisible = !this.documents.trayVisible;
        this.tools.highlight('');
        this.documents.changed.next();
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
        else this.documents.notify('color', 'Enter a six-digit color such as #2266cc.');
    }
    /** Read-only selection enters editing through the same helper path as Enter. */
    async editSelection(): Promise<void> {
        try {
            await this.tools.openSelectedHelpers();
        } catch (error) {
            this.documents.notify('tool', String(error));
        }
    }
    async editHeight(event: Event): Promise<void> {
        try {
            if (this.tools.editing) {
                await this.tools.openSelectedHelpers(true);
                return;
            }
            this.tools.beginHeightEdit();
            this.heightDelta = 0;
            this.openPanel('height', event);
        } catch (error) {
            this.documents.notify('height', String(error));
        }
    }
    height(value: number, delta = false): void {
        if (!Number.isFinite(value)) return;
        this.tools.previewHeight(delta ? (this.tools.heightEdit?.original[2] ?? 0) + value : value);
    }
    async applyHeight(): Promise<void> {
        try {
            await this.tools.applyHeightEdit();
            this.options?.hide();
        } catch (error) {
            this.documents.notify('height', String(error));
        }
    }
    moveHeightVertex(): void {
        this.tools.cancelHeightEdit();
        this.tools.placeSelectedVertex();
        this.panel = 'menu';
        this.options?.hide();
    }
    async surfaceTriangles(): Promise<void> {
        try {
            if (!(await this.documents.leaveEditor(true))) return;
            await this.tools.toggleSurfaceTriangles();
        } catch (error) {
            this.documents.notify('surface', String(error));
        }
    }
    /** Return focus from the options popover to its invoking control. */
    focusOptions(): void {
        if (this.observedOptions) this.observer?.unobserve(this.observedOptions);
        this.observedOptions = undefined;
        if (this.panel === 'height') this.tools.cancelHeightEdit();
        if (this.popupTrigger?.isConnected) this.popupTrigger.focus();
    }
    /** Move keyboard focus into the requested settings without leaving it on a removed menu item. */
    focusPanel(): void {
        this.observedOptions = this.options?.container ?? undefined;
        if (this.observedOptions) this.observer?.observe(this.observedOptions);
        this.fitOptions();
        this.options?.container
            ?.querySelector<HTMLElement>('[role="menu"],button:not([disabled]),input:not([disabled])')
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
        const minY = (area?.top ?? 40) + gap,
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
    /** One animation frame batches owner-view resize and toolbar content changes. */
    private scheduleLayout(): void {
        if (this.frame === undefined)
            this.frame = requestAnimationFrame(() => {
                this.frame = undefined;
                this.keepInViewport();
                this.fitOptions();
            });
    }
    /** Reset the persistent dock preference. */
    snapTopRight(): void {
        this.tools.state.toolbarPosition.next(null);
        this.keepInViewport();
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
        this.place(position.left, position.top);
        const bounds = this.bounds();
        this.docking =
            !!this.position &&
            !!this.element &&
            Math.abs(this.position.left + this.dockWidth - bounds.right + 8) < 28 &&
            Math.abs(this.position.top - bounds.top - 8) < 28;
    }
    /** Releasing near the owning view's corner activates the top-right dock. */
    endDrag(event?: PointerEvent): void {
        if (!this.dragController.finish(event)) return;
        const bounds = this.bounds();
        const docked =
            this.position &&
            this.element &&
            Math.abs(this.position.left + this.dockWidth - bounds.right + 8) < 28 &&
            Math.abs(this.position.top - bounds.top - 8) < 28;
        this.docking = false;
        this.tools.state.toolbarPosition.next(docked ? null : this.position);
        this.keepInViewport();
    }
    /** Moving the grip is available to keyboard users too. */
    moveWithKeyboard(event: KeyboardEvent): void {
        if (!this.element || !event.altKey || !event.key.startsWith('Arrow')) return;
        event.preventDefault();
        event.stopPropagation();
        const bounds = this.element.getBoundingClientRect(),
            step = event.shiftKey ? 40 : 10;
        this.place(
            bounds.left + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0),
            bounds.top + (event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0)
        );
        this.tools.state.toolbarPosition.next(this.position);
    }
    /** Roving focus follows toolbar convention and leaves typing to contextual inputs. */
    navigate(event: KeyboardEvent): void {
        if (
            event.defaultPrevented ||
            event.altKey ||
            !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
        )
            return;
        const controls = Array.from(
            this.element!.querySelectorAll<HTMLElement>(
                '.tool-strip button:not(:disabled),.tool-strip input:not(:disabled)'
            )
        );
        const index = controls.indexOf(event.target as HTMLElement);
        if (index < 0) return;
        const next =
            event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? controls.length - 1
                  : (index + (event.key === 'ArrowLeft' ? -1 : 1) + controls.length) % controls.length;
        event.preventDefault();
        event.stopPropagation();
        controls[next]?.focus();
    }
    /** Keep exactly one toolbar tab stop, including its picker and movable grip. */
    trackFocus(event: FocusEvent): void {
        const key = (event.target as HTMLElement).dataset['focus'];
        if (key) this.focusKey = key;
    }

    get toolbarWidth(): number {
        return this.element?.offsetWidth ?? 0;
    }
    get dockWidth(): number {
        return this.element?.parentElement?.offsetWidth ?? this.element?.offsetWidth ?? 0;
    }
    /** Dock three toolbar em from the rightmost map edge, independently of map focus. */
    private bounds(): {left: number; top: number; right: number; bottom: number} {
        const view = this.layout.mapAreaBounds?.();
        const inset = 3 * parseFloat(getComputedStyle(this.element ?? document.documentElement).fontSize);
        const left = Math.max(0, view?.left ?? 0),
            edge = Math.min(window.innerWidth, view?.right ?? window.innerWidth);
        const right =
            Math.max(left + 160, edge - Math.min(inset, Math.max(8, edge - left - this.dockWidth - 8))) + 8;
        return {
            left,
            top: Math.max(40, view?.top ?? 40),
            right: Math.min(edge, right),
            bottom: Math.min(window.innerHeight, view?.bottom ?? window.innerHeight) - 48
        };
    }
    /** Resizing or changing split-view layouts preserves reachability. */
    @HostListener('window:resize') keepInViewport(): void {
        if (!this.element || this.dragController.active) return;
        const bounds = this.bounds();
        const saved = this.tools.state.toolbarPosition.value;
        this.place(saved?.left ?? bounds.right - this.dockWidth - 8, saved?.top ?? bounds.top + 8);
    }
    /** Size the separate tray within the space below the compact toolbar. */
    private place(left: number, top: number): void {
        if (!this.element) return;
        const bounds = this.bounds();
        this.availableWidth = Math.max(160, bounds.right - bounds.left - 16);
        if (
            this.compact &&
            !this.visibleModes.some(item => item.id === this.focusKey) &&
            this.modes.some(item => item.id === this.focusKey)
        )
            this.focusKey = 'select';
        this.position = {
            left: Math.max(bounds.left + 8, Math.min(left, bounds.right - this.dockWidth - 8)),
            top: Math.max(bounds.top + 8, Math.min(top, bounds.bottom - this.element.offsetHeight - 48))
        };
        this.trayHeight = Math.max(80, bounds.bottom - this.position.top - this.element.offsetHeight - 16);
        this.cdr.markForCheck();
    }
    /** Retire pointer, observer and frame lifetimes on teardown. */
    ngOnDestroy(): void {
        this.endDrag();
        this.observer?.disconnect();
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.subscription.unsubscribe();
    }
}
