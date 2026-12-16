import type {EditorState} from '@codemirror/state';
import {
    drawingHistory,
    drawingInputEffect,
    drawingInputState,
    type DrawingInputHistory
} from './drawing-history.model';
import {ViewerActionFailure} from '../action/viewer-action-relay.contract';
import {registerDrawingActions} from './drawing-actions.controller';
import type {AppActionContributor, AppActionRegistration} from '../action/action-contributor.model';
import {Injectable, OnDestroy, Optional} from '@angular/core';
import {Subject, Subscription} from 'rxjs';
import {EditorService} from '../editor/editor.service';
import {EditorWorkspaceService} from '../editor/editor-workspace.service';
import {MapViewService} from '../mapview/mapview.service';
import {MapViewState} from '../mapview/mapview.state';
import {VirtualSourceService} from './virtual-source.service';
import {DrawingStorageService, StoredDrawingDocument} from './drawing-storage.service';
import {
    EMPTY_DRAWING,
    UNTITLED_DRAWING,
    type DrawingObjectEdit,
    type DrawingFileKind,
    type DrawingOperation,
    type DrawingDocumentTarget
} from './drawing.model';
import {drawingMeasurementFamily} from './drawing-measurements.util';
import {DrawingSelection, drawingEditChangesAddresses} from './drawing-selection.model';
import type {DrawingTarget} from './drawing.model';

import {InfoMessageService} from '../diagnostics/info.service';
import type {InfoMessageRef} from '../diagnostics/info-message.model';

/** Browser-backed source document; invalid drafts never replace the accepted native model. */
export interface DrawingDocument {
    mapId: string;
    name: string;
    sessionId: string;
    implicit?: boolean;
    draft: string;
    baseline: string;
    saved: boolean;
    busy: boolean;
    saving: boolean;
    structuredUpdating: boolean;
    error: string;
    notice: string;
    pendingObject?: StoredDrawingDocument['pendingObject'];
    revision: number;
    subscription: Subscription;
    stopInput?: (keepFields?: boolean) => Promise<void>;
    quiesceInput?: () => Promise<() => void>;
    nextInputHistory?: DrawingInputHistory | null;
    historyInput?: (apply: () => Promise<void>) => Promise<void>;
    releaseText: () => void;
    retainText: () => void;
    mutation?: Promise<void>;
    pending: Promise<void>;
    timer?: ReturnType<typeof setTimeout>;
    storagePending: boolean;
    storageError: string;
    structuredPending: boolean;
    storageTimer?: ReturnType<typeof setTimeout>;
}

/** Intentional cancellation is not a failed save or import. */
export class DrawingSwitchCancelled extends Error {}

/** Owns file text, validation, browser saves, and the retained Editor sessions. */
@Injectable({providedIn: 'root'})
export class DrawingDocumentsService implements OnDestroy, AppActionContributor {
    private editingId = '';
    readonly selection = new DrawingSelection();
    get selectedObjectId(): string {
        return this.selection.primary?.objectId ?? '';
    }
    get selectedPath(): string {
        return this.selection.primary?.path ?? '';
    }
    /** The one visible field editor participates in Save/switch without owning another history. */
    fieldEditor?: {
        pending(mapId: string): boolean;
        apply(mapId?: string): Promise<void>;
        cancel(): void;
        guardEdit(mapId: string): void;
        prepareSelection(target: DrawingTarget): Promise<void>;
    };
    workspaceBusy: 'saving' | 'discarding' | undefined;
    /** The tools own input lifetime, including sessions that never bound a placement tool. */
    workspaceSession?: {enter(): void; leave(switching: boolean): Promise<void>};
    trayReveal?: {mapId: string; objectId: string};
    dialog: 'save' | 'close' | undefined;
    closeAfterSave = false;
    deleteTarget = '';
    saveTarget?: DrawingDocumentTarget;
    saveDocumentId = '';
    saveName = '';
    lastSaveError = '';
    exportTarget?: DrawingDocumentTarget;
    exportName = '';
    exportCompleteGeometry = false;
    exporting = false;
    private exportAbort?: AbortController;
    private readonly messages = new Map<string, {text: string; severity: string; ref?: InfoMessageRef}>();
    readonly messageActions: Record<string, (() => void | Promise<void>) | undefined> = {};
    readonly documents = new Map<string, DrawingDocument>();
    readonly changed = new Subject<void>();
    importVisible = false;
    importError = '';
    restoring = false;
    readonly restoreErrors: string[] = [];
    private restoration?: Promise<void>;
    private switchTask: Promise<void> = Promise.resolve();
    private switchGeneration = 0;
    private switching = false;
    get switchingDocument(): boolean { return this.switching; }
    private saveResult?: (saved: boolean) => void;
    private editorCheckpoint?: {
        mapId: string;
        draft: string;
        accepted: string;
        native: string;
        state: EditorState;
        pending?: StoredDrawingDocument['pendingObject'];
        error: string;
        selection?: DrawingTarget;
    };
    private readonly subscriptions = new Subscription();

    /** Explicit measurement bases are independent of view presentation. */
    measurementBasis(
        viewId?: string,
        basis?: 'ground' | 'physical' | 'both'
    ): 'ground' | 'physical' | 'both' {
        if (viewId && !this.viewState.viewIds.includes(viewId))
            throw new Error('Drawing view no longer exists.');
        return basis ?? (viewId && this.viewState.mode2dState.getValue(viewId) ? 'ground' : 'physical');
    }
    /** Match history button availability to the same active state used by the source editor and MCP. */
    canHistory(direction: 'undo' | 'redo'): boolean {
        const doc = this.documents.get(this.activeId);
        return (
            !!doc &&
            !this.switching &&
            !doc.busy &&
            !doc.saving &&
            !this.workspaceBusy &&
            this.editors.canHistory(doc.sessionId, direction)
        );
    }
    get activeId(): string {
        return this.editingId;
    }
    get saveDialog(): boolean {
        return this.dialog === 'save';
    }
    get closeDialog(): boolean {
        return this.dialog === 'close';
    }

    /** All surfaces observe one editing identity; hover and keyboard focus never write it. */
    private activate(mapId: string, objectId = '', path = ''): void {
        if (this.trayReveal && (this.trayReveal.mapId !== mapId || this.trayReveal.objectId !== objectId))
            this.trayReveal = undefined;
        if (this.editingId !== mapId) this.selection.clear();
        this.editingId = mapId;
        if (mapId) this.workspaceSession?.enter();
        if (objectId) this.selection.update({mapId, objectId, path, kind: path ? 'vertex' : 'object'});
        else this.selection.clear();
        this.changed.next();
    }

    get activeDocument(): DrawingDocument | undefined {
        return this.documents.get(this.activeId);
    }

    /** Capture a single document, including invalid raw edits, for dialogs and automation. */
    captureTarget(mapId = this.activeId): DrawingDocumentTarget | undefined {
        const doc = this.documents.get(mapId),
            source = this.sources.sources.get(mapId);
        return doc && source
            ? {mapId, revision: source.summary.revision, draftRevision: doc.revision}
            : undefined;
    }

    /** Refuse stale commands without consulting whichever document is now selected. */
    assertTarget(target: DrawingDocumentTarget): DrawingDocument {
        const doc = this.documents.get(target.mapId);
        if (
            !doc ||
            doc.revision !== target.draftRevision ||
            this.sources.sources.get(target.mapId)?.summary.revision !== target.revision
        )
            throw new Error('Stale document revision. Review the current document before retrying.');
        return doc;
    }

