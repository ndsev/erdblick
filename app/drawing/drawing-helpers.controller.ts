import {Wgs84} from '@ndsev/ndslive-math';
import {ndsCoordinatesFromWgs84} from '../coordinates/nds-coordinate.util';
import {Subject, Subscription} from 'rxjs';
import type {DrawingDocumentsService} from './drawing-documents.service';
import type {
    DrawingControlPage,
    DrawingMeasurementTag,
    DrawingControlRow,
    DrawingHandle,
    DrawingObjectEdit,
    DrawingPosition,
    DrawingTarget
} from './drawing.model';
import {drawingTargetKey} from './drawing-selection.model';

/** Curve controls keep their drag identity but share the edge diamond's helper. */
function helperTarget(target: DrawingTarget): DrawingTarget {
    const edge = target.kind === 'curve' && /^\/erdblick:drawing\/curves\/(\d+)\/[01]$/.exec(target.path);
    return edge ? {...target, kind: 'segment', path: 'segment/' + edge[1], position: undefined} : target;
}

/** One presentation key for an edge, independent of which physical control is selected. */
function helperKey(target: DrawingTarget): string {
    return drawingTargetKey(helperTarget(target));
}

/** One expanded helper keeps a small page, never a document or its history. */
export interface DrawingHelper {
    key: string;
    target: DrawingTarget;
    rows: DrawingControlRow[];
    revision: number;
    offset: number;
    nextOffset: number | null;
    kind: string;
    title: string;
    anchor?: DrawingPosition;
    error: string;
    loading: boolean;
    signature: string;
    generation: number;
    previousOffsets: number[];
    measurementTags: DrawingMeasurementTag[];
    measurementWarnings: string[];
}

/** Shared pending text for a row, including duplicate parent/child representations. */
interface FieldDraft {
    mapId: string;
    objectId: string;
    path: string;
    revision: number;
    row: DrawingControlRow;
    values: Record<string, string[]>;
    nds: Record<string, string[]>;
    deltas: Record<string, string>;
    text?: string;
    error: string;
    stale: boolean;
}

/** Drawing-local presentation and field drafts; accepted edits remain with Documents/CodeMirror. */
export class DrawingHelpersController {
    readonly changed = new Subject<void>();
    readonly highlightChanged = new Subject<void>();
    readonly focusRequested = new Subject<string>();
    helper?: DrawingHelper;
    highlight?: DrawingTarget;
    provisional?: {mapId: string; objectId: string; path: string; position: DrawingPosition};
    private draft?: FieldDraft;
    private applying?: Promise<void>;
    private readonly cache = new Map<string, Promise<DrawingControlPage>>();
    private readonly subscription: Subscription;
    private activeId = '';
    private selectedControl?: {signature: string; handle?: DrawingHandle};
    private selectedHandles: DrawingHandle[] = [];
    private alive = true;
    get busy(): boolean {
        return !!this.applying;
    }
    get hasOpen(): boolean {
        return !!this.helper;
    }
    get draftError(): string {
        return this.draft?.error ?? '';
    }
    get draftText(): string {
        return this.draft
            ? JSON.stringify({
                  ...this.draft.values,
                  ...(this.draft.text !== undefined ? {text: this.draft.text} : {})
              })
            : '';
    }
    /** Keep a stale/hidden row recoverable when a structural edit removed its address. */
    orphanDraft(mapId: string, objectId: string, rows: DrawingControlRow[]): boolean {
        return (
            this.draft?.mapId === mapId &&
            this.draft.objectId === objectId &&
            !rows.some(row => row.path === this.draft!.path)
        );
    }

    /** Register the one field writer with existing Save/switch ownership. */
    constructor(
        private readonly documents: DrawingDocumentsService,
        private readonly popoversEnabled: () => boolean
    ) {
        documents.fieldEditor = this;
        this.subscription = documents.changed.subscribe(() => this.synchronize());
    }

