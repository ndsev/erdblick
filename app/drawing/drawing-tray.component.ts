import {AppResizeController} from '../layout/app-resize.controller';
import type {AppDialogResizeHandle} from '../layout/app-dialog-resize.util';
import {ChangeDetectorRef, Component, ElementRef, Input, OnDestroy, ViewChild} from '@angular/core';
import {Subscription} from 'rxjs';
import {DrawingDocumentsService} from './drawing-documents.service';
import {DrawingToolsService} from './drawing-tools.service';
import {DrawingRow, UNTITLED_DRAWING} from './drawing.model';
import {drawingMeasurementFamily, effectiveDrawingMeasurements} from './drawing-measurements.util';

/** One windowed list contains the active document; the GeoJSON Editor owns full source editing. */
@Component({
    selector: 'drawing-tray',
    standalone: false,
    template: `
        <section
            class="objects-tray"
            aria-label="Objects tray"
            data-testid="drawing-objects-tray"
            #tray
            [style.width.px]="width"
            [style.height.px]="collapsed ? null : tools.state.traySize.value.height"
            [class.collapsed]="collapsed"
        >
            <header>
                <button
                    pButton
                    type="button"
                    [text]="true"
                    [attr.aria-expanded]="!collapsed"
                    aria-label="Toggle Objects tray"
                    (click)="toggle()"
                >
                    <i [class]="collapsed ? 'pi pi-chevron-right' : 'pi pi-chevron-down'"></i>
                </button>
                <div class="tray-title">
                    @if (titleDraft; as draft) {
                        <input
                            #titleInput
                            pInputText
                            aria-label="Document name"
                            maxlength="256"
                            [(ngModel)]="draft.value"
                            (keydown)="titleKey($event)"
                            (blur)="finishTitle()"
                        />
                    } @else {
                        <strong data-testid="drawing-document-title" [title]="documentName">{{documentName}}</strong>
                        <button
                            #renameButton
                            pButton
                            type="button"
                            [text]="true"
                            icon="pi pi-pencil"
                            aria-label="Rename document"
                            pTooltip="Rename document"
                            [disabled]="!documents.activeDocument || !!documents.workspaceBusy"
                            (click)="renameDocument()"
                        ></button>
                        <small [attr.aria-label]="objectCount + ' objects'">{{objectCount}}</small>
                    }
                </div>
                <button
                    pButton
                    type="button"
                    [text]="true"
                    icon="pi pi-search"
                    aria-label="Find drawing objects"
                    [attr.aria-expanded]="filterVisible"
                    (click)="toggleFilter()"
                ></button>
                <button
                    pButton
                    type="button"
                    [text]="true"
                    icon="pi pi-undo"
                    aria-label="Undo drawing edit"
                    [disabled]="!documents.canHistory('undo')"
                    (click)="history('undo')"
                ></button>
                <button
                    pButton
                    type="button"
                    [text]="true"
                    aria-label="Redo drawing edit"
                    [disabled]="!documents.canHistory('redo')"
                    (click)="history('redo')"
                >
                    <i class="pi pi-undo" style="transform:scaleX(-1)" aria-hidden="true"></i>
                </button>
                <button
                    pButton
                    type="button"
                    [text]="true"
                    icon="pi pi-save"
                    aria-label="Save document"
                    [disabled]="!!documents.workspaceBusy || !documents.activeId"
                    (click)="save()"
                ></button>
            </header>
            @if (!collapsed) {
                <div class="tray-body">
                    @if (filterVisible) {
                        <div class="tray-add">
                            <input
                                pInputText
                                aria-label="Find drawing objects by name or type"
                                placeholder="Find by name or geometry type"
                                [value]="query"
                                (input)="filter($any($event.target).value)"
                                style="width:100%"
                            />
                            <small>{{searchStatus}}</small>
                        </div>
                    }
                    <div
                        #viewport
                        class="tray-viewport"
                        role="grid"
                        aria-label="Drawing objects"
                        [attr.aria-rowcount]="totalRows"
                        [attr.aria-activedescendant]="focusedKey || null"
                        tabindex="0"
                        (scroll)="windowRows()"
                        (keydown)="navigate($event)"
                    >
                        <div [style.height.px]="totalRows * rowHeight" class="tray-spacer" role="rowgroup">
                            @for (item of visible; track item.key) {
                                <div
                                    [id]="item.key"
                                    class="tray-row"
                                    [class.selected]="selected(item)"
                                    [class.focused]="focusedKey === item.key"
                                    [style.top.px]="item.index * rowHeight"
                                    role="row"
                                    [attr.aria-rowindex]="item.index + 1"
                                    [attr.aria-selected]="selected(item)"
                                    (mouseenter)="hover(item)"
                                    (mouseleave)="tools.highlight('')"
                                >
                                    <div role="gridcell" style="display:contents">
                                        @if (renaming?.key === item.key) {
                                            <input
                                                pInputText
                                                class="row-name-input"
                                                aria-label="Object name"
                                                [value]="renaming!.value"
                                                [disabled]="renaming!.busy"
                                                (input)="renaming!.value=$any($event.target).value"
                                                (blur)="commitName()"
                                                (keydown)="nameKey($event)"
                                            />
                                        } @else {
                                            <button
                                                type="button"
                                                class="row-main"
                                                title="Double-click or F2 to rename"
                                                (click)="choose(item)"
                                                (dblclick)="rename(item)"
                                            >
                                                <i [class]="icon(item.row)" aria-hidden="true"></i>
                                                <span>{{item.row.description || item.row.geometryType || 'Empty geometry'}}</span>
                                            </button>
                                        }
                                        <button
                                            type="button"
                                            aria-label="Center object"
                                            title="Center object"
                                            (click)="center(item)"
                                        >
                                            <span class="material-symbols-outlined" aria-hidden="true">center_focus_strong</span>
                                        </button>
                                        <button
                                            type="button"
                                            [disabled]="busy(item.mapId)"
                                            [attr.aria-label]="item.row.visible === false ? 'Show object' : 'Hide object'"
                                            (click)="visibility(item)"
                                        >
                                            <i
                                                [class]="item.row.visible === false ? 'pi pi-eye-slash' : 'pi pi-eye'"
                                            ></i>
                                        </button>
                                        <button
                                            type="button"
                                            [disabled]="busy(item.mapId) || !measurementFamily(item.row)"
                                            [attr.aria-pressed]="measurementsShown(item.row)"
                                            [class.measurements-on]="measurementsShown(item.row)"
                                            [attr.aria-label]="measurementsShown(item.row) ? 'Hide object measurements' : 'Show object measurements'"
                                            title="Object measurements"
                                            (click)="toggleMeasurements(item)"
                                        >
                                            <span class="material-symbols-outlined" aria-hidden="true">straighten</span>
                                        </button>
                                        <button
                                            type="button"
                                            [disabled]="busy(item.mapId)"
                                            aria-label="Edit object in map"
                                            (click)="edit(item)"
                                        >
                                            <i class="pi pi-pencil"></i>
                                        </button>
                                        <button
                                            type="button"
                                            [disabled]="busy(item.mapId)"
                                            aria-label="Delete object"
                                            (click)="remove(item)"
                                        >
                                            <i class="pi pi-trash"></i>
                                        </button>
                                    </div>
                                </div>
                            }
                        </div>
                        @if (!objectCount) {
                            <p class="tray-add">Choose a drawing tool to begin.</p>
                        }
                    </div>
                </div>
                <footer>
                    <button
                        type="button"
                        aria-label="Resize Objects tray"
                        (click)="sizeOptions.toggle($event)"
                        (keydown)="resize($event)"
                        title="Size presets · Arrow keys resize"
                    >↔ ↕</button>
                </footer>
            }
            @if (!collapsed) {
                @for (corner of resizeCorners; track corner) {
                    <div
                        class="app-resize-handle"
                        [class.app-resize-handle-sw]="corner==='sw'"
                        [class.app-resize-handle-se]="corner==='se'"
                        [attr.data-resize-corner]="corner"
                        aria-hidden="true"
                        (pointerdown)="beginResize($event,corner,tray)"
                        (pointermove)="moveResize($event,tray)"
                        (pointerup)="endResize($event,tray)"
                        (pointercancel)="endResize($event,tray)"
                        (lostpointercapture)="endResize($event,tray)"
                    ></div>
                }
            }
        </section>
        <p-popover #sizeOptions appendTo="body" [baseZIndex]="30000">
            <div (keydown.escape)="$event.stopPropagation();sizeOptions.hide()">
                <button
                    pButton
                    type="button"
                    [text]="true"
                    (click)="tools.state.traySize.next({width:320,height:260});sizeOptions.hide()"
                >Compact tray</button>
                <button
                    pButton
                    type="button"
                    [text]="true"
                    (click)="tools.state.traySize.next({width:480,height:480});sizeOptions.hide()"
                >Large tray</button>
            </div>
        </p-popover>
    `
})
export class DrawingTrayComponent implements OnDestroy {
    @Input() collapsed = false;
    @Input() minimumWidth = 0;
    @Input() availableWidth = 1600;
    get width(): number {
        return Math.min(
            this.availableWidth,
            Math.max(this.minimumWidth, this.tools.state.traySize.value.width)
        );
    }
    @ViewChild('titleInput') private titleInput?: ElementRef<HTMLInputElement>;
    @ViewChild('renameButton') private renameButton?: ElementRef<HTMLButtonElement>;
    titleDraft?: {mapId: string; value: string};

