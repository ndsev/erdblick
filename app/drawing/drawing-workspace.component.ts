import {drawingBlockedByModal, drawingSurface} from './drawing-focus.util';
import {ChangeDetectorRef, Component, HostListener, OnDestroy} from '@angular/core';
import {Subscription} from 'rxjs';
import {DrawingDocumentsService} from './drawing-documents.service';
import {DrawingToolsService} from './drawing-tools.service';
import {MapViewState} from '../mapview/mapview.state';

@Component({
    selector: 'drawing-workspace',
    standalone: false,
    template: `
        <app-dialog
            [visible]="documents.importVisible"
            [modal]="true"
            header="Import GeoJSON / coordinates file"
            [closable]="true"
            (visibleChange)="documents.importVisible = false"
            [closeOnEscape]="true"
        >
            <p>Choose GeoJSON (.geojson, .json) or UTF-8 coordinates (.txt, .csv, .coordinates).</p>
            <p>Coordinate rows: longitude latitude [height in cm] description. Coordinates are converted to GeoJSON for editing, browser storage, and export.</p>
            <p>Files and edits are kept in this browser and restored on reload. Use Export GeoJSON in the drawing menu or Export in the editor to download a separate copy.</p>
            <input
                type="file"
                multiple
                accept=".geojson,.json,.txt,.csv,.coordinates"
                (change)="choose($event)"
                aria-label="Choose drawing file"
            />
        </app-dialog>
        @if (documents.restoring) {
            <div class="drawing-storage-status" data-testid="drawing-storage-status" aria-live="polite">Restoring saved drawings…</div>
        }
        <app-dialog
            [visible]="!!documents.exportTarget"
            [modal]="true"
            header="Export GeoJSON"
            [closable]="true"
            [closeOnEscape]="true"
            (visibleChange)="!$event && documents.cancelExport()"
        >
            <form (submit)="exportDrawing($event)" class="drawing-save-form" data-testid="drawing-export-form">
                <label for="drawing-export-name">Filename</label>
                <input
                    pInputText
                    id="drawing-export-name"
                    name="filename"
                    [(ngModel)]="documents.exportName"
                    maxlength="256"
                    required
                    [disabled]="documents.exporting"
                />
                <div class="drawing-export-option">
                    <p-checkbox
                        inputId="drawing-export-complete"
                        name="completeGeometry"
                        [binary]="true"
                        [(ngModel)]="documents.exportCompleteGeometry"
                        [disabled]="documents.exporting"
                        [pt]="{input: {'aria-describedby': 'drawing-export-hint'}}"
                    />
                    <label for="drawing-export-complete">Include complete geodesic shapes</label>
                </div>
                <small id="drawing-export-hint">Leave unchecked for erdblick; enable for other GeoJSON apps.</small>
                <div class="drawing-dialog-actions">
                    <p-button
                        type="submit"
                        data-testid="drawing-export-confirm"
                        label="Export"
                        [loading]="documents.exporting"
                        [disabled]="documents.exporting || !documents.exportName.trim()"
                    />
                    <p-button label="Cancel" severity="secondary" (onClick)="documents.cancelExport()" />
                </div>
            </form>
        </app-dialog>
        <app-dialog
            [visible]="!!documents.dialog"
            [modal]="true"
            [header]="documents.saveDialog ? 'Save document' : 'Unsaved drawing'"
            [closable]="!documents.workspaceBusy"
            [closeOnEscape]="!documents.workspaceBusy"
            (visibleChange)="!$event && documents.cancelSave()"
        >
            @if (documents.saveDialog) {
                <form (submit)="save($event)" class="drawing-save-form">
                    <label for="drawing-save-name">Name</label>
                    <input
                        pInputText
                        id="drawing-save-name"
                        name="name"
                        [(ngModel)]="documents.saveName"
                        maxlength="256"
                        required
                        [disabled]="!!documents.workspaceBusy"
                    />
                    <p>Saved locally in this browser. Export downloads a separate GeoJSON copy.</p>
                    <div class="drawing-dialog-actions">
                        <p-button
                            type="submit"
                            data-testid="drawing-save-confirm"
                            label="Save"
                            [loading]="documents.workspaceBusy === 'saving'"
                            [disabled]="!documents.saveName.trim() || !!documents.workspaceBusy"
                        />
                        <p-button
                            label="Cancel"
                            severity="secondary"
                            [disabled]="!!documents.workspaceBusy"
                            (onClick)="documents.cancelSave()"
                        />
                    </div>
                </form>
            } @else {
                @if (documents.activeDocument?.pendingObject) {
                    <p>Keep drawing to finish the incomplete object, or discard your changes.</p>
                } @else {
                    <p>Save your changes, discard them, or continue drawing.</p>
                }
                <div class="drawing-dialog-actions">
                    <p-button label="Save" [disabled]="!!documents.workspaceBusy || !!documents.activeDocument?.pendingObject" (onClick)="saveAndClose()" />
                    <p-button
                        label="Discard"
                        severity="danger"
                        [loading]="documents.workspaceBusy === 'discarding'"
                        [disabled]="!!documents.workspaceBusy"
                        (onClick)="discard()"
                    />
                    <p-button
                        label="Keep drawing"
                        severity="secondary"
                        [disabled]="!!documents.workspaceBusy"
                        (onClick)="documents.cancelSave()"
                    />
                </div>
            }
        </app-dialog>
        <app-dialog
            [visible]="!!documents.deleteTarget"
            [modal]="true"
            header="Delete local document?"
            [closable]="!deleting"
            (visibleChange)="!$event && !deleting && cancelDelete()"
        >
            <p>Delete “{{documents.documents.get(documents.deleteTarget)?.name}}” and its browser copy? Export a copy first if you need to keep it.</p>
            <div class="drawing-dialog-actions">
                <p-button
                    label="Delete document"
                    severity="danger"
                    [loading]="deleting"
                    [disabled]="deleting"
                    (onClick)="deleteDocument()"
                />
                <p-button label="Cancel" severity="secondary" [disabled]="deleting" (onClick)="cancelDelete()" />
            </div>
        </app-dialog>
        <app-dialog
            [visible]="!!tools.toolChoice"
            [modal]="true"
            header="Unfinished drawing"
            [closeOnEscape]="false"
            [closable]="true"
            (visibleChange)="!$event && tools.toolChoice?.resolve('cancel')"
        >
            @if (tools.toolChoice; as choice) {
                <p>Resume the unfinished object or discard it to change tools.</p>
                <div class="drawing-dialog-actions">
                    <p-button [label]="'Resume ' + choice.previous" (onClick)="choice.resolve('resume')" />
                    <p-button [label]="'Discard unfinished object and use ' + choice.requested"
                              severity="danger" (onClick)="choice.resolve('discard')" />
                    <p-button label="Cancel" severity="secondary" (onClick)="choice.resolve('cancel')" />
                </div>
            }
        </app-dialog>
        <drawing-helpers />
    `
})
/** Full-UI file import, drag/drop, and floating measurement surfaces. */
export class DrawingWorkspaceComponent implements OnDestroy {
    private readonly subscriptions = new Subscription();
    private historyView?: string;
    /** Subscribe explicitly for zoneless async worker and file-picker updates. */
    constructor(
        public readonly documents: DrawingDocumentsService,
        public readonly tools: DrawingToolsService,
        private readonly views: MapViewState,
        cdr: ChangeDetectorRef
    ) {
        this.subscriptions.add(documents.changed.subscribe(() => cdr.markForCheck()));
        this.subscriptions.add(tools.changed.subscribe(() => {
            if (!tools.workspaceOpen || this.historyView !== tools.viewId) this.historyView = undefined;
            cdr.markForCheck();
        }));
    }
    deleting = false;
    /** Keep native form submission inside the captured export dialog. */
    exportDrawing(event: Event): void {
        event.preventDefault();
        void this.documents.confirmExport();
    }
    /** Save the captured form target; close only after a successful durable commit. */
    async save(event?: Event): Promise<void> {
        event?.preventDefault();
        try {
            const close = this.documents.closeAfterSave;
            if (await this.documents.confirmSave()) {
                this.documents.closeAfterSave = false;
                if (close) await this.tools.close();
            }
        } catch (error) {
            this.documents.notify('save', error);
        }
    }
    /** Existing documents save in place; only unnamed work needs the naming form. */
    async saveAndClose(): Promise<void> {
        const close = !this.documents.switchingDocument;
        this.documents.closeAfterSave = close;
        try {
            if (await this.documents.saveWorkspace() && close) {
                this.documents.closeAfterSave = false;
                await this.tools.close();
            }
        } catch (error) {
            this.documents.notify('save', error);
        }
    }
    /** A failed discard leaves the modal and remaining work available for recovery. */
    async discard(): Promise<void> {
        try {
            const close = !this.documents.switchingDocument;
            if (await this.documents.discardCurrent() && close) await this.tools.close();
        } catch (error) {
            this.documents.notify('discard', error);
        }
    }
    /** Dismiss only this document's managed delete confirmation. */
    cancelDelete(): void {
        this.documents.deleteTarget = '';
        this.documents.changed.next();
    }
    /** Capture the confirmed identity so subsequent selection cannot change the delete target. */
    async deleteDocument(): Promise<void> {
        if (this.deleting) return;
        this.deleting = true;
        const id = this.documents.deleteTarget;
        try {
            await this.documents.remove(id, false);
            if (!this.documents.documents.has(id)) this.cancelDelete();
        } finally {
            this.deleting = false;
            this.documents.changed.next();
        }
    }