    /** Native/catalog ownership remains independent of whether an Editor is open. */
    constructor(
        public readonly sources: VirtualSourceService,
        private readonly editors: EditorService,
        private readonly workspace: EditorWorkspaceService,
        private readonly views: MapViewService,
        private readonly viewState: MapViewState,
        private readonly storage: DrawingStorageService = new DrawingStorageService(),
        @Optional() private readonly info?: InfoMessageService
    ) {
        this.subscriptions.add(
            sources.recovered.subscribe(mapId => {
                const doc = this.documents.get(mapId);
                if (!doc) return;
                doc.notice = 'Local data recovered after a worker restart.';
                this.changed.next();
            })
        );
    }

    /** Rebuild native models after WASM/catalog startup, without reopening every Editor. */
    restore(): Promise<void> {
        return (this.restoration ??= this.restoreDocuments());
    }

    /** The shell and automation can become interactive before local sources finish loading. */
    async whenReady(): Promise<void> {
        await this.restoration;
    }

    /** A bad saved document does not prevent the viewer or other local maps from loading. */
    private async restoreDocuments(): Promise<void> {
        this.restoring = true;
        this.changed.next();
        try {
            const stored = this.storage.load();
            this.restoreErrors.push(...stored.errors);
            for (const record of stored.documents) {
                try {
                    const doc = await this.install(record);
                    await this.validate(doc);
                } catch (error) {
                    this.restoreErrors.push(
                        'Could not restore “' +
                            record.name +
                            '”: ' +
                            this.message(error) +
                            '. Its browser copy was retained.'
                    );
                }
            }
        } catch (error) {
            this.restoreErrors.push('Could not read saved drawings: ' + this.message(error));
        } finally {
            const draft = [...this.documents.values()].find(doc => this.dirty(doc));
            if (draft) {
                this.attachSession(draft);
                this.activate(draft.mapId);
            }
            for (const error of this.restoreErrors) this.notify('restore', error);
            this.restoring = false;
            this.changed.next();
        }
    }

    /** One import dialog uses the same per-file detection as drag and drop. */
    beginImport(): void {
        this.importVisible = true;
        this.importError = '';
        this.changed.next();
    }

    /** A failed or cancelled activation must remove the hidden destination draft. */
    async newDocument(name: string = UNTITLED_DRAWING, signal?: AbortSignal): Promise<DrawingDocument> {
        if (this.restoring) await this.whenReady();
        const next = await this.create('geojson', name, EMPTY_DRAWING, false, {
            openEditor: false,
            signal,
            implicit: true
        });
        try {
            signal?.throwIfAborted();
            await this.openTray(next.mapId);
            return next;
        } catch (error) {
            await this.remove(next.mapId, false);
            throw error;
        }
    }

    /** Read UTF-8 strictly, with the same pre-read limit as the native importer. */
    async importFile(file: File, kind?: DrawingFileKind): Promise<void> {
        try {
            if (file.size > 32 * 1024 * 1024) throw new Error('The file exceeds the 32 MiB limit.');
            const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(
                await file.arrayBuffer()
            );
            const imported = await this.create(
                kind ?? (/\.(geojson|json)$/i.test(file.name) ? 'geojson' : 'coordinates'),
                file.name,
                text,
                true
            );
            if (!(await this.save(imported))) {
                // Persistence already owns an actionable, retryable message for
                // this live document. Do not duplicate it under the import scope.
                if (imported.storageError) {
                    this.importError = '';
                    this.notify('import', '');
                    this.changed.next();
                    return;
                }
                throw new Error(imported.error || 'Import could not be saved.');
            }
            this.importVisible = false;
            this.importError = '';
        } catch (error) {
            this.importError = error instanceof DrawingSwitchCancelled ? '' : this.message(error);
        }
        this.notify('import', this.importError);
        this.changed.next();
    }

    /** UI and automation share accepted native export projection without modifying the source. */
    async exportSource(doc: DrawingDocument, completeGeometry = false): Promise<string> {
        if (this.documents.get(doc.mapId) !== doc) throw new Error('Local document was removed.');
        return this.sources.exportSource(doc.mapId, completeGeometry);
    }

    /** Convert coordinate input once, then use the same GeoJSON document/session path. */
    async create(
        kind: DrawingFileKind,
        name = 'Untitled.geojson',
        text = kind === 'geojson' ? EMPTY_DRAWING : '',
        saved = false,
        options: {
            openEditor?: boolean;
            stopInput?: (keepFields?: boolean) => Promise<void>;
            requirePersistence?: boolean;
            signal?: AbortSignal;
            implicit?: boolean;
        } = {}
    ): Promise<DrawingDocument> {
        options.signal?.throwIfAborted();
        if (kind === 'coordinates') {
            text = await this.sources.convertCoordinates(text);
            name = this.geoJsonName(name);
        }
        text = await this.formatted(text);
        const mapId = 'drawing-' + crypto.randomUUID();
        const doc = await this.install(
            {
                schemaVersion: 3,
                mapId,
                name,
                source: text,
                saved,
                ...(options.implicit ? {implicit: true} : {})
            },
            options.stopInput,
            options.signal
        );
        if (!this.persist(doc)) {
            doc.saved = false;
            if (options.requirePersistence) {
                // A failed first write has no browser record to delete. Release the
                // new import even when storage itself is inaccessible.
                const error = doc.storageError;
                this.documents.delete(mapId);
                doc.subscription.unsubscribe();
                this.notify(mapId + ':storage', '');
                await this.sources.remove(mapId);
                this.changed.next();
                throw new Error(error);
            }
        }
        if (saved && kind === 'geojson' && this.sources.sources.get(mapId)?.text !== text)
            this.info?.showInfo('Imported GeoJSON was normalized for local editing.', {
                scope: 'drawing-import',
                dedupeKey: mapId
            });
        if (options.openEditor !== false) {
            try {
                await this.open(mapId, true);
            } catch (error) {
                await this.remove(mapId, false);
                throw error;
            }
        }
        this.importVisible = false;
        this.changed.next();
        return doc;
    }

    /** A bounded formatter never truncates input or changes exact numeric tokens. */
    private async formatted(text: string): Promise<string> {
        const reply = await this.sources.format(text);
        this.notify(
            'format',
            reply.formatLimited
                ? 'GeoJSON is too large to expand within the editor limit; its original text was kept.'
                : '',
            'warning'
        );
        return reply.text!;
    }

    /** Explicit formatting is one CodeMirror action, never a validation-time rewrite. */
    async format(doc: DrawingDocument, reportOnly = true, signal?: AbortSignal): Promise<void> {
        try {
            signal?.throwIfAborted();
            if (signal) this.fieldEditor?.guardEdit(doc.mapId);
            await this.fieldEditor?.apply(doc.mapId);
            const revision = doc.revision,
                source = doc.draft;
            const text = await this.formatted(source);
            signal?.throwIfAborted();
            if (this.documents.get(doc.mapId) !== doc || doc.revision !== revision || doc.draft !== source)
                throw new Error('Document changed during formatting; retry.');
            if (this.activeDocument !== doc || !this.editors.hasSession(doc.sessionId))
                throw new Error('The active drawing changed during formatting.');
            this.editors.updateSessionSource(doc.sessionId, text);
        } catch (error) {
            this.notify('format', this.message(error));
            if (!reportOnly) throw error;
        }
    }

    /** Automation writes the same active CodeMirror draft as typing, retaining invalid input for repair. */
    async replaceDraft(target: DrawingDocumentTarget, text: string, signal?: AbortSignal): Promise<void> {
        let doc = this.assertTarget(target);
        if (doc.mapId !== this.activeId)
            throw new Error('Open the drawing before changing its editor draft.');
        this.fieldEditor?.guardEdit(doc.mapId);
        await doc.stopInput?.(true);
        await doc.mutation;
        await doc.pending;
        signal?.throwIfAborted();
        doc = this.assertTarget(target);
        if (this.activeDocument !== doc || !this.editors.hasSession(doc.sessionId))
            throw new Error('The active drawing changed before draft replacement.');
        if (doc.busy || doc.saving) throw new Error('Wait for an idle document before editing.');
        this.ensureEditorCheckpoint(doc);
        this.editors.updateSessionSource(doc.sessionId, text);
        await this.validate(doc);
    }