    get documentName(): string {
        return this.documents.activeDocument?.name ?? UNTITLED_DRAWING;
    }

    renameDocument(): void {
        const doc = this.documents.activeDocument;
        if (!doc) return;
        this.titleDraft = {mapId: doc.mapId, value: doc.name};
        this.cdr.detectChanges();
        this.titleInput?.nativeElement.focus();
        this.titleInput?.nativeElement.select();
    }

    titleKey(event: KeyboardEvent): void {
        if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
        event.stopPropagation();
        event.preventDefault();
        this.finishTitle(event.key === 'Escape');
        this.cdr.detectChanges();
        this.renameButton?.nativeElement.focus();
    }

    finishTitle(cancel = false): void {
        const draft = this.titleDraft;
        this.titleDraft = undefined;
        const doc = this.documents.activeDocument;
        if (cancel || !doc || draft?.mapId !== doc.mapId) return;
        const name = draft.value.trim();
        if (!name || name === doc.name) return;
        try {
            this.documents.rename(doc, name);
        } catch (error) {
            this.documents.notify('rename', String(error));
        }
    }

    viewport?: ElementRef<HTMLElement>;
    /** A collapsed or previously hidden tray may attach after the map selection event. */
    @ViewChild('viewport') set viewportElement(value: ElementRef<HTMLElement> | undefined) {
        this.viewport = value;
        if (value)
            queueMicrotask(() => {
                void this.revealSelection();
            });
    }
    readonly rowHeight = 36;
    visible: TrayRow[] = [];
    focusedKey = '';
    renaming?: {
        key: string;
        mapId: string;
        id: string;
        revision: number;
        value: string;
        initial: string;
        busy: boolean;
    };
    filterVisible = false;
    query = '';
    searchStatus = '';
    private matches: TrayRow[] = [];
    private searchRevision = '';
    private filterTimer?: ReturnType<typeof setTimeout>;
    private serial = 0;
    private signature = '';
    private revealed?: DrawingDocumentsService['trayReveal'];
    private revealing?: DrawingDocumentsService['trayReveal'];
    private destroyed = false;
    private readonly subscription: Subscription;
    /**
     * On document changes, invalidate only the visible row window to keep work bounded for large
     * catalogs.
     */
    constructor(
        public readonly documents: DrawingDocumentsService,
        public readonly tools: DrawingToolsService,
        private readonly cdr: ChangeDetectorRef
    ) {
        this.subscription = documents.changed.subscribe(() => {
            if (this.titleDraft && this.titleDraft.mapId !== documents.activeId) this.titleDraft = undefined;
            if (this.renaming && this.renaming.mapId !== documents.activeId) this.renaming = undefined;
            const key =
                documents.activeId +
                ':' +
                documents.sources.sources.get(documents.activeId)?.summary.revision;
            if (key !== this.signature) {
                this.signature = key;
                void this.windowRows();
            }
            void this.revealSelection();
            this.cdr.markForCheck();
        });
        queueMicrotask(() => void this.windowRows());
    }
    /** Locate a picked object through its native ordinal, then load only its visible window. */
    private async revealSelection(): Promise<void> {
        const request = this.documents.trayReveal,
            viewport = this.viewport?.nativeElement;
        if (
            !request ||
            request === this.revealed ||
            request === this.revealing ||
            !viewport ||
            this.destroyed
        )
            return;
        this.revealing = request;
        try {
            const branch = await this.documents.sources.branch(request.mapId, {
                id: request.objectId,
                count: 1
            });
            if (
                this.destroyed ||
                this.documents.trayReveal !== request ||
                this.viewport?.nativeElement !== viewport ||
                !branch.row
            )
                return;
            const index = branch.row.ordinal - 1;
            // A map pick is explicit: a stale filter must not conceal its selected row.
            clearTimeout(this.filterTimer);
            this.query = '';
            this.searchRevision = '';
            this.searchStatus = '';
            this.focusedKey = `tray-${request.mapId}-${request.objectId}`;
            this.cdr.detectChanges();
            const top = index * this.rowHeight;
            if (top < viewport.scrollTop) viewport.scrollTop = top;
            else if (top + this.rowHeight > viewport.scrollTop + viewport.clientHeight)
                viewport.scrollTop = top + this.rowHeight - viewport.clientHeight;
            await this.windowRows();
            this.revealed = request;
        } catch (error) {
            if (!this.destroyed && this.documents.trayReveal === request)
                this.documents.notify('tray-selection', String(error));
        } finally {
            if (this.revealing === request) this.revealing = undefined;
        }
    }
    get objectCount(): number {
        return this.documents.sources.sources.get(this.documents.activeId)?.summary.rowCount ?? 0;
    }
    get totalRows(): number {
        return this.query.trim() ? this.matches.length : this.objectCount;
    }
    /** Search is optional and does not retain an unbounded second copy of the object catalog. */
    toggleFilter(): void {
        this.filterVisible = !this.filterVisible;
        if (!this.filterVisible) this.filter('');
    }
    /** Debounce input and invalidate older native pages before reading a new query. */
    filter(query: string): void {
        this.query = query;
        this.searchRevision = '';
        ++this.serial;
        clearTimeout(this.filterTimer);
        if (this.viewport) this.viewport.nativeElement.scrollTop = 0;
        this.filterTimer = setTimeout(() => void this.windowRows(), 180);
    }
    /** Bound search to 100 matches and 10,000 inspected rows, with an explicit qualification. */
    private async search(serial: number): Promise<void> {
        const query = this.query.trim().toLocaleLowerCase(),
            output: TrayRow[] = [];
        let scanned = 0,
            matches = 0;
        this.searchStatus = 'Searching…';
        const doc = this.documents.activeDocument;
        if (doc) {
            const count = this.documents.sources.sources.get(doc.mapId)?.summary.rowCount ?? 0;
            for (let offset = 0; offset < count && scanned < 10000 && matches < 100; offset += 100) {
                const rows = await this.documents.sources.rows(doc.mapId, offset, 100);
                if (serial !== this.serial) return;
                for (const row of rows) {
                    ++scanned;
                    if (
                        !`${doc.name} ${row.description} ${row.geometryType}`
                            .toLocaleLowerCase()
                            .includes(query)
                    )
                        continue;
                    output.push({
                        key: 'tray-' + doc.mapId + '-' + row.id,
                        index: output.length,
                        mapId: doc.mapId,
                        name: doc.name,
                        row
                    });
                    if (++matches === 100) break;
                }
            }
        }
        if (serial !== this.serial) return;
        this.matches = output;
        this.searchRevision = this.signature + query;
        this.searchStatus =
            `${matches} matches` +
            (matches === 100
                ? ' · first 100 shown'
                : scanned < this.objectCount
                  ? ' · searched the first 10,000 objects'
                  : '');
    }
    /** Read only rows intersecting the viewport, with a small overscan on either side. */
    async windowRows(): Promise<void> {
        const serial = ++this.serial,
            element = this.viewport?.nativeElement;
        if (this.query.trim()) {
            try {
                if (this.searchRevision !== this.signature + this.query.trim().toLocaleLowerCase())
                    await this.search(serial);
            } catch (error) {
                this.documents.notify('tray', String(error));
            }
            if (serial !== this.serial) return;
            const start = Math.max(0, Math.floor((element?.scrollTop ?? 0) / this.rowHeight) - 4);
            this.visible = this.matches.slice(
                start,
                start + Math.ceil((element?.clientHeight || 320) / this.rowHeight) + 8
            );
            this.cdr.markForCheck();
            return;
        }
        const start = Math.max(0, Math.floor((element?.scrollTop ?? 0) / this.rowHeight) - 4),
            end = Math.min(
                this.totalRows,
                start + Math.ceil((element?.clientHeight || 320) / this.rowHeight) + 8
            );
        const output: TrayRow[] = [],
            doc = this.documents.activeDocument;
        if (doc && end > start)
            try {
                const rows = await this.documents.sources.rows(doc.mapId, start, Math.min(end - start, 100));
                for (let i = 0; i < rows.length; ++i)
                    output.push({
                        key: 'tray-' + doc.mapId + '-' + rows[i].id,
                        index: start + i,
                        mapId: doc.mapId,
                        name: doc.name,
                        row: rows[i]
                    });
            } catch (error) {
                this.documents.notify('tray', String(error));
            }
        if (serial !== this.serial) return;
        this.visible = output;
        this.cdr.markForCheck();
    }
    /** Collapse releases hover while preserving the active document and selection. */
    toggle(): void {
        this.collapsed = !this.collapsed;
        this.tools.state.trayCollapsed.next(this.collapsed);
        this.tools.highlight('');
        if (!this.collapsed) queueMicrotask(() => void this.windowRows());
    }
    /** Geometry type has an icon while object text remains its accessible name. */
    icon(row: DrawingRow): string {
        return row.kind === 'annotation'
            ? 'pi pi-comment'
            : row.geometryType.includes('Polygon')
              ? 'pi pi-stop'
              : row.geometryType.includes('Line')
                ? 'pi pi-minus'
                : 'pi pi-map-marker';
    }
    selected(item: TrayRow): boolean {
        const target = this.documents.selection.primary;
        return target?.mapId === item.mapId && target?.objectId === item.row.id;
    }
    busy(mapId: string): boolean {
        const doc = this.documents.documents.get(mapId);
        return !doc || doc.busy || doc.saving || !!doc.error || !!this.documents.workspaceBusy;
    }
    /** Hover does not select, edit or change the history target. */
    hover(item: TrayRow): void {
        this.tools.highlight(item.mapId, item.row?.visible === false ? undefined : item.row?.id);
    }
    /** Deliberately change the editing target through the one document owner. */
    async choose(item: TrayRow): Promise<boolean> {
        this.focusedKey = item.key;
        try {
            if (!(await this.documents.leaveEditor(true))) return false;
            await this.documents.selectTarget({
                mapId: item.mapId,
                objectId: item.row.id,
                kind: 'object',
                path: ''
            });
            await this.tools.openSelectedHelpers();
            return true;
        } catch (error) {
            this.documents.notify('tray', String(error));
            return false;
        }
    }
    /** The pen uses the same selection and helper transition as the row. */
    async edit(item: TrayRow): Promise<void> {
        await this.choose(item);
    }
    /** Object deletion is reversible through the shared undo command. */
    async remove(item: TrayRow): Promise<void> {
        if (!item.row) return;
        const focus = this.viewport?.nativeElement.ownerDocument.activeElement;
        this.tools.highlight('');
        try {
            if (!(await this.choose(item))) return;
            await this.documents.objectEdit(this.documents.documents.get(item.mapId)!, [
                {type: 'delete', id: item.row.id}
            ]);
            await this.restoreRowFocus(item.index, focus);
        } catch (error) {
            this.documents.notify('tray', String(error));
        }
    }
    /** Visibility belongs to the source object and participates in history. */
    async visibility(item: TrayRow): Promise<void> {
        if (!item.row) return;
        try {
            if (!(await this.documents.leaveEditor(true))) return;
            await this.documents.objectEdit(this.documents.documents.get(item.mapId)!, [
                {type: 'visibility', id: item.row.id, visible: item.row.visible === false}
            ]);
        } catch (error) {
            this.documents.notify('tray', String(error));
        }
    }
    /** Row metadata supplies toggle state without loading every object's geometry or changing defaults. */
    measurementFamily(row: DrawingRow) {
        return drawingMeasurementFamily(row.kind, row.geometryType);
    }
    measurementsShown(row: DrawingRow): boolean {
        return !!effectiveDrawingMeasurements(row.measurements ?? {}, this.measurementFamily(row)).enabled;
    }
    async toggleMeasurements(item: TrayRow): Promise<void> {
        const family = this.measurementFamily(item.row);
        if (!family || !(await this.documents.leaveEditor(true))) return;
        const revision = this.documents.sources.sources.get(item.mapId)?.summary.revision;
        if (revision === undefined) return;
        try {
            await this.documents.measurementEdit(
                item.mapId,
                item.row.id,
                {enabled: !this.measurementsShown(item.row)},
                revision
            );
        } catch (error) {
            this.documents.notify('measurements', String(error));
        }
    }
    /** Inline naming uses the shared name property and keeps descriptions/annotation text intact. */
    async rename(item: TrayRow): Promise<void> {
        if (this.busy(item.mapId) || this.renaming?.busy || !(await this.documents.leaveEditor(true))) return;
        this.renaming = {
            key: item.key,
            mapId: item.mapId,
            id: item.row.id,
            revision: this.documents.sources.sources.get(item.mapId)!.summary.revision,
            value: item.row.description,
            initial: item.row.description,
            busy: false
        };
        this.cdr.detectChanges();
        const field = this.viewport?.nativeElement.querySelector<HTMLInputElement>('.row-name-input');
        field?.focus();
        field?.select();
    }
    nameKey(event: KeyboardEvent): void {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            (event.target as HTMLInputElement).blur();
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            const key = this.renaming?.key;
            this.renaming = undefined;
            this.focusRow(key);
        }
    }
    async commitName(): Promise<void> {
        const draft = this.renaming;
        if (!draft || draft.busy) return;
        if (draft.value === draft.initial) {
            this.renaming = undefined;
            this.focusRow(draft.key);
            return;
        }
        draft.busy = true;
        try {
            const doc = this.documents.documents.get(draft.mapId);
            if (!doc) throw new Error('Drawing no longer exists.');
            await this.documents.objectEdit(
                doc,
                [{type: 'set', id: draft.id, path: '/properties/name', value: draft.value.trim()}],
                draft.revision
            );
            if (this.renaming === draft) {
                this.renaming = undefined;
                this.focusRow(draft.key);
            }
        } catch (error) {
            this.documents.notify('rename-object', String(error));
        } finally {
            draft.busy = false;
            this.cdr.markForCheck();
        }
    }
    private focusRow(key?: string): void {
        this.cdr.detectChanges();
        if (
            key &&
            (document.activeElement?.closest('.drawing-dock') || document.activeElement === document.body)
        )
            this.viewport?.nativeElement.querySelector<HTMLButtonElement>(`[id="${key}"] .row-main`)?.focus();
    }
    /** Center through the helper/MCP fit action while preserving object selection. */
    async center(item: TrayRow): Promise<void> {
        try {
            await this.tools.fitObject(item.mapId, item.row.id);
        } catch (error) {
            this.documents.notify('center', String(error));
        }
    }
    /** Keep keyboard focus on a surviving row without stealing focus from a subsequent user action. */
    private async restoreRowFocus(index: number, previous: Element | null | undefined): Promise<void> {
        const viewport = this.viewport?.nativeElement;
        if (!viewport) return;
        await this.windowRows();
        index = Math.max(0, Math.min(index, this.totalRows - 1));
        viewport.scrollTop = Math.min(
            viewport.scrollTop,
            Math.max(0, this.totalRows * this.rowHeight - viewport.clientHeight)
        );
        if (index * this.rowHeight < viewport.scrollTop) viewport.scrollTop = index * this.rowHeight;
        await this.windowRows();
        this.focusedKey = this.visible.find(row => row.index === index)?.key ?? '';
        const current = viewport.ownerDocument.activeElement;
        if (current === previous || current === viewport.ownerDocument.body) viewport.focus();
        this.cdr.markForCheck();
    }
    /** Save the active document through the shared browser-save boundary. */
    async save(): Promise<void> {
        try {
            await this.documents.saveWorkspace();
        } catch (error) {
            this.documents.notify('save', String(error));
        }
    }
    /** Undo/redo uses the explicitly highlighted document. */
    async history(direction: 'undo' | 'redo'): Promise<void> {
        try {
            await this.documents.history(direction);
        } catch (error) {
            this.documents.notify('history', String(error));
        }
    }
    /** Persist only user-chosen dimensions, never source or viewport state. */
    readonly resizeCorners = ['sw', 'se'] as const;
    private readonly resizeController = new AppResizeController();
    beginResize(event: PointerEvent, corner: AppDialogResizeHandle, element: HTMLElement): void {
        this.resizeController.begin(
            event,
            event.currentTarget as HTMLElement,
            corner,
            element.getBoundingClientRect()
        );
    }
    moveResize(event: PointerEvent, element: HTMLElement): void {
        const view = this.tools.viewBounds;
        const bounds = this.resizeController.move(event, {
            viewportWidth: view?.right ?? innerWidth,
            viewportHeight: view?.bottom ?? innerHeight,
            minWidth: this.minimumWidth,
            minHeight: 160,
            maxWidth: this.availableWidth,
            maxHeight: 1200
        });
        if (!bounds) return;
        // The dock owns position. A right-aligned tray grows left without moving the toolbar.
        this.tools.state.traySize.next({
            width: Math.max(this.minimumWidth, Math.min(this.availableWidth, bounds.width)),
            height: bounds.height
        });
        void this.windowRows();
    }
    endResize(event: PointerEvent, element: HTMLElement): void {
        if (this.resizeController.finish(event)) this.saveSize(element);
    }
    saveSize(element: HTMLElement): void {
        if (!this.collapsed)
            this.tools.state.traySize.next({
                width: Math.max(this.minimumWidth, Math.min(this.availableWidth, element.offsetWidth)),
                height: Math.max(160, Math.min(1200, element.offsetHeight))
            });
        void this.windowRows();
    }
    /** Offer resizing without pointer precision. */
    resize(event: KeyboardEvent): void {
        if (!event.key.startsWith('Arrow')) return;
        event.preventDefault();
        event.stopPropagation();
        const size = this.tools.state.traySize.value;
        this.tools.state.traySize.next({
            width: Math.max(
                this.minimumWidth,
                Math.min(
                    this.availableWidth,
                    size.width + (event.key === 'ArrowRight' ? 20 : event.key === 'ArrowLeft' ? -20 : 0)
                )
            ),
            height: Math.max(
                160,
                Math.min(
                    1200,
                    size.height + (event.key === 'ArrowDown' ? 20 : event.key === 'ArrowUp' ? -20 : 0)
                )
            )
        });
        void this.windowRows();
    }
    /** Arrow navigation moves focus; Enter deliberately changes the selection. */
    async navigate(event: KeyboardEvent): Promise<void> {
        if (event.isComposing || (event.target as HTMLElement).closest('input,textarea')) return;
        if (event.key === 'F2') {
            const key = (event.target as HTMLElement).closest('.tray-row')?.id ?? this.focusedKey,
                item = this.visible.find(row => row.key === key);
            if (item) {
                event.preventDefault();
                event.stopPropagation();
                this.rename(item);
            }
            return;
        }
        if (event.target !== this.viewport?.nativeElement) return;
        const current = this.visible.find(row => row.key === this.focusedKey) ?? this.visible[0];
        if (!current) return;
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (!this.selected(current)) await this.choose(current);
            else await this.tools.openSelectedHelpers();
            return;
        }
        if (event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            await this.choose(current);
            return;
        }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const index = Math.max(
            0,
            Math.min(
                this.totalRows - 1,
                event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? this.totalRows - 1
                      : current.index + (event.key === 'ArrowDown' ? 1 : -1)
            )
        );
        const viewport = this.viewport!.nativeElement;
        if (index * this.rowHeight < viewport.scrollTop) viewport.scrollTop = index * this.rowHeight;
        else if ((index + 1) * this.rowHeight > viewport.scrollTop + viewport.clientHeight)
            viewport.scrollTop = (index + 1) * this.rowHeight - viewport.clientHeight;
        await this.windowRows();
        const next = this.visible.find(row => row.index === index);
        if (next) {
            this.focusedKey = next.key;
            this.hover(next);
            this.cdr.markForCheck();
        }
    }
    /** Retire outstanding pages and only this surface's hover. */
    ngOnDestroy(): void {
        this.resizeController.finish();
        this.destroyed = true;
        ++this.serial;
        clearTimeout(this.filterTimer);
        this.tools.highlight('');
        this.subscription.unsubscribe();
    }
}
/** Fixed-height virtual row; objects have stable document-relative indices. */
interface TrayRow {
    key: string;
    index: number;
    mapId: string;
    name: string;
    row: DrawingRow;
}