    /** Import only selected local bytes, never URLs or HTML drag payloads. */
    async choose(event: Event): Promise<void> {
        const input = event.target as HTMLInputElement,
            files = Array.from(input.files ?? []);
        input.value = '';
        for (const file of files) await this.documents.importFile(file);
    }
    /** Prevent browser file navigation only for actual file drags. */
    @HostListener('window:dragover', ['$event']) dragOver(event: DragEvent): void {
        if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
        }
    }
    /** Each dropped file is an independent local document; only the last opened document keeps an editor. */
    @HostListener('window:drop', ['$event']) async drop(event: DragEvent): Promise<void> {
        if (!event.dataTransfer?.files.length) return;
        event.preventDefault();
        for (const file of Array.from(event.dataTransfer.files)) await this.documents.importFile(file);
    }
    /** Firefox can leave body focused after a button click; retain only the last drawing interaction. */
    @HostListener('document:pointerdown', ['$event'])
    @HostListener('document:focusin', ['$event'])
    trackHistoryFocus(event: Event): void {
        const target = event.target as HTMLElement | null;
        this.historyView = this.ownsFocusedView && (drawingSurface(target) || target?.tagName === 'CANVAS')
            ? this.tools.viewId : undefined;
    }
    private get ownsFocusedView(): boolean {
        return (
            this.tools.workspaceOpen &&
            this.tools.compatibleView &&
            this.views.viewIdAt(this.views.focusedView) === this.tools.viewId
        );
    }
    /** Tool keys are consumed only outside editors and modal dialogs, in the focused view. */
    @HostListener('window:keydown', ['$event']) key(event: KeyboardEvent): void {
        const target = event.target as HTMLElement | null;
        if (event.defaultPrevented || event.isComposing) return;
        if (event.key === 'Escape' && this.tools.toolChoice) {
            event.preventDefault();
            event.stopPropagation();
            this.tools.toolChoice.resolve('cancel');
            return;
        }
        if (!this.tools.workspaceOpen || drawingBlockedByModal()) return;
        if (
            event.altKey ||
            target?.closest(
                'input,textarea,select,[contenteditable="true"],.cm-editor,[role="dialog"]:not(.drawing-helper),[role="menu"],[role="tab"]'
            )
        )
            return;
        const canvas = this.ownsFocusedView && (target?.tagName === 'CANVAS' ||
            (target === document.body && this.historyView === this.tools.viewId));
        if (event.ctrlKey || event.metaKey) {
            const key = event.key.toLowerCase();
            const owns = drawingSurface(target) || canvas;
            if (owns && (key === 'z' || key === 'y') && this.documents.activeId) {
                event.preventDefault();
                event.stopPropagation();
                void this.documents
                    .history(key === 'y' || event.shiftKey ? 'redo' : 'undo')
                    .catch(error => this.documents.notify('history', error));
            }
            return;
        }
        if (!canvas) return;
        if (event.key === 'Escape' && this.tools.annotationPrompt) {
            event.preventDefault();
            this.tools.cancelGesture();
            this.tools.focusView();
            return;
        }
        if (event.key === 'Enter' && this.documents.selection.primary) {
            event.preventDefault();
            event.stopPropagation();
            void this.tools
                .openSelectedHelpers()
                .catch(error => this.documents.notify('edit', error));
            return;
        }
        if (!this.tools.active) return;
        if (event.key === 'Shift') this.tools.setShift(true);
        if (event.key === 'Delete' && this.tools.canDeleteFocusedVertex) {
            event.preventDefault();
            event.stopPropagation();
            void this.tools.deleteSelectedVertex();
            return;
        }
        if (event.key === 'Escape' || event.key === 'Backspace') {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === 'Escape') this.tools.escape();
            else this.tools.backspace();
        }
    }
    @HostListener('window:keyup', ['$event']) keyUp(event: KeyboardEvent): void {
        if (event.key === 'Shift') this.tools.setShift(false);
    }
    @HostListener('window:blur') blur(): void {
        this.tools.blur();
    }
    /** Flush raw drafts before navigation; warn only when browser recovery or a pending save is unsafe. */
    @HostListener('window:beforeunload', ['$event']) beforeUnload(event: BeforeUnloadEvent): void {
        this.documents.flushPersistence();
        if (this.documents.unloadUnsafe || this.tools.pendingUpdates) {
            event.preventDefault();
            event.returnValue = '';
        }
    }
    /** Background transitions also flush pending text on browsers that omit beforeunload. */
    @HostListener('document:visibilitychange') visibilityChanged(): void {
        if (document.visibilityState === 'hidden') this.documents.flushPersistence();
    }
    /** Preserve drafts when the browser freezes a page into its back/forward cache. */
    @HostListener('window:pagehide') pageHide(): void {
        this.documents.flushPersistence();
    }
    /** UI teardown does not itself remove source documents. */
    ngOnDestroy(): void {
        this.subscriptions.unsubscribe();
    }
}