    /** Convert coordinate files to new files with the GeoJSON extension. */
    private geoJsonName(name: string): string {
        return name.replace(/\.[^./\\]+$/, '') + '.geojson';
    }

    /** Share native/session construction between import and restoration; retain the draft and last local-save baseline separately. */
    private async install(
        record: StoredDrawingDocument,
        stopInput?: () => Promise<void>,
        signal?: AbortSignal
    ): Promise<DrawingDocument> {
        const {mapId, name, source, saved} = record;
        const clean =
            saved &&
            (record.baseline === undefined || record.baseline === source) &&
            (record.draft === undefined || record.draft === source);
        await this.sources.create(
            mapId,
            clean ? await this.formatted(source) : source,
            name,
            false,
            signal,
            true,
            !!record.implicit && !saved
        );
        const currentSource = () => this.sources.sources.get(mapId)?.text ?? '';
        let editingText: {draft: string; baseline: string} | undefined;
        try {
            if (record.draft !== undefined || record.baseline !== undefined) {
                const baseline =
                    record.baseline === undefined || record.baseline === source
                        ? currentSource()
                        : await this.sources.normalize(record.baseline);
                // Preserve invalid raw text exactly for recovery.
                const draft =
                    record.draft === undefined || record.draft === source
                        ? currentSource()
                        : await this.sources.normalize(record.draft).catch(() => record.draft!);
                editingText = {draft, baseline};
            }
            signal?.throwIfAborted();
        } catch (error) {
            await this.sources.remove(mapId);
            throw error;
        }
        const doc: DrawingDocument = {
            mapId,
            name,
            sessionId: mapId,
            get draft() {
                return editingText?.draft ?? currentSource();
            },
            set draft(value: string) {
                editingText ??= {draft: currentSource(), baseline: currentSource()};
                editingText.draft = value;
            },
            get baseline() {
                return editingText?.baseline ?? currentSource();
            },
            set baseline(value: string) {
                editingText ??= {draft: currentSource(), baseline: currentSource()};
                editingText.baseline = value;
            },
            releaseText: () => {
                editingText = undefined;
            },
            retainText: () => {
                editingText ??= {draft: currentSource(), baseline: currentSource()};
            },
            saved,
            implicit: record.implicit,
            stopInput,
            busy: false,
            saving: false,
            structuredUpdating: false,
            error: '',
            notice: '',
            pendingObject: record.pendingObject,
            revision: 0,
            subscription: new Subscription(),
            pending: Promise.resolve(),
            storagePending: false,
            storageError: '',
            structuredPending: false
        };
        this.documents.set(mapId, doc);
        return doc;
    }

    /** Allocate CodeMirror state only for the one actively edited document. */
    private attachSession(doc: DrawingDocument): void {
        if (this.editors.hasSession(doc.sessionId)) return;
        doc.retainText();
        doc.subscription = new Subscription();
        const session = this.editors.createSession({
            id: doc.sessionId,
            source: doc.draft,
            language: 'json',
            preserveLineEndings: true,
            extensions: drawingHistory
        });
        doc.subscription.add(
            session.source$.subscribe(source => {
                if (source === doc.draft) return;
                doc.draft = source;
                ++doc.revision;
                if (!doc.structuredUpdating) void doc.stopInput?.(true);
                clearTimeout(doc.timer);
                if (!doc.structuredUpdating)
                    doc.timer = setTimeout(() => {
                        void this.validate(doc);
                    }, 250);
                this.schedulePersistence(doc);
                this.changed.next();
            })
        );
        doc.subscription.add(
            session.saveRequested$.subscribe(() => {
                void this.saveWithDialog(doc);
            })
        );
    }

    /** Open one retained raw-editor transaction after the map input queue drains. */
    async open(mapId: string, fromImport = false): Promise<void> {
        try {
            await this.selectDocument(mapId);
        } catch (error) {
            if (!fromImport && error instanceof DrawingSwitchCancelled) return;
            throw error;
        }
        const doc = this.documents.get(mapId)!;
        if (this.editorCheckpoint?.mapId !== mapId) {
            await this.fieldEditor?.apply(mapId);
            await doc.quiesceInput?.();
            await doc.mutation;
            await doc.pending;
            this.captureEditor(doc);
        }
        this.workspace.open('drawing', mapId);
        this.changed.next();
    }

    /** The checkpoint shares immutable text/history and a small native identity record. */
    captureEditor(doc: DrawingDocument): void {
        const source = this.sources.sources.get(doc.mapId),
            state = this.editors.editorState(doc.sessionId);
        if (!source?.checkpoint || !state) throw new Error('The drawing editor is not ready.');
        this.editorCheckpoint = {
            mapId: doc.mapId,
            draft: doc.draft,
            accepted: source.text,
            native: source.checkpoint,
            state,
            pending: doc.pendingObject ? structuredClone(doc.pendingObject) : undefined,
            error: doc.error,
            selection: this.selection.primary
        };
    }
    editorDirty(doc: DrawingDocument): boolean {
        return this.editorCheckpoint?.mapId === doc.mapId && this.editorCheckpoint.draft !== doc.draft;
    }
    /** A retained controller can initialize after restored workspace descriptors become visible. */
    ensureEditorCheckpoint(doc: DrawingDocument): void {
        if (this.editorCheckpoint?.mapId !== doc.mapId) this.captureEditor(doc);
    }
    /** End only the editor transaction; the drawing and its Save baseline remain alive. */
    endEditor(doc: DrawingDocument): void {
        if (this.editorCheckpoint?.mapId === doc.mapId) this.editorCheckpoint = undefined;
    }
    /** Keep valid raw changes without implicitly naming or saving a fresh document. */
    async keepEditor(doc: DrawingDocument): Promise<boolean> {
        await this.validate(doc);
        if (doc.error) return false;
        this.captureEditor(doc);
        this.changed.next();
        return true;
    }
    /** Roll back raw-editor changes without removing a fresh drawing or rewinding revisions. */
    async discardEditor(doc: DrawingDocument): Promise<boolean> {
        const checkpoint = this.editorCheckpoint;
        if (!checkpoint || checkpoint.mapId !== doc.mapId) return true;
        clearTimeout(doc.timer);
        ++doc.revision;
        await doc.pending;
        await doc.mutation;
        doc.busy = true;
        this.changed.next();
        try {
            if (
                this.sources.sources.get(doc.mapId)?.text !== checkpoint.accepted ||
                this.sources.sources.get(doc.mapId)?.checkpoint !== checkpoint.native
            )
                await this.sources.change({
                    type: 'replace',
                    mapId: doc.mapId,
                    text: checkpoint.accepted,
                    checkpoint: checkpoint.native
                });
            doc.structuredUpdating = true;
            try {
                this.editors.acceptState(doc.sessionId, checkpoint.state, checkpoint.draft);
            } finally {
                doc.structuredUpdating = false;
            }
            doc.pendingObject = checkpoint.pending ? structuredClone(checkpoint.pending) : undefined;
            doc.error = checkpoint.error;
            if (checkpoint.selection) this.selection.update(checkpoint.selection);
            else this.selection.clear();
            const persisted = this.persist(doc);
            this.notify(doc.mapId + ':validation', doc.error);
            return persisted;
        } catch (error) {
            this.notify('editor-discard', this.message(error));
            return false;
        } finally {
            doc.busy = false;
            this.changed.next();
        }
    }
    /** Resolve the one raw writer before structured UI work; MCP must explicitly close dirty raw text. */
    async leaveEditor(interactive = false): Promise<boolean> {
        const checkpoint = this.editorCheckpoint;
        if (!checkpoint) return true;
        const doc = this.documents.get(checkpoint.mapId);
        if (!doc) {
            this.editorCheckpoint = undefined;
            return true;
        }
        if (this.editorDirty(doc) && !interactive)
            throw new Error('Close the GeoJSON editor with keep or discard before editing the drawing.');
        const closed = await this.workspace.closeDocument('drawing', doc.mapId);
        if (closed) this.endEditor(doc);
        return closed;
    }