    /** An open field edit contributes to Unsaved without creating a second recovered source. */
    pending(mapId: string): boolean {
        return this.draft?.mapId === mapId;
    }

    /** Refresh totals without closing the helper or replacing its draft. */
    refreshMeasurements(): void {
        this.cache.clear();
        if (this.helper) {
            this.helper.signature = '';
            void this.load(this.helper);
        }
    }

    /** Same object/revision pages are shared by aggregate and child controls. */
    page(
        mapId: string,
        objectId: string,
        revision: number,
        offset = 0,
        targetPath = ''
    ): Promise<DrawingControlPage> {
        const key = JSON.stringify([mapId, objectId, revision, offset, targetPath]);
        let task = this.cache.get(key);
        if (!task) {
            task = this.documents.sources.controls(mapId, {
                id: objectId,
                revision,
                offset,
                count: 50,
                targetPath,
                measurements: true
            });
            this.cache.set(key, task);
            while (this.cache.size > 24) this.cache.delete(this.cache.keys().next().value!);
            void task.catch(() => {
                if (this.cache.get(key) === task) this.cache.delete(key);
            });
        }
        return task;
    }

    /** Enter and first selection open the same single anchored helper. */
    openSelection(focus = true, explicit = false): void {
        this.synchronize();
        const target = this.documents.selection.primary;
        if (!target) return;
        this.open(target, explicit);
        if (focus && this.isOpen(target)) this.focusRequested.next(helperKey(target));
    }

    /** Opening is a bounded read; a new target retires the previous helper. */
    open(target: DrawingTarget, explicit = false): void {
        // The row command is one-shot. Subsequent selections still use the preference.
        if (!explicit && !this.popoversEnabled()) return;
        target = helperTarget(target);
        const key = drawingTargetKey(target);
        if (this.helper?.key === key) return;
        this.dismiss();
        const helper: DrawingHelper = {
            key,
            target,
            rows: [],
            revision: 0,
            offset: 0,
            nextOffset: null,
            kind: '',
            title:
                target.kind === 'object'
                    ? 'Drawing'
                    : target.kind === 'annotation'
                      ? 'Label'
                      : target.kind === 'segment'
                        ? 'Edge'
                        : 'Vertex',
            anchor: target.position,
            error: '',
            loading: false,
            signature: '',
            generation: 0,
            previousOffsets: [],
            measurementTags: [],
            measurementWarnings: []
        };
        this.helper = helper;
        void this.load(helper);
        this.changed.next();
    }

    /** Report the shared edge helper for its diamond and either curve control. */
    isOpen(target: DrawingTarget): boolean {
        return this.helper?.key === helperKey(target);
    }

    /** Dismiss unapplied fields, retaining the selected target and accepted edits. */
    dismiss(key?: string): void {
        if (key && this.helper?.key !== key) return;
        if (this.helper) ++this.helper.generation;
        this.helper = undefined;
        this.cancel();
        this.setHighlight();
        this.changed.next();
    }

    /** Reset only pending fields; dirty text must never later apply from a hidden helper. */
    cancel(): void {
        const changed = !!this.draft;
        this.draft = undefined;
        if (changed) this.documents.changed.next();
        this.changed.next();
    }

    /** Determine whether a selection contains the row whose fields are being edited. */
    private represents(target: DrawingTarget, draft: FieldDraft): boolean {
        return (
            target.mapId === draft.mapId &&
            target.objectId === draft.objectId &&
            (target.kind === 'object' ||
                target.path === draft.path ||
                draft.row.targets.some(item => item.path === target.path))
        );
    }

    /** Valid field edits commit before changing targets; invalid input remains visible. */
    async prepareSelection(target: DrawingTarget): Promise<void> {
        if (this.draft && !this.represents(target, this.draft)) await this.apply(this.draft.mapId);
    }

    /** Structured operations cannot silently discard a pending helper through tool quiescence. */
    guardEdit(mapId: string): void {
        if (this.pending(mapId) && !this.applying)
            throw new Error('Apply or reset the pending fields before editing this document.');
    }