    /** Explicit automation close resolves the same checkpoint without opening a decision dialog. */
    async closeEditor(doc: DrawingDocument, decision?: 'keep' | 'discard'): Promise<boolean> {
        if (this.editorDirty(doc) && !decision)
            throw new Error('Choose keep or discard for the editor changes.');
        if (decision === 'keep' && !(await this.keepEditor(doc))) return false;
        if (decision === 'discard' && !(await this.discardEditor(doc))) return false;
        return this.leaveEditor();
    }

    /** Release editor-only resources while preserving the visible native datasource. */
    private detachSession(doc: DrawingDocument): void {
        for (const entry of this.workspace.entries.filter(
            item => item.descriptor.kind === 'drawing' && item.descriptor.target === doc.mapId
        ))
            this.workspace.requestClose(entry);
        clearTimeout(doc.timer);
        clearTimeout(doc.storageTimer);
        doc.subscription.unsubscribe();
        this.editors.closeSession(doc.sessionId);
        doc.releaseText();
        doc.stopInput = undefined;
        doc.quiesceInput = undefined;
        doc.historyInput = undefined;
    }

    /** Compare the exact current text with the last explicit local save. */
    dirty(doc: DrawingDocument): boolean {
        return (
            !doc.saved ||
            !!doc.pendingObject ||
            !!this.fieldEditor?.pending(doc.mapId) ||
            doc.draft !== doc.baseline
        );
    }

    /** Serialize validation and keep stale diagnostics from replacing current ones. */
    async validate(doc: DrawingDocument): Promise<void> {
        clearTimeout(doc.timer);
        let revision = doc.revision;
        const text = doc.draft;
        doc.busy = true;
        this.changed.next();
        doc.pending = doc.pending
            .then(async () => {
                if (!this.documents.has(doc.mapId) || revision !== doc.revision) return;
                try {
                    if (text !== this.sources.sources.get(doc.mapId)?.text) {
                        const reply = await this.sources.change(
                            {type: 'replace', mapId: doc.mapId, text},
                            undefined,
                            () => revision === doc.revision && this.documents.get(doc.mapId) === doc
                        );
                        this.selection.invalidateChildren(doc.mapId);
                        if (revision === doc.revision && reply.text !== undefined && reply.text !== text) {
                            doc.structuredUpdating = true;
                            try {
                                if (this.editors.hasSession(doc.sessionId))
                                    this.editors.updateSessionSource(doc.sessionId, reply.text, [], false);
                                else doc.draft = reply.text;
                                revision = doc.revision;
                            } finally {
                                doc.structuredUpdating = false;
                            }
                        }
                    }
                    if (revision === doc.revision) {
                        doc.error = '';
                        this.notify(doc.mapId + ':validation', '');
                    }
                } catch (error) {
                    if (revision === doc.revision) {
                        doc.error = this.message(error);
                        this.notify(doc.mapId + ':validation', doc.error);
                    }
                }
            })
            .finally(() => {
                if (revision === doc.revision) doc.busy = false;
                this.persist(doc);
                this.changed.next();
            });
        await doc.pending;
    }

    /** Structured changes enter the same CodeMirror history as source edits. */
    async edit(
        doc: DrawingDocument,
        operation: Extract<DrawingOperation, {type: 'description' | 'append' | 'join' | 'tool' | 'objects'}>,
        producer = false,
        signal?: AbortSignal
    ): Promise<void> {
        signal?.throwIfAborted();
        if (this.editorCheckpoint?.mapId === doc.mapId) await this.leaveEditor();
        this.fieldEditor?.guardEdit(doc.mapId);
        if (!producer && doc.stopInput) await doc.stopInput();
        if (
            !this.documents.has(doc.mapId) ||
            doc.busy ||
            doc.saving ||
            doc.error ||
            doc.draft !== this.sources.sources.get(doc.mapId)?.text
        )
            throw new Error('Wait for a valid, idle document before editing.');
        const inactive = doc.mapId !== this.activeId;
        const before = this.sources.sources.get(doc.mapId)!.text;
        if (inactive) doc.retainText();
        const mutation = this.applyEdit(doc, operation, signal);
        doc.mutation = mutation;
        try {
            await mutation;
        } finally {
            if (doc.mutation === mutation) doc.mutation = undefined;
        }
        if (inactive) {
            if (!(await this.save(doc))) {
                await this.sources.change({type: 'replace', mapId: doc.mapId, text: before});
                doc.releaseText();
                throw new Error(
                    doc.storageError || doc.error || 'The background drawing edit could not be saved.'
                );
            }
            doc.releaseText();
        }
    }

    /** Track structured work independently of raw validation so deletion can drain both safely. */
    private async applyEdit(
        doc: DrawingDocument,
        operation: Extract<DrawingOperation, {type: 'description' | 'append' | 'join' | 'tool' | 'objects'}>,
        signal?: AbortSignal
    ): Promise<void> {
        const revision = doc.revision;
        doc.busy = true;
        doc.structuredPending = true;
        this.changed.next();
        try {
            const reply = await this.sources.change(
                operation,
                signal,
                () => doc.revision === revision && this.documents.get(doc.mapId) === doc
            );
            // Raw typing remains available while the worker is busy. Its newer draft wins
            // over this operation's older input, even when that draft is currently invalid.
            if (revision !== doc.revision) {
                await this.validate(doc);
                throw new ViewerActionFailure({
                    code: 'busy',
                    reason: 'newer_draft',
                    outcome: 'applied',
                    message:
                        'The accepted edit committed, then a newer raw draft arrived. Read current revisions before retrying.'
                });
            }
            if (reply.text !== undefined) {
                doc.structuredUpdating = true;
                try {
                    if (this.editors.hasSession(doc.sessionId))
                        this.editors.updateSessionSource(
                            doc.sessionId,
                            reply.text,
                            doc.nextInputHistory !== undefined
                                ? [drawingInputEffect.of(doc.nextInputHistory)]
                                : []
                        );
                    else {
                        doc.draft = reply.text;
                        ++doc.revision;
                    }
                } finally {
                    doc.structuredUpdating = false;
                    doc.nextInputHistory = undefined;
                }
            }
            doc.error = '';
            this.notify(doc.mapId + ':edit', '');
        } catch (error) {
            if (revision !== doc.revision) await this.validate(doc);
            doc.notice = this.message(error);
            this.notify(doc.mapId + ':edit', doc.notice);
            throw error;
        } finally {
            doc.nextInputHistory = undefined;
            doc.busy = false;
            doc.structuredPending = false;
            if (doc.mapId === this.activeId) this.persist(doc);
            this.changed.next();
        }
    }

    /** A newly created empty document has no position to focus yet. */
    hasBounds(mapId: string): boolean {
        return !!this.sources.sources.get(mapId)?.summary.bounds;
    }

    /** Fit the latest native document bounds in the view that owns the Maps row. */
    focusMap(mapId: string, targetView: number): void {
        const rectangle = this.visibleBounds(mapId);
        if (!rectangle) return;
        this.viewState.focusedView = targetView;
        this.views.moveToRectangleTopic.next({targetView, rectangle});
    }

    /** Center the focused view without changing its zoom or binding the document to a canvas. */
    center(doc: DrawingDocument): void {
        const bounds = this.visibleBounds(doc.mapId);
        if (!bounds) return;
        this.views.moveToWgs84PositionTopic.next({
            targetView: this.viewState.focusedView,
            x: (bounds.west + bounds.east) / 2,
            y: (bounds.south + bounds.north) / 2
        });
    }

    /** Clip the presentation only. The document may include valid polar coordinates. */
    private visibleBounds(mapId: string) {
        const summary = this.sources.sources.get(mapId)?.summary;
        if (!summary?.bounds) return;
        const [west, rawSouth, east, rawNorth] = summary.bounds;
        const south = Math.max(-85.0511287798066, rawSouth);
        const north = Math.min(85.0511287798066, rawNorth);
        if (south > north) {
            this.notify(mapId + ':projection',
                'This document lies beyond the Web Mercator viewing limit. Its source coordinates and measurements are preserved.', 'warning');
            return;
        }
        if (summary.projectionLimited) {
            this.notify(mapId + ':projection',
                'Showing the visible portion. Coordinates beyond the Web Mercator latitude limit and their measurements are preserved.', 'warning');
        }
        return {west, south, east, north};
    }

    /** Save commits the current valid GeoJSON to browser storage, like an imported style. */
    async save(doc: DrawingDocument): Promise<boolean> {
        if (doc.saving) return false;
        try {
            await this.fieldEditor?.apply(doc.mapId);
        } catch (error) {
            this.notify('save', this.message(error));
            return false;
        }
        const resume = await doc.quiesceInput?.();
        await doc.mutation;
        if (doc.pendingObject) {
            resume?.();
            this.notify('save', 'Finish or clear the incomplete object before saving.');
            return false;
        }
        doc.saving = true;
        this.changed.next();
        try {
            await doc.mutation;
            await this.validate(doc);
            if (doc.error || doc.draft !== this.sources.sources.get(doc.mapId)?.text) return false;
            const text = doc.draft;
            const baseline = doc.baseline,
                saved = doc.saved;
            doc.baseline = text;
            doc.saved = true;
            if (!this.persist(doc)) {
                doc.baseline = baseline;
                doc.saved = saved;
                return false;
            }
            this.sources.reveal(doc.mapId);
            if (this.editorCheckpoint?.mapId === doc.mapId) this.captureEditor(doc);
            doc.notice = 'Saved locally.';
            return true;
        } catch (error) {
            doc.notice = this.message(error);
            this.notify('save', doc.notice);
            return false;
        } finally {
            doc.saving = false;
            resume?.();
            this.changed.next();
        }
    }

    /** Maps can export a different document from the one open in the toolbar. */
    canExport(doc: DrawingDocument | undefined): doc is DrawingDocument {
        return !!doc && this.documents.get(doc.mapId) === doc && !doc.busy && !doc.saving && !doc.error && !this.exporting;
    }

    /** Capture the chosen document; the complete-geometry option belongs to this dialog only. */
    beginExport(doc: DrawingDocument | undefined): void {
        if (!this.canExport(doc)) return;
        this.cancelExport();
        this.exportTarget = this.captureTarget(doc.mapId);
        this.exportName = this.geoJsonName(doc.name);
        this.exportCompleteGeometry = false;
        this.changed.next();
    }

    /** Closing or cancelling an export prevents late worker results from starting a download. */
    cancelExport(): void {
        this.exportAbort?.abort();
        this.exportAbort = undefined;
        if (this.exportTarget) this.sources.releaseExport(this.exportTarget.mapId);
        this.exportTarget = undefined;
        this.exporting = false;
        this.changed.next();
    }

    /** Confirm one captured export, retaining the form if validation or generation fails. */
    async confirmExport(): Promise<void> {
        if (!this.exportTarget || this.exporting || !this.exportName.trim()) return;
        const abort = (this.exportAbort = new AbortController());
        this.exporting = true;
        this.changed.next();
        try {
            const doc = this.assertTarget(this.exportTarget);
            if (
                (await this.exportFile(
                    doc,
                    this.exportCompleteGeometry,
                    this.exportName.trim(),
                    abort.signal
                )) &&
                this.exportAbort === abort
            )
                this.cancelExport();
        } catch (error) {
            if (!abort.signal.aborted) this.notify('export', this.message(error));
        } finally {
            if (this.exportAbort === abort) {
                this.exporting = false;
                // Our own helper application/normalization may have advanced the captured revision.
                if (this.exportTarget) this.exportTarget = this.captureTarget(this.exportTarget.mapId);
                this.changed.next();
            }
        }
    }

    /** Export downloads an accepted copy, never changing the document's name or save baseline. */
    async exportFile(
        doc: DrawingDocument,
        completeGeometry = false,
        filename = doc.name,
        signal?: AbortSignal
    ): Promise<boolean> {
        if (doc.saving) return false;
        let resume: (() => void) | undefined;
        try {
            signal?.throwIfAborted();
            await this.fieldEditor?.apply(doc.mapId);
            resume = await doc.quiesceInput?.();
            await doc.mutation;
            signal?.throwIfAborted();
            if (doc.pendingObject) throw new Error('Finish or clear the incomplete object before exporting.');
            doc.saving = true;
            this.changed.next();
            await this.validate(doc);
            if (doc.error || doc.draft !== this.sources.sources.get(doc.mapId)?.text) return false;
            const target = this.captureTarget(doc.mapId)!;
            const source = await this.exportSource(doc, completeGeometry);
            const text = completeGeometry ? source : await this.formatted(source);
            signal?.throwIfAborted();
            this.assertTarget(target);
            const url = URL.createObjectURL(new Blob([text], {type: 'application/geo+json;charset=utf-8'}));
            const link = document.createElement('a');
            link.href = url;
            link.download = this.geoJsonName(filename);
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            doc.notice = 'Exported ' + link.download;
            return true;
        } catch (error) {
            if (!signal?.aborted) {
                doc.notice = this.message(error);
                this.notify(doc.mapId + ':export', doc.notice);
            }
            return false;
        } finally {
            this.sources.releaseExport(doc.mapId);
            doc.saving = false;
            resume?.();
            this.changed.next();
        }
    }

    /** Discard restores map data as well as the visible editor buffer. */
    async discard(doc: DrawingDocument): Promise<boolean> {
        if (this.fieldEditor?.pending(doc.mapId)) this.fieldEditor.cancel();
        if (!doc.saved) {
            await this.remove(doc.mapId, false);
            return !this.documents.has(doc.mapId);
        }
        if (doc.draft === doc.baseline) return true;
        if (this.editors.hasSession(doc.sessionId))
            this.editors.updateSessionSource(doc.sessionId, doc.baseline);
        else doc.draft = doc.baseline;
        await this.validate(doc);
        return !doc.error && this.persist(doc);
    }