    /** One writer prevents a pointer drag from overwriting an unfinished typed coordinate. */
    guardGesture(): boolean {
        if (!this.draft && !this.applying) return true;
        this.documents.notify('fields', 'Apply or reset the pending fields before dragging.', 'warning');
        return false;
    }

    /** Begin a single row draft; a curve row includes both controls atomically. */
    private begin(
        mapId: string,
        objectId: string,
        revision: number,
        row: DrawingControlRow
    ): FieldDraft | undefined {
        if (this.applying || this.provisional) {
            this.documents.notify('fields', 'Finish the active drag before typing coordinates.', 'warning');
            return;
        }
        if (
            this.draft &&
            (this.draft.mapId !== mapId || this.draft.objectId !== objectId || this.draft.path !== row.path)
        ) {
            this.documents.notify('fields', 'Apply or reset the other pending fields first.', 'warning');
            return;
        }
        if (!this.draft) {
            this.draft = {
                mapId,
                objectId,
                revision,
                path: row.path,
                row,
                values: Object.fromEntries(row.fields.map(field => [field.path, [...field.values]])),
                deltas: {},
                nds: {},
                text: row.text,
                error: '',
                stale: false
            };
            this.documents.changed.next();
        }
        return this.draft;
    }

    /** Display mode belongs to the helper owner. Only an edited axis is quantized. */
    readonly coordinateModes = ['WGS', 'NDS'];
    coordinateMode: 'WGS' | 'NDS' = 'WGS';
    setCoordinateMode(mode: 'WGS' | 'NDS'): void {
        if (this.draft?.error || !mode) return;
        this.coordinateMode = mode;
        if (this.draft) this.draft.nds = {};
        this.changed.next();
    }

    /** Update a numeric lexeme locally; intermediate input never reaches native geometry. */
    input(
        mapId: string,
        objectId: string,
        revision: number,
        row: DrawingControlRow,
        path: string,
        axis: number,
        value: string
    ): void {
        const draft = this.begin(mapId, objectId, revision, row);
        if (!draft) return;
        if (axis < 2 && this.coordinateMode === 'NDS') {
            (draft.nds[path] ??= [])[axis] = value;
            const degrees = Wgs84.fromNdsCoordinates(axis === 0 ? Number(value) : 0, axis === 1 ? Number(value) : 0);
            draft.values[path][axis] = String(axis === 0 ? degrees.longitude() : degrees.latitude());
        } else draft.values[path][axis] = value;
        draft.error = this.validate(draft);
        this.changed.next();
    }

    /** Delta altitude shares the same row draft and commits an ordinary absolute XYZ value. */
    inputDelta(
        mapId: string,
        objectId: string,
        revision: number,
        row: DrawingControlRow,
        path: string,
        value: string | undefined
    ): void {
        const draft = this.begin(mapId, objectId, revision, row);
        if (!draft) return;
        if (value === undefined) delete draft.deltas[path];
        else {
            draft.deltas[path] = value;
            const base = Number(row.fields.find(field => field.path === path)?.values[2] ?? 0);
            draft.values[path][2] = String(base + Number(value));
        }
        draft.error = this.validate(draft);
        this.changed.next();
    }
    /** Duplicate aggregate/child rows share the altitude-input mode as well as its value. */
    delta(mapId: string, objectId: string, row: DrawingControlRow, path: string): string | undefined {
        return this.isDirty(mapId, objectId, row) ? this.draft?.deltas[path] : undefined;
    }

    /** Keep annotation input as plain text and validate its UTF-8 encoded byte length. */
    inputText(
        mapId: string,
        objectId: string,
        revision: number,
        row: DrawingControlRow,
        value: string
    ): void {
        const draft = this.begin(mapId, objectId, revision, row);
        if (!draft) return;
        draft.text = value;
        draft.error = this.validate(draft);
        this.changed.next();
    }