    /** Removing a map is explicit and releases its editor, source, and native ownership. */
    async remove(mapId: string, confirm = true, guard?: () => void): Promise<void> {
        const doc = this.documents.get(mapId);
        if (!doc) return;
        if (confirm) {
            this.deleteTarget = mapId;
            this.changed.next();
            return;
        }
        await doc.stopInput?.();
        // Typing may enqueue another validation while an older operation is settling.
        // Drain the current owners until stable before synchronously removing storage/UI.
        let pending: Promise<void>, mutation: Promise<void> | undefined;
        do {
            pending = doc.pending;
            mutation = doc.mutation;
            await mutation?.catch(() => undefined);
            await pending;
        } while (pending !== doc.pending || mutation !== doc.mutation);
        guard?.();
        if (!this.documents.has(mapId)) return;
        if (doc.saving) {
            doc.notice = 'Finish saving or exporting before deleting this datasource.';
            this.changed.next();
            return;
        }
        try {
            this.storage.remove(mapId);
        } catch (error) {
            doc.storageError = 'Could not remove the browser copy: ' + this.message(error);
            this.notify(mapId + ':storage', doc.storageError);
            this.changed.next();
            return;
        }
        clearTimeout(doc.timer);
        clearTimeout(doc.storageTimer);
        doc.busy = false; // All owners drained; a superseded raw revision may have left this UI flag set.
        for (const entry of this.workspace.entries.filter(entry => entry.descriptor.target === mapId)) {
            doc.saved = true;
            doc.baseline = doc.draft;
            this.workspace.requestClose(entry);
        }
        clearTimeout(doc.timer);
        clearTimeout(doc.storageTimer);
        doc.subscription.unsubscribe();
        this.editors.closeSession(doc.sessionId);
        for (const scope of [...this.messages.keys()])
            if (scope.startsWith(mapId + ':')) this.notify(scope, '');
        this.endEditor(doc);
        this.documents.delete(mapId);
        if (this.activeId === mapId) await this.releaseSession(this.switching);
        await this.sources.remove(mapId);
        this.changed.next();
    }

    registerActions(actions: AppActionRegistration): void {
        registerDrawingActions(this, actions);
    }
    async replaceSource(
        doc: DrawingDocument,
        text: string,
        revision: number,
        convertInvalidDraft = false,
        signal?: AbortSignal,
        activeOnly = false
    ): Promise<void> {
        signal?.throwIfAborted();
        const draftRevision = doc.revision;
        await doc.stopInput?.(true);
        await doc.mutation;
        signal?.throwIfAborted();
        if (activeOnly && (this.activeDocument !== doc || !this.editors.hasSession(doc.sessionId)))
            throw new Error('The active drawing changed before source replacement.');
        if (
            doc.revision !== draftRevision ||
            doc.busy ||
            doc.saving ||
            (doc.error && !convertInvalidDraft) ||
            this.sources.sources.get(doc.mapId)?.summary.revision !== revision
        )
            throw new Error('Stale or busy document.');
        const inactive = doc.mapId !== this.activeId,
            before = this.sources.sources.get(doc.mapId)!.text;
        if (inactive) doc.retainText();
        doc.busy = true;
        try {
            await this.sources.change(
                {type: 'replace', mapId: doc.mapId, text},
                signal,
                () =>
                    doc.revision === draftRevision &&
                    this.documents.has(doc.mapId) &&
                    (!activeOnly || (this.activeDocument === doc && this.editors.hasSession(doc.sessionId)))
            );
        } finally {
            doc.busy = false;
        }
        if (doc.revision !== draftRevision || !this.documents.has(doc.mapId)) {
            await this.validate(doc);
            throw new Error('Document changed during editing.');
        }
        this.selection.invalidateChildren(doc.mapId);
        doc.error = '';
        this.notify(doc.mapId + ':validation', '');
        doc.structuredUpdating = true;
        try {
            const canonical = this.sources.sources.get(doc.mapId)!.text;
            if (this.editors.hasSession(doc.sessionId))
                this.editors.updateSessionSource(doc.sessionId, canonical);
            else {
                doc.draft = canonical;
                ++doc.revision;
            }
        } finally {
            doc.structuredUpdating = false;
        }
        if (inactive) {
            if (!(await this.save(doc))) {
                await this.sources.change({type: 'replace', mapId: doc.mapId, text: before});
                doc.releaseText();
                throw new Error(doc.storageError || 'The background drawing replacement could not be saved.');
            }
            doc.releaseText();
        } else this.persist(doc);
        this.changed.next();
    }

    /** Explicit recovery for raw sampled-geometry edits; native JSON retains unrelated fields and IDs. */
    async convertDraft(doc: DrawingDocument, reportOnly = true, signal?: AbortSignal): Promise<void> {
        const revision = doc.revision,
            nativeRevision = this.sources.sources.get(doc.mapId)!.summary.revision;
        try {
            signal?.throwIfAborted();
            this.fieldEditor?.guardEdit(doc.mapId);
            const text = await this.sources.toOrdinary(doc.draft);
            signal?.throwIfAborted();
            if (
                revision !== doc.revision ||
                this.activeDocument !== doc ||
                !this.editors.hasSession(doc.sessionId)
            )
                throw new Error('Document changed during conversion.');
            await this.replaceSource(doc, text, nativeRevision, true, signal, true);
        } catch (error) {
            this.notify(doc.mapId + ':conversion', this.message(error));
            if (!reportOnly) throw error;
        }
    }

    /** Partial controls alone are not a document. Never drop invalid or unaccepted raw edits. */
    private emptyDraft(doc: DrawingDocument): boolean {
        const source = this.sources.sources.get(doc.mapId);
        return !doc.saved && !!doc.implicit && !doc.error && !doc.busy &&
            !this.fieldEditor?.pending(doc.mapId) && source?.summary.rowCount === 0 &&
            doc.draft === source.text && doc.draft.replace(/\s/g, '') === EMPTY_DRAWING.trim();
    }

    needsDecision(doc: DrawingDocument): boolean {
        return this.dirty(doc) && !this.emptyDraft(doc);
    }

    /** Noninteractive commands cannot make a Save/Discard decision for a user. */
    requireResolvedSwitch(destination?: string): void {
        const current = this.activeDocument;
        if (current && current.mapId !== destination && this.needsDecision(current))
            throw new ViewerActionFailure({
                code: 'not_available', reason: 'unsaved_document', outcome: 'not_applied',
                message: 'Save or discard this drawing before switching documents.'
            });
    }

    /** Serialize outgoing decisions before handing over the sole editing session. */
    async selectDocument(mapId: string, producer = false): Promise<void> {
        if (this.restoring) await this.whenReady();
        if (!this.documents.has(mapId)) throw new Error('Drawing not found.');
        if (this.editorCheckpoint && this.editorCheckpoint.mapId !== mapId) await this.leaveEditor();
        if (mapId === this.activeId && !this.switching) {
            this.attachSession(this.documents.get(mapId)!);
            return;
        }
        if (this.workspaceBusy || this.dialog)
            throw new Error('Finish the current drawing dialog before switching documents.');
        const generation = ++this.switchGeneration,
            history = this.historyQueue;
        this.switching = true;
        const switchTo = this.switchTask
            .catch(() => {})
            .then(async () => {
                if (generation !== this.switchGeneration)
                    throw new Error('Document activation was superseded.');
                await history.catch(() => {});
                const previous = this.activeDocument;
                if (previous) {
                    await this.fieldEditor?.apply(previous.mapId);
                    const resume = await previous.quiesceInput?.();
                    try {
                        await previous.mutation;
                        await previous.pending;
                        if (this.emptyDraft(previous)) {
                            if (!(await this.discard(previous)))
                                throw new Error(previous.storageError || 'Could not remove the empty drawing.');
                        } else {
                            if (this.needsDecision(previous)) {
                                const proceed = await new Promise<boolean>(resolve => {
                                    this.saveResult = resolve;
                                    this.requestClose();
                                });
                                if (!proceed) throw new DrawingSwitchCancelled();
                            }
                            if (generation !== this.switchGeneration)
                                throw new Error('Document activation was superseded.');
                            if (this.documents.has(previous.mapId)) {
                                if (!producer) await previous.stopInput?.();
                                await this.releaseSession(true);
                                this.detachSession(previous);
                            }
                        }
                    } catch (error) {
                        resume?.();
                        throw error;
                    }
                }
                if (generation !== this.switchGeneration)
                    throw new Error('Document activation was superseded.');
                const next = this.documents.get(mapId);
                if (!next) throw new Error('Drawing no longer exists.');
                try {
                    this.attachSession(next);
                    this.activate(mapId);
                } catch (error) {
                    if (previous && this.documents.has(previous.mapId)) {
                        this.attachSession(previous);
                        this.activate(previous.mapId);
                    }
                    throw error;
                }
            });
        this.switchTask = switchTo.finally(() => {
            if (generation === this.switchGeneration) {
                this.switching = false;
                this.changed.next();
            }
        });
        return this.switchTask;
    }

    /** One selection feeds map editing, helpers and the flat tray. */
    async selectObject(mapId: string, objectId: string, path = '', producer = false): Promise<void> {
        await this.selectTarget(
            {
                mapId,
                objectId,
                path,
                kind: path.startsWith('segment/')
                    ? 'segment'
                    : path.includes('/curves/')
                      ? 'curve'
                      : path
                        ? 'vertex'
                        : 'object'
            },
            producer
        );
    }

    /** One target and one pending field writer cross every selection boundary. */
    async selectTarget(target: DrawingTarget, producer = false): Promise<void> {
        if (!(await this.leaveEditor())) return;
        if (target.mapId === this.activeId) await this.fieldEditor?.prepareSelection(target);
        // Producers must not wait on a switch which is draining that producer.
        if (!producer || target.mapId !== this.activeId) await this.selectDocument(target.mapId, producer);
        this.selection.update(target);
        this.changed.next();
    }

    /** Reveal an explicitly picked object after saving the previously edited document. */
    async revealInTray(mapId: string, objectId: string): Promise<void> {
        await this.openTray(mapId);
        this.trayReveal = {mapId, objectId};
        this.changed.next();
    }

    /** Open exactly one document; saved sources elsewhere in Maps remain independent. */
    async openTray(mapId: string): Promise<void> {
        await this.selectDocument(mapId);
        this.changed.next();
    }

    /** A tray or toolbar toggle changes only the object's measurement visibility. */
    async measurementEdit(
        mapId: string,
        id: string,
        measurements: {enabled: boolean},
        revision: number,
        producer = false
    ): Promise<void> {
        const doc = this.documents.get(mapId);
        if (!doc) throw new Error('Drawing document no longer exists.');
        await this.objectEdit(doc, [{type: 'author', id, value: {measurements}}], revision, producer);
    }
    async objectEdit(
        doc: DrawingDocument,
        operations: DrawingObjectEdit[],
        revision?: number,
        producer = false,
        signal?: AbortSignal
    ): Promise<void> {
        const source = this.sources.sources.get(doc.mapId);
        if (!source || doc.error || doc.busy || doc.saving)
            throw new Error('Wait for a valid, idle document before editing.');
        const expected = revision ?? source.summary.revision;
        if (expected !== source.summary.revision)
            throw new Error('The object changed. Refresh before editing.');
        await this.edit(
            doc,
            {type: 'objects', mapId: doc.mapId, request: {revision: expected, operations}},
            producer,
            signal
        );
        const structural = new Set(
            operations
                .filter(drawingEditChangesAddresses)
                .flatMap(operation => ('id' in operation ? [operation.id] : []))
        );
        if (structural.size) this.selection.invalidateChildren(doc.mapId, structural);
        for (const operation of operations)
            if (operation.type === 'delete') this.selection.removeObject(doc.mapId, operation.id);
        this.changed.next();
    }
    private historyQueue = Promise.resolve();
    /** All surfaces share one serialized, tool-aware CodeMirror history operation. */
    history(
        direction: 'undo' | 'redo',
        mapId = this.activeId,
        revision?: number,
        signal?: AbortSignal
    ): Promise<void> {
        if (this.switching)
            return Promise.reject(new Error('Wait for the document switch before using history.'));
        const task = this.historyQueue
            .catch(() => {})
            .then(async () => {
                signal?.throwIfAborted();
                const doc = this.documents.get(mapId);
                if (!doc || mapId !== this.activeId || !this.editors.hasSession(doc.sessionId))
                    throw new Error('History is available only for the active drawing.');
                if (doc.saving || this.workspaceBusy)
                    throw new Error('Wait for the current drawing operation.');
                const apply = async () => {
                    await doc.mutation;
                    signal?.throwIfAborted();
                    if (this.activeDocument !== doc || !this.editors.hasSession(doc.sessionId))
                        throw new Error('The active drawing changed.');
                    if (
                        revision !== undefined &&
                        this.sources.sources.get(mapId)?.summary.revision !== revision
                    )
                        throw new Error('Stale document revision.');
                    doc.structuredUpdating = true;
                    try {
                        const before = doc.revision;
                        if (this.editors.history(doc.sessionId, direction) && doc.revision === before)
                            ++doc.revision;
                    } finally {
                        doc.structuredUpdating = false;
                    }
                    await this.validate(doc);
                    // CodeMirror already moved its history cursor. Invalid raw text is retained;
                    // automation must not retry this undo as if nothing had happened.
                    if (doc.error)
                        throw new ViewerActionFailure({
                            code: 'invalid_arguments',
                            reason: 'invalid_draft',
                            outcome: 'applied',
                            message: doc.error
                        });
                };
                if (doc.historyInput) await doc.historyInput(apply);
                else await apply();
                this.changed.next();
            });
        this.historyQueue = task;
        return task;
    }
    inputHistory(doc: DrawingDocument): DrawingInputHistory | null {
        return this.editors.editorState(doc.sessionId)?.field(drawingInputState, false) ?? null;
    }
    recordInput(doc: DrawingDocument, state: DrawingInputHistory | null, addToHistory = true): void {
        this.editors.updateSessionSource(
            doc.sessionId,
            doc.draft,
            [drawingInputEffect.of(state)],
            addToHistory
        );
        ++doc.revision; // Pending points change history even before there is valid source geometry.
        this.changed.next();
    }
    /** Editor Save commits only this document, without creating a new datasource. */
    async saveWithDialog(doc: DrawingDocument): Promise<boolean> {
        if (doc.saved) return this.save(doc);
        if (this.dialog || this.saveResult) return false;
        await this.requestSave(doc);
        return new Promise(resolve => {
            this.saveResult = resolve;
        });
    }

    /** Cancel the one drawing modal and restore focus through the shared dialog owner. */
    cancelSave(): void {
        if (this.workspaceBusy) return;
        this.dialog = undefined;
        this.closeAfterSave = false;
        this.saveTarget = undefined;
        this.saveDocumentId = '';
        this.saveResult?.(false);
        this.saveResult = undefined;
        this.changed.next();
    }

    /** Rename changes a display name, never a storage or object identity. */
    rename(doc: DrawingDocument, name: string): void {
        name = name.trim();
        if (!name || name.length > 256) throw new Error('Enter a name of 1–256 characters.');
        const previous = doc.name;
        doc.name = name;
        if (!this.persist(doc)) {
            doc.name = previous;
            throw new Error(doc.storageError);
        }
        this.sources.rename(doc.mapId, name);
        this.notify('rename', '');
        this.changed.next();
    }

    /** Capture the current document for the naming form without releasing its editing state. */
    async requestSave(doc = this.activeDocument): Promise<void> {
        if (this.workspaceBusy || !doc) return;
        await this.fieldEditor?.apply(doc.mapId);
        const resume = await doc.quiesceInput?.();
        await doc.mutation;
        resume?.();
        this.saveDocumentId = doc.mapId;
        this.saveTarget = this.captureTarget(doc.mapId);
        this.saveName = doc.name === UNTITLED_DRAWING ? '' : doc.name;
        this.dialog = 'save';
        this.changed.next();
    }