    /** Give duplicate field components the same draft or immediate drag position. */
    values(mapId: string, objectId: string, row: DrawingControlRow, path: string): readonly string[] {
        const values = this.wgsValues(mapId, objectId, row, path);
        if (this.coordinateMode === 'WGS' || values.length < 2) return values;
        const nds = ndsCoordinatesFromWgs84(Number(values[0]), Number(values[1]));
        const input = this.isDirty(mapId, objectId, row) ? this.draft?.nds[path] : undefined;
        return [input?.[0] ?? String(nds[0]), input?.[1] ?? String(nds[1]), ...values.slice(2)];
    }

    private wgsValues(mapId: string, objectId: string, row: DrawingControlRow, path: string): readonly string[] {
        if (this.draft?.mapId === mapId && this.draft.objectId === objectId && this.draft.path === row.path)
            return this.draft.values[path] ?? [];
        const live = this.provisional;
        if (live?.mapId === mapId && live.objectId === objectId && live.path === path)
            return live.position.map(String);
        const field = row.fields.find(field => field.path === path);
        if (
            live?.mapId === mapId &&
            live.objectId === objectId &&
            field?.altitudePeers?.includes(live.path + '/2')
        )
            return [field.values[0], field.values[1], String(live.position[2] ?? 0)];
        return field?.values ?? [];
    }

    /** Resolve text using the same draft as the map helpers. */
    text(mapId: string, objectId: string, row: DrawingControlRow): string {
        return this.isDirty(mapId, objectId, row) ? (this.draft?.text ?? '') : (row.text ?? '');
    }
    /** Scope Apply/Reset and error messages to their shared semantic row. */
    isDirty(mapId: string, objectId: string, row: DrawingControlRow): boolean {
        return (
            this.draft?.mapId === mapId && this.draft.objectId === objectId && this.draft.path === row.path
        );
    }
    /** Expose validation without raising a toast for every keystroke. */
    error(mapId: string, objectId: string, row: DrawingControlRow): string {
        return this.isDirty(mapId, objectId, row) ? (this.draft?.error ?? '') : '';
    }

    /** Check syntax/ranges locally while retaining native validation as the acceptance boundary. */
    private validate(draft: FieldDraft): string {
        if (draft.stale) return 'This object changed. Reset these fields before editing the new revision.';
        for (const pair of Object.values(draft.nds)) {
            if (pair.some((text, axis) => !/^-?\d+$/.test(text) ||
                Number(text) < -(2 ** (31 - axis)) || Number(text) >= 2 ** (31 - axis)))
                return 'Enter a signed 32-bit NDS X and a signed 31-bit NDS Y.';
        }
        if (Object.values(draft.deltas).some(value => !value.trim() || !Number.isFinite(Number(value))))
            return 'Enter a finite altitude change.';
        for (const values of Object.values(draft.values)) {
            for (let axis = 0; axis < 3; ++axis) {
                const text = values[axis] ?? '';
                if (
                    !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text) ||
                    !Number.isFinite(Number(text))
                )
                    return 'Enter a finite number for every coordinate.';
                if (axis < 2 && Math.abs(Number(text)) > (axis === 0 ? 180 : 90))
                    return axis === 0
                        ? 'Longitude must be between −180° and 180°.'
                        : 'Latitude must be between −90° and 90°.';
            }
        }
        if (draft.text !== undefined && new TextEncoder().encode(draft.text).length > 4096)
            return 'A label supports at most 4,096 UTF-8 bytes.';
        return '';
    }

    /** Apply exactly one atomic row transaction through the current document/history owner. */
    apply(mapId?: string): Promise<void> {
        if (this.applying) return this.applying;
        const draft = this.draft;
        if (!draft || (mapId && draft.mapId !== mapId)) return Promise.resolve();
        const task = Promise.resolve().then(async () => {
            draft.error = this.validate(draft);
            if (draft.error) throw new Error(draft.error);
            const doc = this.documents.documents.get(draft.mapId);
            if (!doc || this.documents.activeId !== draft.mapId)
                throw new Error('The active drawing changed.');
            const operations: DrawingObjectEdit[] = [];
            for (const field of draft.row.fields) {
                const values = draft.values[field.path];
                if (values.some((value, axis) => value !== field.values[axis]))
                    operations.push({
                        type: 'setExact',
                        id: draft.objectId,
                        path: field.path,
                        text: '[' + values.join(',') + ']'
                    });
            }
            if (draft.text !== draft.row.text)
                operations.push({
                    type: 'setExact',
                    id: draft.objectId,
                    path: draft.path,
                    text: JSON.stringify(draft.text ?? '')
                });
            if (operations.length) await this.documents.objectEdit(doc, operations, draft.revision, true);
            if (this.draft === draft) this.draft = undefined;
            this.documents.notify('fields', '');
        });
        this.applying = task.finally(() => {
            this.applying = undefined;
            this.documents.changed.next();
            this.synchronize();
            this.changed.next();
        });
        this.changed.next();
        return this.applying;
    }

    /** UI commands report errors through the existing notification service. */
    async applyFromUi(): Promise<void> {
        try {
            await this.apply();
        } catch (error) {
            if (this.draft) this.draft.error = String(error);
            this.documents.notify('fields', error);
            this.changed.next();
        }
    }

    /** Bend/Straighten and vertex edits share the ordinary native transaction boundary. */
    async action(
        mapId: string,
        objectId: string,
        revision: number,
        row: DrawingControlRow,
        type: 'curve' | 'insertVertex' | 'deleteVertex'
    ): Promise<void> {
        if (!this.guardGesture()) return;
        const doc = this.documents.documents.get(mapId);
        if (!doc) return;
        const operation: DrawingObjectEdit | undefined =
            type === 'curve' && row.curve
                ? {type: 'curve', id: objectId, index: row.curve.index, enabled: !row.curve.enabled}
                : type !== 'curve' && row.vertexEdit
                  ? {type, id: objectId, ...row.vertexEdit}
                  : undefined;
        if (!operation) return;
        try {
            await this.documents.objectEdit(doc, [operation], revision, true);
        } catch (error) {
            this.documents.notify('fields', error);
        }
    }

    /** Row focus is a transient highlight, independent of persistent selection and inspection. */
    setHighlight(target?: DrawingTarget): void {
        this.highlight = target;
        this.highlightChanged.next();
    }

    /** Drag values are shared directly; no control-page request is made on movement. */
    preview(value?: {mapId: string; objectId: string; path: string; position: DrawingPosition}): void {
        this.provisional = value;
        this.changed.next();
    }

    /** Bound each aggregate page and keep the helper expanded during navigation. */
    pageHelper(helper: DrawingHelper, direction: number): void {
        if (direction > 0) {
            if (helper.nextOffset === null) return;
            helper.previousOffsets.push(helper.offset);
            helper.offset = helper.nextOffset;
        } else helper.offset = helper.previousOffsets.pop() ?? 0;
        helper.signature = '';
        void this.load(helper);
    }

    /** Reconcile accepted revisions and selection without stealing focus. */
    private synchronize(): void {
        if (!this.alive) return;
        if (this.activeId !== this.documents.activeId) {
            this.activeId = this.documents.activeId;
            this.dismiss();
            this.cache.clear();
            this.selectedControl = undefined;
        }
        const draft = this.draft;
        if (
            draft &&
            !this.applying &&
            this.documents.sources.sources.get(draft.mapId)?.summary.revision !== draft.revision
        ) {
            draft.stale = true;
            draft.error = this.validate(draft);
        }
        const target = this.documents.selection.primary;
        if (this.helper && (!target || this.helper.key !== helperKey(target))) this.dismiss();
        this.refreshSelectedControls();
        if (this.helper) void this.load(this.helper);
        this.changed.next();
    }

    /** Load only a bounded control page and reject responses belonging to a retired helper. */
    private async load(helper: DrawingHelper): Promise<void> {
        const revision = this.documents.sources.sources.get(helper.target.mapId)?.summary.revision;
        if (revision === undefined) return;
        const signature = JSON.stringify([revision, helper.offset, helper.target.path]);
        if (helper.signature === signature) return;
        helper.signature = signature;
        helper.loading = true;
        helper.error = '';
        helper.measurementTags = [];
        helper.measurementWarnings = [];
        const generation = ++helper.generation;
        try {
            const page = await this.page(
                helper.target.mapId,
                helper.target.objectId,
                revision,
                helper.offset,
                helper.target.kind === 'object' ? '' : helper.target.path
            );
            if (!this.alive || generation !== helper.generation || this.helper !== helper) return;
            helper.rows = page.entries;
            helper.revision = page.revision;
            helper.nextOffset = page.nextOffset;
            helper.kind = page.kind;
            helper.measurementTags = page.measurementTags ?? [];
            helper.measurementWarnings = page.measurementWarnings ?? [];
            const row = page.entries[0];
            helper.anchor =
                helper.target.kind === 'object'
                    ? (helper.anchor ?? row?.position)
                    : (row?.targets.find(target => target.path === helper.target.path)?.position ??
                      row?.position);
            const type = page.kind === 'ordinary' ? page.geometryType || 'Geometry' : page.kind;
            // The default description written by the placement tool is the lowercase kind.
            const name = page.name !== type ? page.name : undefined;
            if (page.kind === 'annotation') helper.title = row?.text || name || 'Label';
            else if (helper.target.kind === 'object')
                helper.title = name || type.charAt(0).toUpperCase() + type.slice(1);
            else if (row) helper.title = row.label;
        } catch (error) {
            if (generation === helper.generation) helper.error = String(error);
        } finally {
            if (generation === helper.generation) {
                helper.loading = false;
                this.changed.next();
            }
        }
    }

    /** Cache one selected child descriptor even while its helper is dismissed. */
    private refreshSelectedControls(): void {
        const target = this.documents.selection.primary;
        if (!target || target.kind === 'object') {
            if (this.selectedControl) {
                this.selectedControl = undefined;
                this.publishSelectedControl();
            }
            return;
        }
        const revision = this.documents.sources.sources.get(target.mapId)?.summary.revision;
        if (revision === undefined) return;
        const signature = JSON.stringify([drawingTargetKey(target), revision]);
        if (this.selectedControl?.signature === signature) return;
        const entry: {signature: string; handle?: DrawingHandle} = {signature};
        this.selectedControl = entry;
        void this.page(target.mapId, target.objectId, revision, 0, target.path)
            .then(page => {
                if (!this.alive || this.selectedControl !== entry) return;
                const handle = page.entries
                    .flatMap(row => row.targets)
                    .find(handle => handle.path === target.path);
                entry.handle = handle
                    ? {...handle, mapId: target.mapId, objectId: target.objectId}
                    : undefined;
                this.publishSelectedControl();
            })
            .catch(() => {
                if (this.selectedControl === entry) {
                    entry.handle = undefined;
                    this.publishSelectedControl();
                }
            });
    }
    /** Reuse one stable handle array until the native descriptor changes. */
    private publishSelectedControl(): void {
        this.selectedHandles = this.selectedControl?.handle ? [this.selectedControl.handle] : [];
        this.highlightChanged.next();
    }
    /** The renderer consumes a bounded descriptor, never another selection set. */
    handles(): DrawingHandle[] {
        return this.selectedHandles;
    }

    /** Release the optional field-writer registration and all pending UI resources. */
    destroy(): void {
        this.alive = false;
        this.subscription.unsubscribe();
        this.cache.clear();
        this.selectedControl = undefined;
        this.selectedHandles = [];
        this.dismiss();
        if (this.documents.fieldEditor === this) this.documents.fieldEditor = undefined;
        this.changed.complete();
        this.highlightChanged.complete();
        this.focusRequested.complete();
    }
}