    /** Save the only active document; explicit first Save opens the naming form. */
    async saveWorkspace(): Promise<boolean> {
        const doc = this.saveTarget ? this.assertTarget(this.saveTarget) : this.activeDocument;
        if (!doc || this.workspaceBusy) return false;
        if (!doc.saved) {
            await this.requestSave(doc);
            return false;
        }
        const saved = await this.save(doc);
        if (saved) this.finishSave();
        return saved;
    }

    /** Commit only the document/revisions originally shown in the name dialog. */
    async confirmSave(): Promise<boolean> {
        if (this.workspaceBusy || !this.saveTarget) return false;
        const doc = this.assertTarget(this.saveTarget),
            name = this.saveName.trim();
        if (!name || name.length > 256) return false;
        this.workspaceBusy = 'saving';
        this.changed.next();
        const previousName = doc.name;
        doc.name = name;
        try {
            if (!(await this.save(doc))) {
                doc.name = previousName;
                return false;
            }
            this.sources.rename(doc.mapId, name);
            this.finishSave();
            return true;
        } finally {
            this.workspaceBusy = undefined;
            this.changed.next();
        }
    }

    /** Resolve Editor save callers only after the requested local baseline was committed. */
    private finishSave(): void {
        this.dialog = undefined;
        this.saveTarget = undefined;
        this.saveDocumentId = '';
        this.lastSaveError = '';
        this.notify('save', '');
        this.saveResult?.(true);
        this.saveResult = undefined;
    }

    /** Closing may discard; hiding or collapsing the tray never destroys current work. */
    requestClose(): boolean {
        if (this.workspaceBusy) return false;
        if (this.activeDocument && this.needsDecision(this.activeDocument)) {
            this.saveTarget = this.captureTarget(this.activeId);
            this.dialog = 'close';
            this.changed.next();
            return false;
        }
        return true;
    }

    /** Finalize only the outgoing session. An in-progress switch already owns the next activation. */
    private async releaseSession(switching: boolean): Promise<void> {
        this.fieldEditor?.cancel();
        await this.workspaceSession?.leave(switching);
        this.activate('');
    }

    /** Close a workspace through one domain boundary shared by UI and automation. */
    async releaseWorkspace(doc = this.activeDocument): Promise<void> {
        if (this.activeDocument !== doc || this.switching) return;
        if (!doc) {
            await this.releaseSession(false);
            return;
        }
        if (this.needsDecision(doc)) throw new Error('Save or discard this drawing before closing it.');
        await doc.stopInput?.();
        await doc.mutation;
        await doc.pending;
        if (this.activeDocument !== doc) return;
        if (!doc.saved) {
            // Removing the active source owns the corresponding session release.
            await this.discard(doc);
        } else if (await this.leaveEditor()) {
            this.detachSession(doc);
            await this.releaseSession(false);
        }
    }

    /** Discard is a single-document operation for the active document. */
    async discardCurrent(
        target = this.saveTarget ?? this.captureTarget(),
        signal?: AbortSignal
    ): Promise<boolean> {
        if (!target) return true;
        if (this.workspaceBusy) throw new Error('Finish the current drawing operation.');
        const doc = this.assertTarget(target);
        signal?.throwIfAborted();
        this.workspaceBusy = 'discarding';
        this.changed.next();
        try {
            await doc.stopInput?.();
            await doc.mutation;
            await doc.pending;
            signal?.throwIfAborted();
            if (!(await this.discard(doc))) return false;
            doc.pendingObject = undefined;
            if (this.documents.has(doc.mapId)) this.persist(doc);
            this.finishSave();
            this.closeAfterSave = false;
            return true;
        } finally {
            this.workspaceBusy = undefined;
            this.changed.next();
        }
    }

    /** Scoped notifications recover when the owning condition clears. */
    notify(scope: string, problem: unknown, severity: 'error' | 'warning' = 'error'): void {
        if (problem instanceof DrawingSwitchCancelled) return;
        const text = this.message(problem).replace(/^Error: /, '');
        const previous = this.messages.get(scope);
        if (previous?.text === text && previous.severity === severity) return;
        previous?.ref?.dismiss();
        this.messages.delete(scope);
        const actionId = 'drawing:' + scope;
        delete this.messageActions[actionId];
        if (text) {
            const mapId = scope.split(':')[0],
                doc = this.documents.get(mapId);
            let label: string | undefined;
            if (doc) {
                const storage = scope.endsWith(':storage');
                label = storage ? 'Retry browser save' : 'Open editor';
                this.messageActions[actionId] = async () => {
                    if (this.documents.get(mapId) !== doc) return;
                    if (storage) this.persist(doc);
                    else await this.open(mapId);
                };
            } else if (scope === 'save') {
                label = 'Retry save';
                this.messageActions[actionId] = () => this.requestSave();
            }
            this.messages.set(scope, {
                text,
                severity,
                ref: this.info?.[severity === 'error' ? 'showError' : 'showWarning'](text, {
                    scope: actionId,
                    dedupeKey: actionId,
                    life: 'sticky',
                    ...(label ? {action: {id: actionId, label}} : {})
                })
            });
        }
    }

    /** Coalesce typing without making a native parse a prerequisite for draft recovery. */
    private schedulePersistence(doc: DrawingDocument): void {
        clearTimeout(doc.storageTimer);
        doc.storagePending = true;
        doc.storageTimer = setTimeout(() => this.persist(doc), 250);
    }

    /** Persist GeoJSON revisions and the last explicit local-save baseline. */
    persist(doc: DrawingDocument): boolean {
        clearTimeout(doc.storageTimer);
        const source = this.sources.sources.get(doc.mapId)?.text;
        if (!this.documents.has(doc.mapId) || source === undefined) return false;
        try {
            this.storage.save({
                schemaVersion: 3,
                mapId: doc.mapId,
                name: doc.name,
                source,
                ...(doc.implicit ? {implicit: true} : {}),
                ...(doc.pendingObject ? {pendingObject: doc.pendingObject} : {}),
                ...(doc.draft !== source ? {draft: doc.draft} : {}),
                ...(doc.baseline !== source ? {baseline: doc.baseline} : {}),
                saved: doc.saved
            });
            doc.storageError = '';
        } catch (error) {
            doc.storageError =
                'Browser copy not updated. Copy the draft elsewhere or export a valid file before leaving. ' +
                this.message(error);
        }
        this.notify(doc.mapId + ':storage', doc.storageError);
        doc.storagePending = false;
        this.changed.next();
        return !doc.storageError;
    }

    /** Flush the typing debounce before page exit or background suspension, even if native validation is pending. */
    flushPersistence(): void {
        for (const doc of this.documents.values()) if (doc.storagePending) this.persist(doc);
    }

    /** Autosaved drafts remain recoverable independently of the explicit local-save baseline. */
    get unloadUnsafe(): boolean {
        return [...this.documents.values()].some(
            doc => doc.storagePending || !!doc.storageError || doc.saving || doc.structuredPending
        );
    }

    /** Normalize errors at the document boundary, never in a renderer callback. */
    private message(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
    /** Session shutdown releases editor observers; the provider owns native teardown. */
    ngOnDestroy(): void {
        this.cancelExport();
        this.cancelSave();
        this.flushPersistence();
        this.subscriptions.unsubscribe();
        for (const doc of this.documents.values()) {
            clearTimeout(doc.timer);
            clearTimeout(doc.storageTimer);
            doc.subscription.unsubscribe();
        }
        this.changed.complete();
    }
}
