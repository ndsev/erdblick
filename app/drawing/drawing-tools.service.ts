import type {DrawingDocument} from './drawing-documents.service';
import {DrawingHelpersController} from './drawing-helpers.controller';
import {drawingTargetKey} from './drawing-selection.model';
import type {DrawingTarget} from './drawing.model';
import {InspectionSelectionService} from '../inspection/inspection-selection.service';
import {
    drawingActions,
    drawingPositionSchema,
    drawingTargetSchema,
    drawingDocumentTargetSchema,
    drawingCoordinateSchema
} from './drawing-action.util';
import {z} from 'zod';
import {boundedCollection, rejectAction} from '../action/action.model';
import type {AppActionContributor, AppActionRegistration} from '../action/action-contributor.model';
import {Injectable, OnDestroy, Optional} from '@angular/core';
import {Subject, Subscription} from 'rxjs';
import {coreLib} from '../integrations/wasm.adapter';
import {MapViewService, ViewRecalculationReason} from '../mapview/mapview.service';
import {MapViewState} from '../mapview/mapview.state';
import {DrawingDocumentsService} from './drawing-documents.service';
import {VirtualSourceService} from './virtual-source.service';
import {DrawingState} from './drawing.state';
import type {DrawingInputHistory} from './drawing-history.model';
import {
    DRAWING_UNITS,
    placementTool,
    DrawingUnit,
    EMPTY_DRAWING,
    DrawingTool,
    DrawingPosition,
    DrawingHandle,
    DrawingAuthoring,
    DrawingObject,
    DrawingObjectEdit,
    DrawingPreviewRequest,
    DrawingReply,
    DrawingMeasurements,
    recognizedDrawingAuthoring
} from './drawing.model';
import {
    drawingUnitSchema,
    drawingMeasurementFamily,
    drawingMeasurementSchema,
    drawingMeasurementPreferencesSchema,
    DrawingMeasurementFamily,
    effectiveDrawingMeasurements
} from './drawing-measurements.util';

const drawingToolModeSchema = z.enum([
    'select',
    'polyline',
    'distance',
    'area',
    'angle',
    'pen',
    'point',
    'polygon',
    'ellipse',
    'annotation'
]);
const drawingToolStatusSchema = z.object({
    viewId: z.string(),
    measurementBasis: z.enum(['ground', 'physical']),
    active: z.boolean(),
    snap: z.boolean(),
    mode: drawingToolModeSchema,
    interaction: z.enum(['select', 'draw', 'edit']),
    visible: z.boolean(),
    editingPopovers: z.boolean(),
    color: z.string(),
    unit: drawingUnitSchema,
    placementHint: z.string(),
    measurements: drawingMeasurementSchema,
    measurementDefaults: drawingMeasurementPreferencesSchema,
    activeTarget: drawingDocumentTargetSchema.nullable(),
    pointCount: z.number(),
    pendingObject: z.boolean(),
    pendingFields: z.boolean(),
    annotationPrompt: z.boolean(),
    canResume: z.boolean(),
    canContinue: z.boolean(),
    undo: z.boolean(),
    redo: z.boolean(),
    busy: z.boolean(),
    error: z.string(),
    trayVisible: z.boolean(),
    trayCollapsed: z.boolean(),
    snapTarget: z.string(),
    resolvedPosition: drawingCoordinateSchema.nullable().optional()
});

/** One drawing workspace follows map focus; only provisional gestures belong to a canvas. */
@Injectable({providedIn: 'root'})
export class DrawingToolsService implements OnDestroy, AppActionContributor {
    readonly helpers: DrawingHelpersController;
    readonly changed = new Subject<void>();
    readonly readoutChanged = new Subject<void>();
    readonly surfacesChanged = new Subject<void>();
    workspaceOpen = false;
    toolChoice?: {
        previous: string;
        requested: string;
        resolve(answer: 'resume' | 'discard' | 'cancel'): void;
    };
    active = false;
    clearing = false;
    get viewId(): string {
        return this.viewState.viewIds.includes(this.viewState.focusedViewIdState.value)
            ? this.viewState.focusedViewIdState.value
            : (this.viewState.viewIds[0] ?? '');
    }
    private presentationViewId = '';
    points: DrawingPosition[] = [];
    cursor?: DrawingPosition;
    totalMeters = 0;
    tailMeters = 0;
    private readonly errors = {input: '', document: '', preview: ''};
    get error(): string {
        return this.errors.document || this.errors.preview || this.errors.input;
    }
    mode: DrawingTool = 'polyline';
    color = '#ff8a24';
    get space(): '2d' | '3d' {
        return this.viewState.mode2dState.getValue(
            this.viewId || this.viewState.viewIdAt(this.viewState.focusedView)
        )
            ? '2d'
            : '3d';
    }
    get measurementBasis(): 'ground' | 'physical' {
        return this.space === '2d' ? 'ground' : 'physical';
    }
    private previousBasis: 'ground' | 'physical';
    private previousCompatibleView: boolean;
    placementHint = '';
    metricsHint = '';
    heightEdit?: {
        path: string;
        original: DrawingPosition;
        position: DrawingPosition;
        target:
            | {kind: 'placement'; identity: string; index: number}
            | {kind: 'object'; mapId: string; id: string; revision: number};
    };
    get snapGeometry(): boolean {
        return this.state.snapGeometry.value;
    }
    set snapGeometry(value: boolean) {
        this.state.snapGeometry.next(value);
    }
    /** Selection may retain read-only handles without owning drawing input. */
    get interaction(): 'select' | 'draw' | 'edit' {
        return !this.active ? 'select' : this.editing ? 'edit' : this.mode === 'select' ? 'select' : 'draw';
    }
    get statusLabel(): string {
        return this.interaction === 'edit'
            ? 'Editing vertices'
            : this.interaction === 'draw'
              ? 'Drawing ' + this.mode
              : this.editing
                ? 'Selected'
                : this.points.length && !this.completeShape
                  ? 'Drawing paused'
                  : 'Select / inspect';
    }
    private starting?: Promise<void>;
    private transition?: Promise<void>;
    get preparing(): boolean {
        return !!this.starting || !!this.transition || !!this.curveTransition;
    }
    annotation = '';
    annotationPrompt = false;
    snapTarget = '';
    private colorTimer?: ReturnType<typeof setTimeout>;
    private colorPending?: {mapId: string; id: string; color: string; revision: number};
    private colorWork?: Promise<void>;
    editing?: {mapId: string; object: DrawingObject; fieldsOnly?: boolean; readOnly?: boolean};
    handles: DrawingHandle[] = [];
    private curveTransition?: Promise<void>;
    private continuation?: {mode: DrawingTool; mapId: string; id: string};
    private continuedAuthor?: DrawingAuthoring;
    private placementMeasurementsEnabled?: boolean;
    private measurementSelection?: {mapId: string; object: DrawingObject; geometryType: string};
    private measurementSelectionKey = '';
    measurementBusy = false;
    private curves: DrawingAuthoring['curves'] = {};
    private strokeTolerance?: number;
    private editingRefresh?: Promise<void>;
    private editGesture?: {
        target?: DrawingTarget;
        path: string;
        start: DrawingPosition;
        position: DrawingPosition;
        revision: number;
        placement?: boolean;
    };
    private handlePress?: {
        handle: DrawingHandle;
        shift: boolean;
        start: DrawingPosition;
        point: DrawingPosition;
        moved: boolean;
        released: boolean;
        viewId: string;
        ready: boolean;
        active: boolean;
    };
    private focusedHandlePath = '';
    private objectId?: string;
    private objectIdentity: string = crypto.randomUUID();
    shift = false;
    areaSquareMeters: number | null = null;
    angleDegrees: number | null = null;
    perimeterMeters = 0;
    private rawCursor?: DrawingPosition;
    private dragging = false;
    private committedId?: string;
    private previewId?: string;
    private queue = Promise.resolve();
    private previewQueue = Promise.resolve();
    private committedPending: {
        text: string;
        generation: number;
        mode: DrawingTool;
        identity: string;
        color: string;
        strokeToleranceMeters?: number;
    }[] = [];
    private previewPending?: {
        text: string;
        generation: number;
        viewId: string;
        target?: {mapTileKey: string; featureId: string};
    };
    private previewLabelReplacement?: {
        viewId: string;
        target: {mapTileKey: string; featureId: string};
        previewMapTileKey: string;
    };
    private committedFlushing = false;
    private previewFlushing = false;
    private committedText = '';
    private previewText = '';
    private generation = 0;
    private previewEpoch = 0;
    private inputEpoch = 0;
    private destroyed = false;
    private closing?: Promise<void>;
    private clearingTask?: Promise<void>;
    private frame?: number;
    private readonly subscriptions = new Subscription();

    /** Install semantic input hooks without coupling Deck to an Angular document owner. */
    constructor(
        public readonly state: DrawingState,
        private readonly sources: VirtualSourceService,
        private readonly docs: DrawingDocumentsService,
        private readonly views: MapViewService,
        private readonly viewState: MapViewState,
        @Optional() private readonly inspection?: InspectionSelectionService
    ) {
        docs.workspaceSession = {
            enter: () => this.enterWorkspace(),
            leave: switching => (this.closing ??= this.closeMeasurement(switching).finally(() => {
                this.closing = undefined;
            }))
        };
        if (docs.activeId) this.enterWorkspace();
        this.helpers = new DrawingHelpersController(docs, () => state.editingPopovers.value);
        this.subscriptions.add(this.helpers.highlightChanged.subscribe(() => views.drawingChanged.next()));
        this.previousBasis = this.measurementBasis;
        this.previousCompatibleView = this.compatibleView;
        this.subscriptions.add(this.changed.subscribe(() => views.drawingChanged.next()));
        views.drawingInput = {
            labelReplacement: viewId =>
                this.previewLabelReplacement?.viewId === viewId ? this.previewLabelReplacement : undefined,
            configuration: viewId =>
                viewId === this.viewId && this.compatibleView
                    ? {
                          epoch: this.inputEpoch,
                          freehand: this.mode === 'pen',
                          active: this.active,
                          capturing:
                              !!this.handlePress || !!this.editGesture || !!this.heightEdit || this.dragging,
                          placing: this.active && (this.mode !== 'select' || this.placingVertex),
                          cursor:
                              this.heightEdit
                                  ? 'ns-resize'
                                  : this.placingVertex
                                    ? 'crosshair'
                                    : this.mode === 'annotation'
                                      ? 'text'
                                      : this.mode === 'select'
                                        ? this.editGesture
                                            ? 'grabbing'
                                            : 'default'
                                        : 'crosshair',
                          snap: this.snapGeometry,
                          tolerance: 10,
                          excludeEditedObject: !!this.editing,
                          excludeFeatureId: this.editing?.object.id
                              ? 'DrawingFeature.' + this.editing.object.id
                              : undefined,
                          excludeMapId: this.editing?.mapId,
                          previewMapId: this.previewId,
                          snapEligible: this.canSnapPosition,
                          heightDrag: this.heightEdit?.original,
                          heightHandles: this.active && this.space === '3d',
                          fallbackHeight:
                              (this.heightEdit?.original ??
                                  this.editGesture?.start ??
                                  this.handlePress?.start ??
                                  (this.mode === 'select'
                                      ? this.docs.selection.primary?.position
                                      : undefined))?.[2] ?? 0,
                          handles: this.displayHandles
                      }
                    : undefined,
            placementHint: message => {
                if (this.placementHint !== message) {
                    this.placementHint = message;
                    this.readoutChanged.next();
                }
            },
            diagnostic: message => this.docs.notify('snap', message),
            snapTarget: target => {
                if (this.snapTarget !== target) {
                    this.snapTarget = target;
                    this.changed.next();
                }
            },
            select: (viewId, targets, position) => this.selectPicked(viewId, targets, position),
            editAction: (viewId, target) => this.drawingIdentity(target) ? () => {
                if (!this.viewState.viewIds.includes(viewId)) return;
                this.viewState.focusedViewIdState.next(viewId);
                void this.selectPicked(viewId, [target], undefined, true);
            } : undefined,
            click: (viewId, point, shift) => this.click(viewId, point, shift),
            move: (viewId, point, shift) => this.move(viewId, point, shift),
            down: (viewId, point, shift, handle) => this.down(viewId, point, shift, handle),
            up: (viewId, point) => this.up(viewId, point),
            cancel: viewId => {
                if (viewId === this.viewId) this.cancelGesture();
            },
            leave: viewId => {
                if (viewId === this.viewId) this.move(viewId, undefined);
            }
        };
        this.presentationViewId = this.viewId;
        this.subscriptions.add(viewState.viewIdsState.subscribe(() => this.followFocusedView()));
        this.subscriptions.add(viewState.focusedViewIdState.subscribe(() => this.followFocusedView()));
        this.subscriptions.add(
            sources.recovered.subscribe(id => {
                if (id === this.previewId)
                    this.restrictView(id, this.active || this.editGesture ? this.viewId : '');
                if (id === this.editing?.mapId) {
                    this.cancelGesture();
                    this.editing = undefined;
                    this.handles = [];
                    this.docs.notify('drag', 'Drawing recovered. Select the object again before dragging.', 'warning');
                }
            })
        );
        this.subscriptions.add(
            views.viewStateChanged.subscribe(reason => {
                if (reason !== ViewRecalculationReason.Viewport) return;
                const compatible = this.compatibleView;
                const basisChanged = this.previousBasis !== this.measurementBasis;
                // Reproject visible drawing aids, but a camera pan alone changes
                // neither the tool palette nor the renderer’s drawing layers.
                if (!basisChanged && this.previousCompatibleView === compatible && !this.active &&
                    !this.cursor && !this.editGesture && !this.handles.length && !this.helpers.helper &&
                    !this.annotationPrompt) return;
                this.previousCompatibleView = compatible;
                if (basisChanged) {
                    const active = this.active;
                    this.resetProvisionalGeometry();
                    this.active = active && compatible;
                    this.previousBasis = this.measurementBasis;
                    this.measurementSelectionKey = '';
                    void this.refreshMeasurementSelection();
                }
                this.docs.notify(
                    'view',
                    compatible
                        ? ''
                        : 'Pointer drawing is unavailable in this view. Select a map view to continue.', 'warning'
                );
                if (this.cursor || this.editGesture) this.publishPreview();
                this.changed.next();
            })
        );
        this.subscriptions.add(
            docs.changed.subscribe(() => {
                if (
                    this.editing &&
                    !this.editGesture &&
                    this.sources.sources.get(this.editing.mapId)?.summary.revision !==
                        this.editing.object.revision
                )
                    void this.refreshEditing();
                if (!docs.trayVisible) this.highlight('');
                void this.refreshMeasurementSelection();
            })
        );
        const refreshMeasurements = () => {
            const {enabled, ...options} = state.measurementPreferences.value;
            if (this.sources.setMeasurementSettings({...options, unit: state.unit.value})) {
                this.helpers.refreshMeasurements();
                this.publishPreview();
            }
            this.changed.next();
        };
        this.subscriptions.add(state.unit.subscribe(refreshMeasurements));
        this.subscriptions.add(state.measurementPreferences.subscribe(refreshMeasurements));
        this.subscriptions.add(
            state.editingPopovers.subscribe(enabled => {
                if (!enabled) this.helpers.dismiss();
                else if (this.editing && this.active) this.helpers.openSelection(false);
                this.changed.next();
            })
        );
    }

    /** Select local geometry through the shared document and editing transition. */
    private drawingIdentity(target: {mapTileKey: string; featureId: string}) {
        if (!target.featureId.startsWith('DrawingFeature.') || !this.sources.ownsKey(target.mapTileKey))
            return undefined;
        return {
            mapId: coreLib.parseMapPartitionKey(target.mapTileKey)[0],
            id: target.featureId.slice('DrawingFeature.'.length).split(':')[0]
        };
    }

    private async selectPicked(
        viewId: string,
        targets: {mapTileKey: string; featureId: string}[],
        position?: DrawingPosition,
        explicit = false
    ): Promise<boolean> {
        const edit =
            this.active &&
            this.workspaceOpen &&
            this.compatibleView &&
            this.mode === 'select' &&
            viewId === this.viewId;
        const epoch = this.inputEpoch;
        for (const target of targets) {
            const identity = this.drawingIdentity(target);
            if (!identity) continue;
            const {mapId, id} = identity;
            if (!this.docs.documents.has(mapId)) continue;
            // Local drawing clicks never fall through to ordinary feature inspection.
            if ((this.active && !edit && !explicit) || this.docs.workspaceBusy) return true;
            try {
                if (explicit && this.active && !edit) {
                    if (mapId === this.docs.activeId && this.points.length && !this.completeShape) {
                        this.docs.notify('incomplete', 'Finish or clear the incomplete object before editing another.');
                        return true;
                    }
                    await this.pause(false, true);
                }
                if (!(await this.docs.leaveEditor(true))) return true;
                const branch = await this.sources.branch(mapId, {id, count: 1});
                if (epoch !== this.inputEpoch || this.destroyed) return true;
                const annotation = branch.object?.feature['erdblick:drawing']?.kind === 'annotation';
                await this.docs.selectTarget(
                    {
                        mapId,
                        objectId: id,
                        kind: annotation ? 'annotation' : 'object',
                        path: annotation ? '/erdblick:drawing/text' : '',
                        position
                    },
                    true
                );
                const selected = this.docs.selection.primary;
                if (!selected) {
                    this.doneEditing();
                    return true;
                }
                this.helpers.dismiss();
                await this.editTarget(selected.mapId, selected.objectId, {preserveSelection: true});
                this.helpers.openSelection(false);
            } catch (error) {
                this.docs.notify('edit', error);
            }
            return true;
        }
        return false;
    }
    /** Maps Edit enters the existing document workspace without opening the raw Editor. */
    async openDocument(mapId: string): Promise<void> {
        if (!(await this.docs.leaveEditor(true))) return;
        await this.docs.openTray(mapId);
        this.state.trayCollapsed.next(false);
        await this.select('select');
    }
    /** Reveal the selected row using the existing tray layout, without entering an edit tool. */
    private async revealInTray(mapId: string, id: string): Promise<void> {
        this.state.trayCollapsed.next(false);
        await this.docs.revealInTray(mapId, id);
        this.changed.next();
    }
    /** Refuse oversized handle transfers; Paged helpers stay available for the complete geometry. */
    async editTarget(
        mapId: string,
        id: string,
        options: {active?: boolean; preserveSelection?: boolean; fieldsOnly?: boolean} = {}
    ): Promise<void> {
        const epoch = ++this.inputEpoch;
        const branch = await this.sources.branch(mapId, {
            id,
            count: 1,
            measurementBasis: this.measurementBasis
        });
        if (epoch !== this.inputEpoch || this.destroyed) return;
        try {
            if ((branch.controlCount || branch.row?.vertexCount || 0) > 10000)
                throw new Error('More than 10,000 handles; use paged fields.');
            const object = (
                await this.sources.branch(mapId, {
                    id,
                    revision: branch.revision,
                    editing: true,
                    count: 1,
                    measurementBasis: this.measurementBasis
                })
            ).object!;
            if (epoch === this.inputEpoch && !this.destroyed) await this.editObject(mapId, object, options);
        } catch (error) {
            if (!/10,000 handles|1 MiB/.test(String(error))) throw error;
            if (epoch !== this.inputEpoch || this.destroyed) return;
            await this.editObject(mapId, branch.object!, {...options, fieldsOnly: true});
            this.docs.notify(
                'handles',
                'This object exceeds the map-handle budget. Edit all coordinates through its paged helper or GeoJSON Editor.', 'warning'
            );
        }
    }
    /** Bind bounded object controls to the shared workspace in the focused view. */
    async editObject(
        mapId: string,
        object: DrawingObject,
        options: {active?: boolean; preserveSelection?: boolean; fieldsOnly?: boolean} = {}
    ): Promise<void> {
        this.focusedHandlePath = '';
        const author = recognizedDrawingAuthoring(object.feature['erdblick:drawing']);
        if ((object.feature.geometry as {type?: string})?.type === 'GeometryCollection' && !author?.points)
            this.docs.notify('handles', 'Choose the part in the object helper when handles overlap.', 'warning');
        const paused = this.pause(true, true),
            epoch = this.inputEpoch;
        await paused;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        // Selecting another document is intentional here. Retire the previous
        // resume target before its document-change observer can cancel this handoff.
        this.editing = undefined;
        this.handles = [];
        this.focusedHandlePath = '';
        if (!options.preserveSelection) await this.docs.selectObject(mapId, object.id, '', true);
        if (epoch !== this.inputEpoch || this.destroyed) return;
        this.mode = 'select';
        this.editing = {mapId, object, fieldsOnly: options.fieldsOnly, readOnly: options.active === false};
        this.enterWorkspace();
        const doc = this.docs.documents.get(mapId);
        if (doc) this.bindDocumentInput(doc);
        this.active = options.active !== false && this.compatibleView;
        const color = object.feature.properties?.['color'];
        if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) this.color = color;
        this.restoreHandles();
        await this.revealInTray(mapId, object.id);
        this.docs.notify(
            'view',
            this.compatibleView ? '' : 'Activate an available map view to edit this object.', 'warning'
        );
    }
    /** Refresh handles after helper/MCP/history edits; deleted objects cannot retain drag targets. */
    private refreshEditing(): Promise<void> {
        if (this.editingRefresh) return this.editingRefresh;
        const editing = this.editing;
        if (!editing) return Promise.resolve();
        return (this.editingRefresh = (async () => {
            try {
                const object = (
                    await this.sources.branch(editing.mapId, {
                        id: editing.object.id,
                        editing: !editing.fieldsOnly,
                        count: 1,
                        measurementBasis: this.measurementBasis
                    })
                ).object!;
                if (this.editing !== editing || this.editGesture) return;
                this.editing = {...editing, object};
                this.restoreHandles();
            } catch {
                if (this.editing === editing) {
                    this.editing = undefined;
                    this.handles = [];
                    this.highlight('');
                }
            } finally {
                this.editingRefresh = undefined;
                this.changed.next();
            }
        })());
    }
    /** Restore controls and part/ring identities from the native semantic representation. */
    private restoreHandles(): void {
        if (!this.editing) {
            this.placementHandles();
            return;
        }
        const {mapId, object} = this.editing;
        this.handles = (object.handles ?? []).map(handle => ({...handle, mapId, objectId: object.id}));
        this.docs.notify('handles', '');
        this.changed.next();
    }
    private handleCache?: {
        primary: DrawingHandle[];
        secondary: DrawingHandle[];
        selection: number;
        focus?: DrawingTarget;
        values: DrawingHandle[];
        byKey: Map<string, DrawingHandle>;
    };
    private liveHandleKey = '';
    /** Decorate handles on context changes; pointer frames update the moving record and linked altitude peers. */
    get displayHandles(): DrawingHandle[] {
        const secondary = this.helpers.handles(),
            focus = this.helpers.highlight,
            selection = this.docs.selection;
        if (
            !this.handleCache ||
            this.handleCache.primary !== this.handles ||
            this.handleCache.secondary !== secondary ||
            this.handleCache.selection !== selection.version ||
            this.handleCache.focus !== focus
        ) {
            const byKey = new Map<string, DrawingHandle>();
            const object = selection.primary?.kind === 'object' ? selection.primary : undefined;
            const values = [...this.handles, ...secondary];
            if (focus?.position) values.push({...focus, position: focus.position});
            for (const handle of values) {
                const key = JSON.stringify([handle.mapId, handle.objectId, handle.path]);
                if (byKey.has(key)) continue;
                const target = this.handleTarget(handle);
                byKey.set(key, {
                    ...handle,
                    selected:
                        !!target &&
                        (selection.has(target) ||
                            (object?.mapId === target.mapId && object?.objectId === target.objectId)),
                    focused: !!target && !!focus && drawingTargetKey(target) === drawingTargetKey(focus)
                });
            }
            this.handleCache = {
                primary: this.handles,
                secondary,
                selection: selection.version,
                focus,
                values: [...byKey.values()],
                byKey
            };
        }
        const live = this.helpers.provisional;
        if (live) {
            const key = JSON.stringify([live.mapId, live.objectId, live.path]);
            const handle =
                this.handleCache.byKey.get(key) ??
                (this.editGesture?.target?.kind === 'annotation'
                    ? this.handleCache.byKey.get(
                          JSON.stringify([live.mapId, live.objectId, this.editGesture.target.path])
                      )
                    : undefined);
            if (handle) {
                handle.position = live.position;
                this.liveHandleKey = key;
                for (const path of handle.altitudePeers ?? []) {
                    const peer = this.handleCache.byKey.get(
                        JSON.stringify([live.mapId, live.objectId, path.slice(0, -2)])
                    );
                    if (peer) peer.position = [peer.position[0], peer.position[1], live.position[2] ?? 0];
                }
            }
        } else if (this.liveHandleKey) {
            this.liveHandleKey = '';
            this.handleCache = undefined;
            return this.displayHandles;
        }
        const height = this.heightEdit;
        if (height?.target.kind === 'placement')
            return this.handleCache.values.map(handle => handle.path === height.path
                ? {...handle, position: height.position} : handle);
        return this.handleCache.values;
    }
    /** Positional controls share snapping; curve tangents and edge diamonds never acquire map geometry. */
    private get canSnapPosition(): boolean {
        const kind =
            this.editGesture?.target?.kind ??
            this.handlePress?.handle.kind ??
            (this.mode === 'select' ? this.docs.selection.primary?.kind : undefined);
        return kind !== 'curve' && kind !== 'segment';
    }
    /** Native handle descriptors carry identity separately from coordinate mutation paths. */
    private handleTarget(handle: DrawingHandle): DrawingTarget | undefined {
        return handle.mapId && handle.objectId
            ? {
                  mapId: handle.mapId,
                  objectId: handle.objectId,
                  path: handle.path,
                  kind: handle.kind === 'height' ? 'vertex' : (handle.kind ?? 'vertex'),
                  position: handle.position
              }
            : undefined;
    }
    /** A display preference cannot hide unresolved fields or change the current editing target. */
    setEditingPopovers(enabled: boolean): void {
        if (enabled === this.state.editingPopovers.value) return;
        if (!enabled) {
            if (this.helpers.busy) throw new Error('Wait for the current field edit to finish.');
            this.helpers.guardEdit(this.docs.activeId);
        }
        this.state.editingPopovers.next(enabled);
    }
    /** Enter activates the selected target without rewriting its source or losing its semantic address. */
    async openSelectedHelpers(): Promise<void> {
        const target = this.docs.selection.primary;
        if (!target) return;
        if (
            !this.editing ||
            this.editing.mapId !== target.mapId ||
            this.editing.object.id !== target.objectId
        )
            await this.editTarget(target.mapId, target.objectId, {preserveSelection: true});
        else {
            this.active = this.compatibleView;
            this.editing.readOnly = false;
            this.mode = 'select';
            this.enterWorkspace();
        }
        if (this.active) {
            this.helpers.openSelection();
            this.changed.next();
        }
    }
    /** Renderer-owned projection is shared by every nonmodal helper. */
    projectHelper(position: DrawingPosition): [number, number] | undefined {
        return this.views.drawingViewGeometry.get(this.viewId)?.project(position);
    }
    cancelGesture(): void {
        this.handlePress = undefined;
        this.helpers.preview();
        if (this.heightEdit) {
            this.cancelHeightEdit();
            return;
        }
        if (this.annotationPrompt) {
            this.annotationPrompt = false;
            this.changed.next();
            void this.clear().catch(error => this.fail(error));
            return;
        }
        this.editGesture = undefined;
        if (this.editing) this.restoreHandles();
        this.finish();
        if (
            this.editing &&
            this.sources.sources.get(this.editing.mapId)?.summary.revision !== this.editing.object.revision
        )
            void this.refreshEditing();
    }
    /** Escape leaves vertex editing, rolling back any uncommitted drag. */
    escape(): void {
        if (this.heightEdit) {
            this.cancelHeightEdit();
            return;
        }
        if (this.editGesture || this.dragging) {
            this.handlePress = undefined;
            this.views.drawingViewGeometry.get(this.viewId)?.releaseInput();
            this.resetProvisionalGeometry();
            this.changed.next();
            return;
        }
        if (this.helpers.hasOpen) {
            this.handlePress = undefined;
            this.helpers.dismiss();
            this.changed.next();
            return;
        }
        if (this.editing) this.doneEditing();
        else this.cancelGesture();
    }
    /** End the edit session without discarding accepted edits or the selected tray row. */
    doneEditing(): void {
        this.finish();
        this.continuation = undefined;
        if (this.editing) this.editing.readOnly = true;
        this.focusedHandlePath = '';
        this.highlight('');
        this.changed.next();
        void this.refreshMeasurementSelection();
        void this.flushColor().catch(error => this.fail(error));
    }
    get viewBounds(): DOMRect | undefined {
        return this.views.drawingViewBounds.get(this.viewId)?.();
    }
    /** A view change retires provisional projection work, never accepted document mutations. */
    private followFocusedView(): void {
        const viewId = this.viewId;
        if (this.presentationViewId === viewId) return;
        this.views.drawingViewGeometry.get(this.presentationViewId)?.releaseInput();
        this.presentationViewId = viewId;
        this.handlePress = undefined;
        this.resetProvisionalGeometry();
        this.previousBasis = this.measurementBasis;
        this.previousCompatibleView = this.compatibleView;
        this.measurementSelectionKey = '';
        void this.refreshMeasurementSelection();
        if (this.previewId && this.sources.sources.has(this.previewId))
            this.restrictView(this.previewId, this.active ? viewId : '');
        this.docs.notify(
            'view',
            this.compatibleView
                ? ''
                : 'Pointer drawing is unavailable in this view. Select a map view to continue.', 'warning'
        );
        this.changed.next();
    }
    /** Navigation cancels only unaccepted geometry, preserving input intent and continuation. */
    private resetProvisionalGeometry(): void {
        if (this.dragging && this.mode === 'pen') {
            this.points = [];
            this.curves = {};
            this.strokeTolerance = undefined;
            void this.persistPending();
        }
        this.editGesture = undefined;
        this.heightEdit = undefined;
        this.dragging = false;
        this.helpers.preview();
        this.cursor = undefined;
        this.rawCursor = undefined;
        this.invalidatePreview();
        this.restoreHandles();
    }
    get annotationPosition(): [number, number] | undefined {
        return this.points[0] && this.views.drawingViewGeometry?.get(this.viewId)?.project(this.points[0]);
    }
    /** Return keyboard ownership to the same canvas after an anchored form closes. */
    focusView(): void {
        this.views.drawingViewGeometry?.get(this.viewId)?.focus();
    }
    get controlsOnLeft(): boolean {
        return this.viewState.viewIds.length > 1 && this.viewState.viewIds[0] === this.viewId;
    }

    private hoverTarget?: {mapTileKey: string; featureId: string};
    highlight(mapId: string, id?: string): void {
        const current = this.inspection?.hoverIdsTopic?.getValue();
        if (!id) {
            if (
                this.hoverTarget &&
                current?.length === 1 &&
                current[0].mapTileKey === this.hoverTarget.mapTileKey &&
                current[0].featureId === this.hoverTarget.featureId
            )
                this.inspection?.setHoveredFeatures([]);
            this.hoverTarget = undefined;
            return;
        }
        this.hoverTarget = {
            mapTileKey: coreLib.createMapTileKey('Features', mapId, 'Drawing', 'object/0'),
            featureId: 'DrawingFeature.' + id
        };
        this.inspection?.setHoveredFeatures([this.hoverTarget]);
    }
    async fitObject(
        mapId: string,
        id: string,
        viewId = this.viewState.viewIdAt(this.viewState.focusedView)
    ): Promise<void> {
        if (!this.viewState.viewIds.includes(viewId)) throw new Error('Drawing view no longer exists.');
        const revision = this.sources.sources.get(mapId)?.summary.revision;
        const object = (
                await this.sources.branch(mapId, {
                    id,
                    count: 1,
                    revision,
                    measurementBasis: this.viewState.mode2dState.getValue(viewId) ? 'ground' : 'physical'
                })
            ).object!,
            presentation = object.presentation;
        if (this.sources.sources.get(mapId)?.summary.revision !== revision)
            throw new Error('Drawing changed while finding the object. Center it again.');
        if (presentation?.projectionLimited)
            this.docs.notify(
                'projection',
                'Polar coordinates are preserved. Fit shows the part within the Web Mercator latitude limit.', 'warning'
            );
        if (!presentation?.bounds) throw new Error('This object has no geographic extent.');
        const [west, rawSouth, east, rawNorth] = presentation.bounds;
        const south = Math.max(-85.0511287798066, rawSouth),
            north = Math.min(85.0511287798066, rawNorth);
        if (south > north)
            throw new Error(
                'The complete object lies beyond the Web Mercator viewing limit. Its source coordinates remain available in the GeoJSON Editor.'
            );
        const targetView = this.viewState.viewIds.indexOf(viewId);
        if (targetView < 0) throw new Error('Drawing view closed while finding the object.');
        if (viewId === this.viewId) this.resetProvisionalGeometry();
        this.views.moveToRectangleTopic.next({
            targetView,
            rectangle: {west, south, east, north},
            heightBounds: presentation.heightBounds ?? undefined
        });
    }
    /** Validate and canonicalize external control addresses using the same native rows as the UI. */
    private async resolveTarget(target: DrawingTarget, revision?: number): Promise<DrawingTarget> {
        if (target.kind === 'object') {
            await this.sources.branch(target.mapId, {id: target.objectId, revision, count: 1});
            return {...target, path: ''};
        }
        const page = await this.sources.controls(target.mapId, {
            id: target.objectId,
            revision,
            targetPath: target.path,
            count: 1
        });
        const row = page.entries[0],
            handle =
                row?.targets.find(handle => handle.path === target.path) ??
                (row?.aliases?.includes(target.path) ? row.targets[0] : undefined);
        if (!handle || handle.kind !== target.kind)
            throw new Error('The selected control no longer exists. Refresh its native control page.');
        return {...target, path: handle.path, position: handle.position};
    }

    registerActions(actions: AppActionRegistration): void {
        actions = drawingActions(actions, this.docs);
        actions.registerAction(
            {
                name: 'viewer_drawing_state',
                description:
                    'Read drawing mode, focused view, active target, point count, pending input/fields, history availability, tray state, errors and measurement preferences without changing them.',
                mutation: false,
                inputSchema: z.strictObject({}),
                outputSchema: drawingToolStatusSchema
            },
            () => this.toolStatus()
        );
        actions.registerAction(
            {
                name: 'viewer_drawing_presentation',
                description:
                    'Select and edit one native typed target with one anchored helper. Dismiss/reopen its helper, fit/highlight an object, show/collapse/hide the tray or apply/reset pending fields. Omitted viewId uses the focused view. Selection and geometry writes remain revision checked.',
                mutation: true,
                inputSchema: z.strictObject({
                    action: z.enum([
                        'select',
                        'edit',
                        'dismiss',
                        'clear',
                        'read',
                        'highlight',
                        'unhighlight',
                        'fit',
                        'show',
                        'collapse',
                        'hide',
                        'apply',
                        'reset'
                    ]),
                    viewId: z.string().optional(),
                    mapId: z.string().optional(),
                    objectId: z.string().optional(),
                    revision: z.number().int().nonnegative().optional(),
                    target: drawingTargetSchema.optional()
                }),
                outputSchema: z.object({
                    viewId: z.string(),
                    activeId: z.string(),
                    revision: z.number(),
                    active: z.boolean(),
                    selection: drawingTargetSchema.nullable(),
                    helperOpen: z.boolean()
                })
            },
            async input => {
                const viewId = input.viewId ?? this.viewId;
                if (!this.viewState.viewIds.includes(viewId))
                    throw new Error('Drawing view no longer exists.');
                if (input.action !== 'read') this.viewState.focusedViewIdState.next(viewId);
                if (['select', 'edit'].includes(input.action)) {
                    const requested =
                        input.target ??
                        (input.mapId && input.objectId
                            ? {
                                  mapId: input.mapId,
                                  objectId: input.objectId,
                                  kind: 'object' as const,
                                  path: ''
                              }
                            : undefined);
                    if (requested) {
                        if (input.revision === undefined)
                            throw new Error('Selection requires an explicit document revision.');
                        this.docs.requireResolvedSwitch(requested.mapId);
                        const target = await this.resolveTarget(requested, input.revision);
                        await this.docs.selectTarget(target);
                    }
                    if (!this.docs.selection.primary) throw new Error('Select a drawing object first.');
                    await this.openSelectedHelpers();
                } else if (input.action === 'dismiss') this.helpers.dismiss();
                else if (input.action === 'clear') {
                    this.helpers.dismiss();
                    this.docs.selection.clear();
                    this.doneEditing();
                    this.editing = undefined;
                    this.handles = [];
                    this.docs.changed.next();
                } else if (['apply', 'reset'].includes(input.action)) {
                    if (
                        !input.mapId ||
                        input.revision === undefined ||
                        this.sources.sources.get(input.mapId)?.summary.revision !== input.revision
                    )
                        throw new Error('Supply the current document revision.');
                    if (input.action === 'apply') await this.helpers.apply(input.mapId);
                    else this.helpers.cancel();
                } else if (['highlight', 'fit'].includes(input.action)) {
                    if (!input.mapId || !input.objectId) throw new Error('Specify a drawing object.');
                    if (input.action === 'fit') await this.fitObject(input.mapId, input.objectId, viewId);
                    else this.highlight(input.mapId, input.objectId);
                } else if (input.action === 'unhighlight') this.highlight('');
                else if (['show', 'hide', 'collapse'].includes(input.action)) {
                    if (input.mapId) {
                        this.docs.requireResolvedSwitch(input.mapId);
                        await this.docs.openTray(input.mapId);
                    }
                    this.setTray(input.action !== 'hide', input.action === 'hide' ? undefined : input.action === 'collapse');
                }
                if (input.action !== 'read') this.changed.next();
                const selection = this.docs.selection.primary;
                return {
                    viewId: this.viewId,
                    activeId: this.docs.activeId,
                    revision: this.sources.sources.get(this.docs.activeId)?.summary.revision ?? 0,
                    active: this.active,
                    selection: selection ?? null,
                    helperOpen: !!selection && this.helpers.isOpen(selection)
                };
            }
        );
        actions.registerAction(
            {
                name: 'viewer_drawing_tool',
                description:
                    'Configure/start the focused-view drawing tool, geometry snapping and measurement defaults. Measurement options and units apply to all objects. Only enabled is per object. It sets initial visibility for new objects and, with current scope and an explicit mapId/objectId/revision target, also updates that object. Returns effective measurements and remembered defaults. Finish pauses; done ends editing; continue resumes line placement after midpoint curve editing. Shift remains angle snapping. New starts another object in the same document. Resolve projects position into the focused view and returns resolvedPosition through the live snapping/placement path (null on a miss). Pass that position to point or viewer_drawing_edit to accept it. Point places one explicit lon/lat[/height] (no screen hit-test); preview sets its cursor tail. Bend edits a current line segment before continue resumes placement. Point/preview/backspace/clear/new/bend/resolve require the current document target. Use viewer_drawing_edit for complete geometry or freehand strokes.',
                mutation: true,
                inputSchema: z.strictObject({
                    action: z.enum([
                        'start',
                        'finish',
                        'done',
                        'continue',
                        'configure',
                        'new',
                        'point',
                        'preview',
                        'backspace',
                        'clear',
                        'bend',
                        'resolve'
                    ]),
                    mode: drawingToolModeSchema.optional(),
                    target: drawingDocumentTargetSchema.optional(),
                    position: drawingCoordinateSchema.optional(),
                    shift: z.boolean().optional(),
                    segment: z.number().int().nonnegative().optional(),
                    viewId: z.string().optional(),
                    unit: drawingUnitSchema.optional(),
                    measurements: drawingMeasurementSchema.optional(),
                    measurementScope: z.enum(['defaults', 'current']).optional(),
                    measurementTarget: z
                        .strictObject({
                            mapId: z.string(),
                            objectId: z.string(),
                            revision: z.number().int().nonnegative()
                        })
                        .optional(),
                    snap: z.boolean().optional(),
                    editingPopovers: z.boolean().optional(),
                    color: z
                        .string()
                        .regex(/^#[0-9a-fA-F]{6}$/)
                        .optional(),
                    annotation: z.string().max(4096).optional()
                }),
                outputSchema: drawingToolStatusSchema
            },
            async (input, signal) => {
                const abort = () => this.finish(true, true);
                signal?.addEventListener('abort', abort, {once: true});
                try {
                    if (this.transition || this.closing)
                        rejectAction('Finish the current drawing action before switching tools.', 'busy', 'document_busy');
                    let resolvedPosition: DrawingPosition | undefined;
                    if (
                        ['point', 'preview', 'backspace', 'clear', 'new', 'bend', 'resolve'].includes(
                            input.action
                        )
                    ) {
                        if (!input.target || input.target.mapId !== this.docs.activeId)
                            throw new Error(
                                'Supply the active document target before changing placed points.'
                            );
                        this.docs.assertTarget(input.target);
                        if (
                            Object.keys(input).some(
                                key =>
                                    ![
                                        'action',
                                        'target',
                                        'position',
                                        'shift',
                                        'segment',
                                        'annotation',
                                        'viewId'
                                    ].includes(key)
                            )
                        )
                            throw new Error('Configure the tool before changing placed points.');

                        if (this.editing && input.action !== 'resolve')
                            throw new Error(
                                'Finish object editing before changing placed points; use viewer_drawing_edit for selected geometry.'
                            );
                        if (!this.helpers.guardGesture())
                            throw new Error('Apply or reset pending fields first.');
                    }
                    if (
                        ['point', 'preview', 'resolve'].includes(input.action) &&
                        (!input.position || !this.active || !this.compatibleView || this.mode === 'pen')
                    )
                        throw new Error(
                            'Explicit positions require an active point-placement tool and position; use viewer_drawing_edit for a pen stroke.'
                        );
                    if (
                        input.position &&
                        (Math.abs(input.position[0]) > 180 || Math.abs(input.position[1]) > 90)
                    )
                        throw new Error('Longitude/latitude are outside their geographic range.');
                    if (input.position && !['point', 'preview', 'resolve'].includes(input.action))
                        throw new Error('Position is only used by point or preview.');
                    if (
                        input.annotation !== undefined &&
                        new TextEncoder().encode(input.annotation).length > 4096
                    )
                        throw new Error('A label supports at most 4,096 UTF-8 bytes.');
                    if (input.measurementScope === 'current' && !input.measurementTarget)
                        throw new Error(
                            'Current-object measurements require an explicit mapId, objectId and revision.'
                        );
                    if (input.measurementTarget && input.measurementScope !== 'current')
                        throw new Error('A measurement target requires current-object scope.');
                    const target =
                        input.viewId ?? (this.viewId || this.viewState.viewIdAt(this.viewState.focusedView));
                    if (!this.viewState.viewIds.includes(target))
                        throw new Error('Specify an existing viewId.');
                    if (input.mode) this.checkTool(input.mode);
                    if (input.viewId && target !== this.viewId)
                        this.viewState.focusedViewIdState.next(target);
                    if (input.mode) await this.select(input.mode);
                    signal?.throwIfAborted();
                    if (input.measurements || input.unit)
                        await this.configureMeasurements(input.measurements ?? {}, input.unit, {
                            defaultsOnly: input.measurementScope !== 'current',
                            target: input.measurementTarget
                        });
                    signal?.throwIfAborted();
                    if (input.snap !== undefined) this.snapGeometry = input.snap;
                    if (input.editingPopovers !== undefined) this.setEditingPopovers(input.editingPopovers);
                    if (input.color) this.setColor(input.color);
                    if (input.annotation !== undefined) {
                        this.annotation = input.annotation;
                        if (this.annotationPrompt && input.annotation.trim())
                            this.completeAnnotation(input.annotation);
                    }
                    if (input.action === 'start' && !input.mode) this.start();
                    if (input.action === 'finish') await this.pause();
                    if (input.action === 'done') {
                        this.doneEditing();
                        await this.pause();
                    }
                    if (input.action === 'continue') {
                        if (!this.canContinueLine) throw new Error('No line continuation is available.');
                        await this.continueLine();
                    }
                    if (input.action === 'bend') {
                        if (
                            input.segment === undefined ||
                            !this.objectId ||
                            !['polyline', 'distance', 'angle'].includes(this.mode) ||
                            input.segment >= this.points.length - 1
                        )
                            throw new Error('Choose an existing segment of the current line.');
                        await this.beginCurve(input.segment, false, signal);
                    }
                    if (input.action === 'new') {
                        if (this.unfinishedMode)
                            throw new Error('Finish or clear the incomplete object before starting another.');
                        await this.newDrawing();
                    }
                    if (input.action === 'resolve') {
                        this.shift = input.shift ?? false;
                        const handle = this.editing ? this.selectedHandle : undefined;
                        if (this.editing && !handle)
                            throw new Error(
                                'Select one vertex, curve control or label before resolving an edit position.'
                            );
                        if (this.editGesture || this.heightEdit || this.handlePress)
                            throw new Error('Finish the active drag before resolving a position.');
                        // Reuse drag configuration for self-exclusion and the current handle's height.
                        if (handle)
                            this.editGesture = {
                                target: this.handleTarget(handle),
                                path: handle.coordinatePath ?? handle.path,
                                start: handle.position,
                                position: handle.position,
                                revision: input.target!.revision
                            };
                        try {
                            resolvedPosition = await this.views.drawingViewGeometry
                                .get(target)
                                ?.resolve(input.position!);
                            if (resolvedPosition) {
                                resolvedPosition = this.snapped(resolvedPosition);
                                if (handle)
                                    resolvedPosition = this.dragPosition(resolvedPosition, handle.position);
                            }
                        } finally {
                            this.editGesture = undefined;
                        }
                    }
                    if (input.action === 'point') {
                        if (this.points.length >= 10000)
                            throw new Error('Drawing is limited to 10,000 positions.');
                        this.click(target, input.position!, input.shift ?? false);
                        if (this.mode === 'annotation' && input.annotation?.trim())
                            this.completeAnnotation(input.annotation);
                    }
                    if (input.action === 'preview') this.move(target, input.position!, input.shift ?? false);
                    if (input.action === 'backspace') this.backspace();
                    if (input.action === 'clear') await this.clear();
                    await this.starting;
                    await this.flushColor();
                    await this.queue;
                    if (this.error && ['point', 'backspace', 'clear'].includes(input.action))
                        throw new Error(this.error);
                    this.changed.next();
                    return {
                        ...this.toolStatus(),
                        ...(input.action === 'resolve' ? {resolvedPosition: resolvedPosition ?? null} : {})
                    };
                } finally {
                    signal?.removeEventListener('abort', abort);
                }
            }
        );
    }

    /** Bounded state shared by read-only discovery and mutation acknowledgements. */
    private toolStatus(): z.infer<typeof drawingToolStatusSchema> {
        return {
            viewId: this.viewId,
            measurementBasis: this.measurementBasis,
            active: this.active,
            snap: this.snapGeometry,
            mode: this.mode,
            interaction: this.interaction,
            visible: this.workspaceOpen,
            editingPopovers: this.state.editingPopovers.value,
            color: this.color,
            unit: this.measurementUnit,
            placementHint: this.placementHint,
            measurements: this.measurements,
            measurementDefaults: this.state.measurementPreferences.value,
            activeTarget: this.docs.captureTarget() ?? null,
            pointCount: this.points.length,
            pendingObject: !!this.docs.activeDocument?.pendingObject,
            pendingFields: !!this.docs.fieldEditor?.pending(this.docs.activeId),
            annotationPrompt: this.annotationPrompt,
            canResume: this.canResume,
            canContinue: this.canContinueLine,
            undo: this.docs.canHistory('undo'),
            redo: this.docs.canHistory('redo'),
            busy:
                this.preparing ||
                this.pendingUpdates ||
                this.measurementBusy ||
                this.measurementLoading ||
                this.helpers.busy ||
                !!this.docs.activeDocument?.busy ||
                !!this.docs.activeDocument?.saving ||
                !!this.docs.workspaceBusy,
            error: this.error || this.docs.activeDocument?.error || '',
            trayVisible: this.docs.trayVisible,
            trayCollapsed: this.state.trayCollapsed.value,
            snapTarget: this.snapTarget
        };
    }

    /** Fixed-point tools must be undone or restarted before accepting another position. */
    get canResume(): boolean {
        if (this.mode === 'select' && !this.editing) return false;
        return (
            this.compatibleView &&
            (!(this.mode === 'point' || this.mode === 'annotation') || this.points.length < 1) &&
            (this.mode !== 'angle' || this.points.length < 3) &&
            (this.mode !== 'ellipse' || this.points.length < 2)
        );
    }

    /** Enter once, so changing tools cannot undo an explicit tray hide. */
    private enterWorkspace(): void {
        if (this.workspaceOpen) return;
        this.workspaceOpen = true;
        this.docs.trayVisible = true;
        this.changed.next();
    }

    /** Header folding and visibility are independent. Automation can request both explicitly. */
    setTray(visible: boolean, collapsed?: boolean): void {
        this.docs.trayVisible = this.workspaceOpen && visible;
        if (collapsed !== undefined) this.state.trayCollapsed.next(collapsed);
        if (!visible || collapsed) this.highlight('');
        this.docs.changed.next();
    }

    /** Resume incomplete input in the focused view. */
    start(): void {
        if (this.clearing || this.destroyed) return;
        const epoch = ++this.inputEpoch;
        const alreadyOpen = this.workspaceOpen;
        this.enterWorkspace();
        const pending = this.docs.activeDocument?.pendingObject;
        if (pending && !this.points.length && !this.editing) this.mode = pending.mode;
        this.active = this.mode !== 'select' && this.canResume;
        if (this.active && this.editing) this.editing.readOnly = false;
        if (this.compatibleView) this.docs.notify('view', '');
        this.errors.input = '';
        if (this.mode !== 'select')
            void this.ensureDocument()
                .then(() => {
                    if (epoch === this.inputEpoch && this.active && !this.destroyed) this.recoverPending();
                })
                .catch(error => {
                    if (epoch === this.inputEpoch && !this.destroyed) {
                        this.active = false;
                        if (!alreadyOpen && !this.docs.activeId) {
                            this.workspaceOpen = false;
                            this.docs.trayVisible = false;
                        }
                        this.fail(error);
                    }
                });
        this.changed.next();
    }
    private ensureDocument(): Promise<void> {
        if (this.committedId && this.docs.documents.has(this.committedId)) return Promise.resolve();
        return (this.starting ??= (async () => {
            let doc = this.docs.documents.get(this.docs.activeId);
            if (!doc) doc = await this.docs.newDocument();
            this.bindDocumentInput(doc);
        })().finally(() => {
            this.starting = undefined;
            this.changed.next();
        }));
    }
    private recoverPending(): void {
        const pending = this.docs.documents.get(this.committedId ?? '')?.pendingObject;
        if (!pending || pending.mode !== this.mode || this.points.length) return;
        this.color = pending.color;
        this.objectIdentity = pending.identity;
        const author = pending.authoring as unknown as DrawingAuthoring;
        this.points = (author.points ?? []).map(point => [...point]);
        this.annotation = author.text ?? '';
        this.curves = author.curves ?? {};
        this.placementMeasurementsEnabled = author.measurements?.enabled ?? false;
        this.annotationPrompt = this.mode === 'annotation';
        const doc = this.docs.documents.get(this.committedId!);
        if (doc)
            this.docs.recordInput(
                doc,
                {identity: this.objectIdentity, mode: this.mode, pending: author},
                false
            );
        this.active = this.compatibleView && !this.annotationPrompt;
        this.publishPreview();
        this.changed.next();
    }
    private async persistPending(): Promise<void> {
        if (!this.points.length) {
            const doc = this.docs.documents.get(this.committedId ?? '');
            if (doc?.pendingObject) {
                doc.pendingObject = undefined;
                this.docs.persist(doc);
            }
            return;
        }
        await this.ensureDocument();
        const doc = this.docs.documents.get(this.committedId ?? '');
        if (!doc) return;
        doc.pendingObject =
            this.mode !== 'select' && this.points.length && !this.completeShape
                ? {
                      mode: this.mode,
                      color: this.color,
                      identity: this.objectIdentity,
                      authoring: this.authoring() as unknown as NonNullable<
                          typeof doc.pendingObject
                      >['authoring']
                  }
                : undefined;
        this.docs.persist(doc);
    }

    /** A recovered object can exist before any renderer or placement controls are bound. */
    private get unfinishedMode(): DrawingTool | undefined {
        return this.docs.activeDocument?.pendingObject?.mode ??
            (this.points.length && !this.completeShape ? this.mode : undefined);
    }

    /** Reject automation before changing focus, preferences or editor state. */
    private checkTool(mode: DrawingTool): void {
        const previous = this.unfinishedMode;
        if (previous && mode !== 'select' && placementTool(mode) !== placementTool(previous))
            rejectAction('Resume or clear the unfinished object before switching tools.', 'busy', 'unfinished_object');
    }

    /** File commands can start outside the toolbar. Publish busy state before the first worker reply. */
    private runTransition(action: () => Promise<void>): Promise<void> {
        if (this.transition) return this.transition;
        this.transition = action().finally(() => {
            this.transition = undefined;
            this.changed.next();
        });
        this.changed.next();
        return this.transition;
    }

    /** Serialize tool activation and the single interactive decision about unfinished input. */
    select(mode: DrawingTool, interactive = false): Promise<void> {
        return this.runTransition(() => this.selectMode(mode, interactive));
    }

    /** Only the unfinished controls belong to this operation, never an accepted feature. */
    private discardUnfinished(doc: DrawingDocument): boolean {
        const previous = doc.pendingObject;
        doc.pendingObject = undefined;
        if (!this.docs.persist(doc)) {
            doc.pendingObject = previous;
            return false;
        }
        this.docs.recordInput(doc, null, false);
        this.resetPlacement();
        this.objectId = undefined;
        this.committedText = '';
        this.invalidatePreview();
        this.publishPreview();
        this.changed.next();
        return true;
    }

    /** A matching preset resumes once. A different tool must never silently resume the old one. */
    private async selectMode(mode: DrawingTool, interactive: boolean): Promise<void> {
        if (this.docs.restoring) await this.docs.whenReady();
        if (this.clearing || this.destroyed) return;
        if (!interactive) this.checkTool(mode);
        if (!(await this.docs.leaveEditor(true))) return;
        await this.helpers.apply();
        if (mode === 'select') {
            await this.pause();
            if (this.editing) this.editing.readOnly = true;
            this.enterWorkspace();
            this.changed.next();
            return;
        }
        const previous = this.unfinishedMode;
        if (previous && placementTool(previous) !== placementTool(mode)) {
            if (!interactive) this.checkTool(mode);
            const active = this.active;
            await this.pause();
            const doc = this.docs.activeDocument;
            if (!doc) return;
            const identity = doc.pendingObject?.identity ?? this.objectIdentity;
            const answer = await new Promise<'resume' | 'discard' | 'cancel'>(resolve => {
                this.toolChoice = {previous: placementTool(previous).label, requested: placementTool(mode).label, resolve};
                this.changed.next();
            });
            this.toolChoice = undefined;
            if (this.destroyed || doc !== this.docs.activeDocument ||
                identity !== (doc.pendingObject?.identity ?? this.objectIdentity) || this.unfinishedMode !== previous) return;
            if (answer === 'cancel' || (answer === 'discard' && !this.discardUnfinished(doc))) {
                this.active = active && this.compatibleView;
                return;
            }
        }
        const resume = this.unfinishedMode;
        if (resume) {
            this.editing = undefined;
            this.mode = resume;
            if (!this.annotationPrompt) this.start();
            await this.starting;
            return;
        }
        if (mode === this.mode && this.active) return;
        if (mode === this.mode && this.canResume && !this.completeShape) {
            this.start();
            await this.starting;
            return;
        }
        const paused = this.pause(),
            epoch = this.inputEpoch;
        await paused;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        await this.newDrawing(mode);
        await this.starting;
    }
    /** Start an independent local document using the same activation boundary as automation. */
    newDocument(): Promise<void> {
        return this.runTransition(async () => {
            try {
                if (this.docs.restoring) await this.docs.whenReady();
                if (!(await this.docs.leaveEditor(true))) return;
                await this.docs.newDocument();
                await this.newDrawing();
                await this.starting;
                this.focusView();
            } catch (error) {
                this.docs.notify('new-document', error);
            }
        });
    }
    /** Start another object in the active document; independent documents use newDocument. */
    async newDrawing(mode = this.mode): Promise<void> {
        if (!this.helpers.guardGesture()) return;
        this.finish();
        const epoch = this.inputEpoch;
        await this.starting;
        await this.queue;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        if (this.unfinishedMode) {
            this.docs.notify('incomplete', 'Finish or clear the incomplete object before starting another.');
            return;
        }
        this.invalidatePreview();
        this.mode = mode === 'select' ? 'polyline' : mode;
        if (['distance', 'angle', 'area'].includes(mode)) {
            const quantity = mode === 'area' ? 'area' : mode === 'angle' ? 'angles' : 'distances';
            this.rememberMeasurements({[quantity]: true, enabled: true});
        }
        this.resetPlacement();
        // Re-enter document binding so only the active working set is reused and
        // its pause/save callback is restored after a previous Save or editor visit.
        this.editing = undefined;
        this.committedId = undefined;
        this.objectId = undefined;
        this.objectIdentity = crypto.randomUUID();
        this.committedText = '';
        this.start();
    }
    get compatibleView(): boolean {
        return (
            !this.viewId ||
            (this.viewState.viewIds.includes(this.viewId) &&
                !this.views.renderViewFor?.(this.viewId)?.isFirstPersonViewActive())
        );
    }
    async pause(invalidateInput = true, keepHelpers = false): Promise<void> {
        this.finish(invalidateInput, keepHelpers);
        await this.flushColor();
        await this.starting;
        await this.clearingTask;
        await this.queue;
        await this.docs.activeDocument?.mutation;
        await this.previewQueue;
    }
    /** Saving drains accepted work but leaves controls available if persistence fails. */
    private bindDocumentInput(doc: DrawingDocument): void {
        this.committedId = doc.mapId;
        doc.stopInput = keepFields => this.releaseDocumentInput(keepFields);
        doc.quiesceInput = async () => {
            const active = this.active;
            await this.pause(false, true);
            await this.persistPending();
            return () => {
                if (this.docs.activeId === doc.mapId) {
                    this.active = active && this.compatibleView;
                    this.changed.next();
                }
            };
        };
        doc.historyInput = async apply => {
            const active = this.active,
                epoch = this.inputEpoch,
                selecting = this.mode === 'select',
                selectedId = this.editing?.object.id ?? this.docs.selectedObjectId;
            const continuation = this.continuation;
            this.editGesture = undefined;
            this.heightEdit = undefined;
            this.handlePress = undefined;
            this.helpers.preview();
            this.dragging = false;
            this.invalidatePreview();
            this.active = false;
            this.editing = undefined;
            try {
                await this.queue;
                await apply();
                if (this.destroyed || epoch !== this.inputEpoch || this.docs.activeDocument !== doc) return;
                const input = this.docs.inputHistory(doc);
                this.handles = [];
                this.continuation = undefined;
                this.continuedAuthor = undefined;
                this.points = [];
                this.curves = {};
                this.objectId = undefined;
                this.cursor = undefined;
                this.rawCursor = undefined;
                this.annotationPrompt = false;
                this.committedId = doc.mapId;
                doc.pendingObject = undefined;
                if (selecting) {
                    this.mode = 'select';
                    if (selectedId)
                        try {
                            const object = (
                                await this.sources.branch(doc.mapId, {
                                    id: selectedId,
                                    editing: true,
                                    count: 1,
                                    measurementBasis: this.measurementBasis
                                })
                            ).object!;
                            if (
                                this.destroyed ||
                                epoch !== this.inputEpoch ||
                                this.docs.activeDocument !== doc
                            )
                                return;
                            this.editing = {mapId: doc.mapId, object};
                            if (continuation?.id === object.id) this.continuation = continuation;
                        } catch {
                            this.docs.selection.removeObject(doc.mapId, selectedId);
                        }
                } else if (input) {
                    this.mode = input.mode;
                    this.objectIdentity = input.identity;
                    let author = input.pending;
                    if (!author) {
                        try {
                            const object = (
                                await this.sources.branch(doc.mapId, {
                                    id: '',
                                    identity: input.identity,
                                    editing: true,
                                    count: 1,
                                    measurementBasis: this.measurementBasis
                                })
                            ).object!;
                            if (
                                this.destroyed ||
                                epoch !== this.inputEpoch ||
                                this.docs.activeDocument !== doc
                            )
                                return;
                            author = object.feature['erdblick:drawing'];
                            this.objectId = object.id;
                            await this.docs.selectObject(doc.mapId, object.id, '', true);
                        } catch {
                            /* Undo can remove the continuation object. */
                        }
                    }
                    if (author) {
                        this.points = author.points ?? [];
                        this.curves = author.curves ?? {};
                        this.continuedAuthor = author;
                        this.annotation = author.text ?? '';
                        this.placementMeasurementsEnabled = author.measurements?.enabled ?? false;
                    }
                }
                // Incomplete controls have no native object to select or measure yet.
                if (!selecting && !this.objectId) this.docs.selection.clear();
                this.committedText = JSON.stringify(this.authoring());
                await this.persistPending();
                this.restoreHandles();
            } finally {
                if (!this.destroyed && epoch === this.inputEpoch && this.docs.activeDocument === doc) {
                    this.active = active && !doc.error && this.compatibleView;
                    this.publishPreview();
                    this.changed.next();
                }
            }
        };
    }

    private async releaseDocumentInput(keepFields = false): Promise<void> {
        const paused = this.pause(true, keepFields),
            epoch = this.inputEpoch;
        await paused;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        const doc = this.docs.documents.get(this.committedId ?? '');
        if (doc) doc.stopInput = undefined;
        this.committedId = undefined;
        this.objectId = undefined;
        this.resetPlacement();
        this.committedText = '';
        this.changed.next();
    }
    get selectedHandle(): DrawingHandle | undefined {
        return this.editing?.object.id === this.docs.selectedObjectId &&
            this.editing?.mapId === this.docs.activeId
            ? this.handles.find(handle => handle.path === this.docs.selectedPath)
            : undefined;
    }
    get heightTarget(): DrawingHandle | undefined {
        if (this.space !== '3d') return undefined;
        if (this.heightEdit) return {path: this.heightEdit.path, position: this.heightEdit.position};
        if (this.editing) {
            const handle = this.selectedHandle;
            return handle?.kind !== 'segment' ? handle : undefined;
        }
        const selected = this.handles.find(handle => handle.path === this.focusedHandlePath);
        return (
            selected ??
            (this.points.length
                ? {
                      path: '/erdblick:drawing/points/' + (this.points.length - 1),
                      position: this.points.at(-1)!
                  }
                : undefined)
        );
    }
    beginHeightEdit(handle = this.heightTarget): void {
        if (!handle || this.heightEdit || !this.helpers.guardGesture()) return;
        const original: [number, number, number] = [
            handle.position[0],
            handle.position[1],
            handle.position[2] ?? 0
        ];
        const target = this.editing
            ? {
                  kind: 'object' as const,
                  mapId: this.editing.mapId,
                  id: this.editing.object.id,
                  revision: this.editing.object.revision
              }
            : {
                  kind: 'placement' as const,
                  identity: this.objectIdentity,
                  index: Number(handle.path.split('/').at(-1))
              };
        this.heightEdit = {
            path: handle.coordinatePath ?? handle.path,
            original,
            position: [...original],
            target
        };
        this.cursor = undefined;
        this.invalidatePreview();
        this.changed.next();
    }
    previewHeight(height: number): void {
        const edit = this.heightEdit;
        if (!edit || !Number.isFinite(height)) return;
        edit.position = [edit.original[0], edit.original[1], height];
        if (this.frame === undefined)
            this.frame = requestAnimationFrame(() => {
                this.frame = undefined;
                this.previewHeightFields();
                this.publishPreview();
                this.views.drawingChanged.next();
                this.readoutChanged.next();
            });
    }
    /** Mirror a height-axis drag in the live XYZ fields. */
    private previewHeightFields(): void {
        const edit = this.heightEdit;
        if (edit?.target.kind === 'object')
            this.helpers.preview({
                mapId: edit.target.mapId,
                objectId: edit.target.id,
                path: edit.path,
                position: edit.position
            });
    }
    cancelHeightEdit(): void {
        if (!this.heightEdit) return;
        this.heightEdit = undefined;
        this.helpers.preview();
        this.invalidatePreview();
        this.publishPreview();
        this.changed.next();
    }
    async applyHeightEdit(): Promise<void> {
        const edit = this.heightEdit;
        if (!edit) return;
        if (edit.position.every((value, index) => value === edit.original[index])) {
            this.cancelHeightEdit();
            this.focusView();
            return;
        }
        const target = edit.target;
        if (target.kind === 'object') {
            const doc = this.docs.documents.get(target.mapId);
            if (!doc) throw new Error('Drawing document no longer exists.');
            await this.docs.objectEdit(
                doc,
                [{type: 'set', id: target.id, path: edit.path, value: edit.position}],
                target.revision,
                true
            );
        } else {
            await this.queue;
            if (
                target.identity !== this.objectIdentity ||
                !this.points[target.index] ||
                this.points[target.index].some((value, index) => value !== edit.original[index])
            )
                throw new Error('Vertex changed while editing height.');
            this.points[target.index] = [...edit.position];
            this.publishCommitted();
            await this.queue;
            void this.persistPending();
        }
        if (this.heightEdit !== edit) return;
        this.heightEdit = undefined;
        this.helpers.preview();
        this.invalidatePreview();
        if (this.editing) await this.refreshEditing();
        else this.placementHandles();
        this.publishPreview();
        this.changed.next();
        this.focusView();
    }
    get canDeleteFocusedVertex(): boolean {
        return this.active && !!this.selectedHandle && this.focusedHandlePath === this.docs.selectedPath;
    }
    get placingVertex(): boolean {
        return !!this.editGesture?.placement;
    }
    get selectedSegment(): number | undefined {
        if (
            this.editing?.mapId !== this.docs.activeId ||
            this.editing?.object.id !== this.docs.selectedObjectId
        )
            return undefined;
        const author = this.editing?.object.feature['erdblick:drawing'];
        if (author?.kind !== 'polyline' && author?.kind !== 'polygon') return undefined;
        const match = this.docs.selectedPath.match(
            /^(?:segment\/|\/erdblick:drawing\/(?:points|curves)\/)(\d+)(?:\/\d+)?$/
        );
        const index = match ? +match[1] : undefined;
        return index !== undefined &&
            index < (author.points?.length ?? 0) - (author.kind === 'polygon' ? 0 : 1)
            ? index
            : undefined;
    }
    get selectedSegmentCurved(): boolean {
        return (
            this.selectedSegment !== undefined &&
            !!this.editing?.object.feature['erdblick:drawing']?.curves?.[this.selectedSegment]
        );
    }
    /** Curve controls use the same native, revision-checked operation as helpers and MCP. */
    async curveSegment(enabled: boolean, reportOnly = true, signal?: AbortSignal): Promise<void> {
        const editing = this.editing,
            index = this.selectedSegment,
            epoch = this.inputEpoch;
        if (!editing || index === undefined) return;
        const doc = this.docs.documents.get(editing.mapId);
        if (!doc) return;
        try {
            await this.docs.objectEdit(
                doc,
                [{type: 'curve', id: editing.object.id, index, enabled}],
                editing.object.revision,
                true,
                signal
            );
            this.docs.notify('curve', '');
            if (this.inputEpoch === epoch && this.editing?.object.id === editing.object.id)
                await this.refreshEditing();
        } catch (error) {
            this.docs.notify('curve', error);
            if (!reportOnly) throw error;
        }
    }
    /** Midpoint actions share native geographic/planar interpolation with the curve evaluator. */
    private segmentHandles(author: DrawingAuthoring): DrawingHandle[] {
        const positions: DrawingPosition[] = JSON.parse(
            coreLib.drawingEvaluate(JSON.stringify({action: 'segment-handles', authoring: author}))
        );
        return positions.map((position, index) => ({path: 'segment/' + index, position, kind: 'segment'}));
    }
    /** Only clicked line tools expose curve actions during placement; pen strokes keep pointer capture. */
    private placementHandles(): void {
        this.handles =
            ['polyline', 'distance', 'angle'].includes(this.mode) && this.points.length > 1
                ? this.segmentHandles(this.authoring())
                : [];
        if (this.space === '3d' && !['pen', 'annotation'].includes(this.mode))
            this.handles.push(
                ...this.points.map((position, index) => ({
                    path: '/erdblick:drawing/points/' + index,
                    position
                }))
            );
    }
    /** Consume a segment action before placement, then edit the existing object's controls. */
    private beginCurve(index: number, reportOnly = true, signal?: AbortSignal): Promise<void> {
        if (this.curveTransition) return this.curveTransition;
        return (this.curveTransition = (async () => {
            const placing = this.mode !== 'select',
                mode = this.mode;
            const paused = this.pause(),
                epoch = this.inputEpoch;
            await paused;
            if (epoch !== this.inputEpoch || this.destroyed) return;
            const mapId = this.editing?.mapId ?? this.committedId,
                id = this.editing?.object.id ?? this.objectId;
            if (!mapId || !id) return;
            await this.docs.documents.get(mapId)?.mutation;
            if (epoch !== this.inputEpoch || this.destroyed) return;
            signal?.throwIfAborted();
            await this.editTarget(mapId, id);
            signal?.throwIfAborted();
            if (!this.active || this.editing?.mapId !== mapId || this.editing.object.id !== id) return;
            if (placing) this.continuation = {mode, mapId, id};
            await this.docs.selectObject(mapId, id, '/erdblick:drawing/points/' + index, true);
            if (!this.selectedSegmentCurved) await this.curveSegment(true, reportOnly, signal);
            await this.docs.selectTarget(
                {mapId, objectId: id, path: 'segment/' + index, kind: 'segment'},
                true
            );
            this.helpers.openSelection(false);
        })()
            .catch(error => {
                this.docs.notify('curve', error);
                if (!reportOnly) throw error;
            })
            .finally(() => {
                this.curveTransition = undefined;
                this.changed.next();
            }));
    }
    get canContinueLine(): boolean {
        return (
            !!this.continuation &&
            this.editing?.mapId === this.continuation.mapId &&
            this.editing?.object.id === this.continuation.id
        );
    }
    /** Continue the same line and identity, retaining accepted curve edits and measurement settings. */
    async continueLine(): Promise<void> {
        if (this.curveTransition || !this.canContinueLine) return;
        const continuation = this.continuation!,
            paused = this.pause(),
            epoch = this.inputEpoch;
        await paused;
        await this.docs.documents.get(continuation.mapId)?.mutation;
        await this.refreshEditing();
        if (epoch !== this.inputEpoch || !this.canContinueLine) return;
        const author = recognizedDrawingAuthoring(this.editing?.object.feature['erdblick:drawing']);
        if (!author?.points) return;
        this.continuedAuthor = structuredClone(author);
        this.points = structuredClone(author.points);
        this.curves = structuredClone(author.curves ?? {});
        this.placementMeasurementsEnabled = author.measurements?.enabled ?? false;
        this.mode = continuation.mode;
        this.committedId = continuation.mapId;
        this.objectId = continuation.id;
        this.editing = undefined;
        this.focusedHandlePath = '';
        this.continuation = undefined;
        this.committedText = JSON.stringify(this.authoring());
        this.bindDocumentInput(this.docs.documents.get(continuation.mapId)!);
        this.placementHandles();
        this.start();
        this.focusView();
    }
    /** Select then click a destination offers the same validated edit without dragging. */
    placeSelectedVertex(): void {
        const handle = this.selectedHandle;
        if (!handle || !this.editing || !this.compatibleView || !this.helpers.guardGesture()) return;
        ++this.inputEpoch;
        this.active = true;
        this.editGesture = {
            target: this.handleTarget(handle),
            path: handle.coordinatePath ?? handle.path,
            start: handle.position,
            position: handle.position,
            revision: this.editing.object.revision,
            placement: true
        };
        this.changed.next();
    }
    /** Delete only the selected coordinate; native validation preserves minimum sizes and closure. */
    async deleteSelectedVertex(): Promise<void> {
        const handle = this.selectedHandle,
            editing = this.editing;
        if (!handle || !editing) return;
        const doc = this.docs.documents.get(editing.mapId);
        if (!doc) return;
        const match = handle.path.match(/^(.*)\/(\d+)$/),
            curve = handle.path.match(/^\/erdblick:drawing\/curves\/(\d+)\//);
        const operation: DrawingObjectEdit = curve
            ? {type: 'curve', id: editing.object.id, index: +curve[1], enabled: false}
            : match
              ? {type: 'deleteVertex', id: editing.object.id, path: match[1], index: +match[2]}
              : {type: 'delete', id: editing.object.id};
        try {
            await this.docs.objectEdit(doc, [operation], editing.object.revision, true);
        } catch (error) {
            this.docs.notify('edit', error);
        }
    }
    /** Read a selected object's bounded metadata only when selection or its revision changes. */
    private async refreshMeasurementSelection(): Promise<void> {
        const mapId = this.docs.activeId,
            id = this.docs.selectedObjectId;
        const key =
            this.readSelectedMeasurements && mapId && id
                ? `${this.measurementBasis}:${mapId}:${id}:${this.sources.sources.get(mapId)?.summary.revision}`
                : '';
        if (key === this.measurementSelectionKey) return;
        this.measurementSelectionKey = key;
        this.measurementSelection = undefined;
        if (!key) return;
        try {
            const branch = await this.sources.branch(mapId, {
                id,
                count: 1,
                measurementBasis: this.measurementBasis
            });
            if (key !== this.measurementSelectionKey || this.destroyed) return;
            if (branch.object)
                this.measurementSelection = {
                    mapId,
                    object: branch.object,
                    geometryType: branch.row?.geometryType ?? ''
                };
            this.changed.next();
        } catch (error) {
            if (key === this.measurementSelectionKey) {
                this.measurementSelectionKey = '';
                this.docs.notify('measurements', error);
            }
        }
    }
    private get readSelectedMeasurements(): boolean {
        return (
            (!this.editing || this.editing.object.id !== this.docs.selectedObjectId) &&
            (this.mode === 'select' ||
                (!this.active && (!this.points.length || this.committedId !== this.docs.activeId)))
        );
    }
    get measurementLoading(): boolean {
        return this.readSelectedMeasurements && !!this.docs.selectedObjectId && !this.measurementObject;
    }
    get measurementObject() {
        return (
            (this.editing?.object.id === this.docs.selectedObjectId ? this.editing : undefined) ??
            (this.readSelectedMeasurements &&
            this.measurementSelection?.mapId === this.docs.activeId &&
            this.measurementSelection.object.id === this.docs.selectedObjectId
                ? this.measurementSelection
                : undefined)
        );
    }
    get measurementFamily(): DrawingMeasurementFamily | undefined {
        const object = this.measurementObject?.object;
        return object
            ? drawingMeasurementFamily(
                  object.feature['erdblick:drawing']?.kind,
                  (object.feature.geometry as {type?: string})?.type ??
                      this.measurementSelection?.geometryType
              )
            : drawingMeasurementFamily(this.authoring().kind);
    }
    get configuredMeasurements(): DrawingMeasurements {
        return {...this.state.measurementPreferences.value, enabled: this.measurementEnabled};
    }
    get measurements(): DrawingMeasurements {
        return effectiveDrawingMeasurements(this.configuredMeasurements, this.measurementFamily);
    }
    get measurementUnit(): DrawingUnit {
        return this.state.unit.value;
    }
    get measurementEnabled(): boolean {
        const selected = this.measurementObject;
        return selected
            ? selected.object.feature['erdblick:drawing']?.measurements?.enabled ?? false
            : this.placementMeasurementsEnabled ?? this.state.measurementPreferences.value.enabled;
    }
    private rememberMeasurements(patch: DrawingMeasurements, unit?: DrawingUnit): void {
        this.state.measurementPreferences.next(
            drawingMeasurementPreferencesSchema.parse({...this.state.measurementPreferences.value, ...patch})
        );
        if (unit) this.state.unit.next(unit);
    }
    /** Options and units are global. Only changing visibility may edit a document. */
    async configureMeasurements(
        patch: DrawingMeasurements,
        unit?: DrawingUnit,
        options: {defaultsOnly?: boolean; target?: {mapId: string; objectId: string; revision: number}} = {}
    ): Promise<void> {
        drawingMeasurementSchema.parse(patch);
        if (!options.defaultsOnly && this.readSelectedMeasurements && this.docs.selectedObjectId) {
            const key = this.docs.activeId + ':' + this.docs.selectedObjectId;
            await this.refreshMeasurementSelection();
            if (key !== this.docs.activeId + ':' + this.docs.selectedObjectId || this.measurementLoading)
                throw new Error('The selected measurement target changed. Refresh before editing.');
        }
        if (this.measurementBusy || this.docs.workspaceBusy || this.clearing)
            throw new Error('Wait for the current drawing operation.');
        const selected = this.measurementObject,
            target = options.target;
        const mapId = selected?.mapId ?? this.committedId,
            id = selected?.object.id ?? this.objectId,
            generation = this.generation;
        if (
            target &&
            (target.mapId !== mapId ||
                target.objectId !== id ||
                target.revision !== this.sources.sources.get(mapId!)?.summary.revision)
        )
            throw new Error('The measurement target changed. Refresh before editing.');
        if (options.defaultsOnly || patch.enabled === undefined) {
            this.rememberMeasurements(patch, unit);
            return;
        }
        this.measurementBusy = true;
        this.changed.next();
        try {
            if (selected) {
                await this.docs.measurementEdit(
                    selected.mapId,
                    selected.object.id,
                    {enabled: patch.enabled},
                    target?.revision ?? selected.object.revision,
                    true
                );
                await this.refreshEditing();
                await this.refreshMeasurementSelection();
            } else {
                this.placementMeasurementsEnabled = patch.enabled;
                this.publishCommitted();
                this.publishPreview();
                if (this.points.length) await this.persistPending();
                await this.queue;
                if (this.errors.document) throw new Error(this.errors.document);
                if (generation !== this.generation)
                    throw new Error('The drawing changed while configuring measurements.');
            }
            this.rememberMeasurements(patch, unit);
            this.docs.notify('measurements', '');
        } finally {
            this.measurementBusy = false;
            this.changed.next();
        }
    }
    private authoring(points = this.points): DrawingAuthoring {
        const kind =
            this.mode === 'distance' || this.mode === 'angle' || this.mode === 'pen' || this.mode === 'select'
                ? 'polyline'
                : this.mode === 'area'
                  ? 'polygon'
                  : this.mode;
        return {
            version: 2,
            kind,
            ...(kind === 'annotation' ? {text: this.annotation} : {}),
            ...this.continuedAuthor,
            measurements: {
                enabled: this.placementMeasurementsEnabled ?? this.state.measurementPreferences.value.enabled
            },
            points,
            ...(kind === 'polyline' ? {curves: this.curves} : {})
        };
    }
    /** Accepted selection is complete; retained placement points must not block a different tool. */
    private get completeShape(): boolean {
        return (
            this.mode === 'select' ||
            ((this.mode !== 'annotation' || (!this.annotationPrompt && !!this.annotation.trim())) &&
                this.points.length >=
                    (this.mode === 'point' || this.mode === 'annotation'
                        ? 1
                        : this.mode === 'area' || this.mode === 'polygon'
                          ? 3
                          : 2))
        );
    }
    /** Style is stored with generated GeoJSON so exported drawings retain the chosen color. */
    setColor(color: string): void {
        if (!/^#[0-9a-f]{6}$/i.test(color)) return;
        this.color = color;
        if (this.mode === 'select' && this.docs.selectedObjectId) {
            const mapId = this.docs.activeId,
                id = this.docs.selectedObjectId,
                revision = this.sources.sources.get(mapId)?.summary.revision;
            clearTimeout(this.colorTimer);
            if (revision !== undefined) this.colorPending = {mapId, id, color, revision};
            this.colorTimer = setTimeout(() => void this.flushColor(), 180);
        } else this.publishCommitted();
        this.publishPreview();
        this.changed.next();
    }
    /** Flush a picker gesture as one history edit before Save, Close or target changes. */
    private async flushColor(): Promise<void> {
        clearTimeout(this.colorTimer);
        const pending = this.colorPending;
        this.colorPending = undefined;
        await this.colorWork;
        if (!pending) return;
        const doc = this.docs.documents.get(pending.mapId);
        if (!doc) return;
        this.colorWork = this.docs
            .objectEdit(
                doc,
                [{type: 'set', id: pending.id, path: '/properties/color', value: pending.color}],
                pending.revision,
                true
            )
            .catch(error => this.docs.notify('color', error));
        await this.colorWork;
        this.colorWork = undefined;
    }
    /** Reproject a stationary cursor immediately when the Shift key changes. */
    setShift(shift: boolean): void {
        this.shift = shift;
        this.move(this.viewId, this.rawCursor, shift);
        this.changed.next();
    }
    /** Losing window focus clears snapping and finishes only an in-flight pen stroke. */
    blur(): void {
        this.setShift(false);
        if (this.dragging) this.finish();
    }
    private snapped(point: DrawingPosition): DrawingPosition {
        const origin = this.editGesture?.start ?? this.points.at(-1);
        if (!this.shift || !origin || this.snapTarget) return point;
        const [x, y] = JSON.parse(coreLib.drawingSnap(origin[0], origin[1], point[0], point[1]));
        return [x, y, point[2] ?? 0];
    }
    /** A 2D drag changes horizontal coordinates without discarding imported altitude. */
    private dragPosition(point: DrawingPosition, start: DrawingPosition): DrawingPosition {
        return this.space === '2d'
            ? [point[0], point[1], start[2] ?? 0]
            : point;
    }
    /** Freehand strokes capture the pointer while ordinary tools leave map navigation available. */
    private down(viewId: string, point: DrawingPosition, shift = false, handle?: DrawingHandle): boolean {
        if (!this.compatibleView || this.clearing || viewId !== this.viewId) return false;
        // Complete explicit placement before handling ordinary selection; its moving preview can
        // occupy the destination.
        if (this.active && this.editGesture?.placement) {
            this.move(viewId, point, shift);
            return true;
        }
        if (handle) {
            if (!this.helpers.guardGesture()) return true;
            if (handle.kind === 'height') {
                this.beginHeightEdit(handle);
                return true;
            }
            if (this.heightEdit) return true;
            const press = {
                handle,
                shift,
                start: handle.position,
                point: handle.position,
                moved: false,
                released: false,
                viewId,
                ready: true,
                active: this.active
            };
            this.handlePress = press;
            const target = this.handleTarget(handle);
            if (!target) {
                this.focusedHandlePath = handle.path;
                this.changed.next();
                return true;
            }
            if (this.active) {
                if (this.editing?.mapId === target.mapId && this.editing.object.id === target.objectId) {
                    if (handle.kind !== 'segment') this.startHandleGesture(press);
                } else {
                    press.ready = false;
                    void this.editTarget(target.mapId, target.objectId, {preserveSelection: true})
                        .then(() => {
                            if (this.handlePress !== press) return;
                            press.ready = true;
                            if (handle.kind !== 'segment') this.startHandleGesture(press);
                            if (press.moved) this.move(viewId, press.point, shift);
                            if (press.released) this.up(viewId, press.point);
                        })
                        .catch(error => {
                            if (this.handlePress === press) {
                                this.handlePress = undefined;
                                this.helpers.preview();
                            }
                            this.docs.notify('edit', error);
                        });
                }
            }
            return true;
        }
        if (!this.active) return false;
        if (this.heightEdit) return true;
        if (this.mode !== 'pen') return false;
        const scale = this.views.drawingViewGeometry?.get(viewId)?.metersPerPixel(point);
        this.strokeTolerance = Math.max(0.001, Math.min(50000, (scale ?? 1) * 1.5));
        this.shift = shift;
        this.dragging = true;
        this.appendPoint(this.snapped(point));
        return true;
    }
    /** A secondary handle waits only for its bounded object context, retaining the latest pointer. */
    private startHandleGesture(press: NonNullable<DrawingToolsService['handlePress']>): void {
        if (!this.editing || !press.active) return;
        if (this.editing.fieldsOnly) {
            press.active = false;
            this.docs.notify('handles', 'Use the paged fields to edit this large object.', 'warning');
            return;
        }
        const native = this.handles.find(handle => handle.path === press.handle.path);
        if (native) press.handle = native;
        this.editGesture = {
            target: this.handleTarget(press.handle),
            path: press.handle.coordinatePath ?? press.handle.path,
            start: press.start,
            position: press.start,
            revision: this.editing.object.revision
        };
        this.changed.next();
    }
    /** A completed selection click never creates a geometry mutation, including with Shift. */
    private async selectHandle(press: NonNullable<DrawingToolsService['handlePress']>): Promise<void> {
        const target = this.handleTarget(press.handle);
        if (!target) return;
        await this.docs.selectTarget(target, true);
        await this.revealInTray(target.mapId, target.objectId);
        this.focusedHandlePath = target.path;
        await this.openSelectedHelpers();
        this.changed.next();
    }
    private up(viewId: string, point?: DrawingPosition): void {
        if (viewId === this.viewId && this.heightEdit) {
            void this.applyHeightEdit().catch(error => this.docs.notify('height', error));
            return;
        }
        const press = this.handlePress;
        if (press && press.viewId === viewId) {
            if (!press.ready) {
                press.released = true;
                return;
            }
            this.handlePress = undefined;
            if (press.handle.kind === 'segment') {
                this.editGesture = undefined;
                if (!press.moved) {
                    if (!press.active)
                        void this.selectHandle(press).catch(error => this.docs.notify('edit', error));
                    else this.beginCurve(Number(press.handle.path.slice(8)));
                }
                return;
            }
            if (!press.moved || !press.active) {
                this.editGesture = undefined;
                this.helpers.preview();
                this.invalidatePreview();
                this.restoreHandles();
                void this.selectHandle(press).catch(error => this.docs.notify('edit', error));
                return;
            }
        }
        if (viewId === this.viewId && this.editGesture && this.editing) {
            const gesture = this.editGesture,
                editing = this.editing,
                epoch = this.inputEpoch;
            const target = gesture.target ?? {
                mapId: editing.mapId,
                objectId: editing.object.id,
                kind: 'vertex' as const,
                path: gesture.path,
                position: gesture.position
            };
            this.invalidatePreview();
            this.editGesture = undefined;
            this.publishPreview();
            this.changed.next();
            const doc = this.docs.documents.get(editing.mapId);
            if (!doc) return;
            void this.docs
                .objectEdit(
                    doc,
                    [{type: 'set', id: editing.object.id, path: gesture.path, value: gesture.position}],
                    gesture.revision,
                    true
                )
                .then(async () => {
                    if (epoch !== this.inputEpoch) return;
                    await this.refreshEditing();
                    if (epoch !== this.inputEpoch || this.editing?.object.id !== editing.object.id) return;
                    await this.docs.selectTarget(target, true);
                    this.focusedHandlePath = target.path;
                    this.helpers.openSelection(false);
                })
                .catch(error => {
                    this.docs.notify('drag', error);
                    this.restoreHandles();
                    void this.refreshEditing();
                })
                .finally(() => {
                    this.helpers.preview();
                    this.changed.next();
                });
            return;
        }
        if (!this.dragging || viewId !== this.viewId) return;
        if (point) this.appendPoint(this.snapped(point));
        this.finish();
    }

    /** Consume tool clicks before feature inspection, while preserving unrelated view input. */
    private click(viewId: string, point: DrawingPosition, shift = false): boolean {
        if (!this.active || !this.compatibleView || this.viewId !== viewId) return false;

        if (this.placingVertex) {
            this.move(viewId, point, shift);
            this.up(viewId, point);
            return true;
        }
        if (this.heightEdit) return true;
        if (this.mode === 'select') return false;
        if (this.clearing || this.mode === 'pen') return true;
        this.shift = shift;
        if (this.mode === 'annotation') this.annotationPrompt = true;
        this.appendPoint(this.snapped(point));
        if (
            this.mode === 'point' ||
            this.mode === 'annotation' ||
            (this.mode === 'angle' && this.points.length === 3) ||
            (this.mode === 'ellipse' && this.points.length === 2)
        )
            this.finish();
        return true;
    }

    private appendPoint(point: DrawingPosition): void {
        if (this.points.length >= 10000) {
            this.errors.input = 'Drawing is limited to 10,000 positions.';
            this.docs.notify('input', this.errors.input);
            this.changed.next();
            return;
        }
        if (!this.compatibleView) {
            this.finish();
            return;
        }
        point = [point[0], point[1], this.space === '3d' ? (point[2] ?? 0) : 0];
        if (this.mode === 'ellipse' && this.points.length)
            this.points[0] = [this.points[0][0], this.points[0][1], point[2]];
        if (this.mode === 'pen' && this.strokeTolerance !== undefined) {
            const scale = this.views.drawingViewGeometry?.get(this.viewId)?.metersPerPixel(point);
            if (scale !== undefined && Number.isFinite(scale) && scale > 0)
                this.strokeTolerance = Math.min(this.strokeTolerance, Math.max(0.001, scale * 1.5));
        }

        const previous = this.points.at(-1);
        if (previous && this.distance(previous, point) < 0.001) return;
        this.invalidatePreview(false);
        this.placementMeasurementsEnabled ??= this.state.measurementPreferences.value.enabled;
        this.points.push(point);
        this.cursor = point;
        void this.persistPending().catch(error => this.fail(error));
        this.focusedHandlePath = '';
        this.placementHandles();
        this.publishCommitted();
        this.publishPreview();
        this.changed.next();
    }

    /** Place the text only after the user supplies its label; cancelling leaves no placeholder feature. */
    completeAnnotation(text: string): void {
        if (!this.annotationPrompt || !text.trim()) return;
        if (new TextEncoder().encode(text).length > 4096) {
            this.docs.notify('annotation', 'A label supports at most 4,096 UTF-8 bytes.', 'warning');
            return;
        }
        this.annotation = text;
        this.annotationPrompt = false;
        this.publishCommitted();
        void this.persistPending().catch(error => this.fail(error));
        this.finish();
    }
    /** Coalesce pointer work and keep the preview independent of the document worker. */
    private move(viewId: string, point?: DrawingPosition, shift = this.shift): void {
        const press = this.handlePress;
        if (press && press.viewId === viewId) {
            if (point) {
                press.point = point;
                press.moved = true;
            }
            if (!press.active || press.handle.kind === 'segment') return;
            if (!press.ready) {
                const target = this.handleTarget(press.handle);
                if (target && point)
                    this.helpers.preview({
                        ...target,
                        path: press.handle.coordinatePath ?? press.handle.path,
                        position: this.dragPosition(point, press.start)
                    });
                return;
            }
        }
        if (!this.active || !this.compatibleView || viewId !== this.viewId) return;
        if (this.heightEdit) {
            if (point) this.previewHeight(point[2] ?? this.heightEdit.original[2] ?? 0);
            return;
        }
        if (viewId === this.viewId && this.editGesture && point) {
            this.shift = shift;
            point = this.dragPosition(this.snapped(point), this.editGesture.start);
            this.editGesture.position = point;
            const handle = this.handles.find(
                item => (item.coordinatePath ?? item.path) === this.editGesture!.path
            );
            if (handle) handle.position = point;
        } else {
            if (!this.active || this.viewId !== viewId) return;
            this.shift = shift;
            this.rawCursor = point;
            this.cursor = point ? this.snapped(point) : undefined;
        }
        if (this.frame === undefined)
            this.frame = requestAnimationFrame(() => {
                this.frame = undefined;
                if (this.destroyed) return;
                if (this.dragging && this.cursor) {
                    const previous = this.points.at(-1);
                    const threshold = (this.strokeTolerance ?? 1) * 0.5;
                    if (!previous || this.distance(previous, this.cursor) >= threshold)
                        this.appendPoint(this.cursor);
                }
                this.publishPreview();
                if (this.editGesture && this.editing) {
                    this.helpers.preview({
                        mapId: this.editing.mapId,
                        objectId: this.editing.object.id,
                        path: this.editGesture.path,
                        position: this.editGesture.position
                    });
                    this.changed.next();
                }
            });
    }
    /** Preview pending text through the native label path without inserting a document object. */
    previewAnnotation(text: string): void {
        this.annotation = text;
        this.publishPreview();
        void this.persistPending().catch(error => this.fail(error));
    }
    /** Notify scalar readouts independently while retaining edit handles across cursor updates. */
    private applyMetrics(reply: DrawingReply): void {
        const metrics = reply.metrics;
        if (!metrics) return;
        const next = [
            metrics.tailMeters,
            (metrics.lengthMeters ?? 0) - metrics.tailMeters,
            metrics.areaSquareMeters ?? null,
            metrics.perimeterMeters ?? 0,
            metrics.anglesDegrees?.at(-1) ?? null
        ];
        const previous = [
            this.tailMeters,
            this.totalMeters,
            this.areaSquareMeters,
            this.perimeterMeters,
            this.angleDegrees
        ];
        this.tailMeters = next[0] ?? 0;
        this.totalMeters = next[1] ?? 0;
        this.areaSquareMeters = next[2];
        this.perimeterMeters = next[3] ?? 0;
        this.angleDegrees = next[4];
        this.metricsHint = metrics.warning ?? '';
        this.docs.notify(
            'preview-detail',
            reply.stats?.presentationLimited
                ? 'Preview detail is limited. Saved geometry and measurements retain full precision.'
                : '', 'warning'
        );
        if (next.some((value, index) => value !== previous[index])) this.readoutChanged.next();
    }

    /** Fence old worker results before ending input or changing its authoritative controls. */
    private invalidatePreview(hide = true): void {
        ++this.previewEpoch;
        this.previewText = '';
        this.previewPending = undefined;
        if (this.frame !== undefined) {
            cancelAnimationFrame(this.frame);
            this.frame = undefined;
        }
        if (hide && this.previewId) this.restrictView(this.previewId, '');
    }

    /** ESC ends input and removes the cursor tail without committing it. */
    finish(invalidateInput = true, keepHelpers = false): void {
        if (!keepHelpers) this.helpers.dismiss();
        this.helpers.preview();
        if (!keepHelpers) this.handlePress = undefined;
        const stroke = this.dragging && this.mode === 'pen';
        if (invalidateInput) ++this.inputEpoch;
        this.invalidatePreview();
        const restore = !!this.editGesture;
        this.editGesture = undefined;
        this.heightEdit = undefined;
        this.active = false;
        this.dragging = false;
        this.cursor = undefined;
        this.rawCursor = undefined;
        this.tailMeters = 0;
        if (restore) this.restoreHandles();
        if (stroke) {
            this.committedText = '';
            this.publishCommitted();
        }
        this.publishPreview();
        this.changed.next();
    }
    /** Backspace repeatedly removes the last committed position, including the final one. */
    backspace(): void {
        if (this.clearing) return;
        this.errors.input = '';
        this.invalidatePreview();
        this.points.pop();
        this.curves = Object.fromEntries(
            Object.entries(this.curves ?? {}).filter(([index]) => +index < this.points.length - 1)
        );
        this.placementHandles();
        if (!this.points.length) {
            this.totalMeters = 0;
            this.tailMeters = 0;
        }
        if (this.rawCursor) this.cursor = this.snapped(this.rawCursor);
        void this.persistPending().catch(error => this.fail(error));
        this.publishCommitted();
        this.publishPreview();
        this.changed.next();
    }
    /** Clear committed geometry through the same persistent GeoJSON document. */
    clear(): Promise<void> {
        if (this.closing) return this.closing;
        return (this.clearingTask ??= this.clearMeasurement().finally(() => {
            this.clearingTask = undefined;
        }));
    }
    /** Reset transient geometry without touching the active source or its history. */
    private resetPlacement(): void {
        this.points = [];
        this.cursor = undefined;
        this.rawCursor = undefined;
        this.curves = {};
        this.continuedAuthor = undefined;
        this.placementMeasurementsEnabled = undefined;
        this.continuation = undefined;
        this.strokeTolerance = undefined;
        this.handles = [];
        this.focusedHandlePath = '';
        this.annotation = '';
        this.annotationPrompt = false;
        this.heightEdit = undefined;
        this.placementHint = '';
        this.metricsHint = '';
        this.totalMeters = this.tailMeters = this.areaSquareMeters = this.angleDegrees = this.perimeterMeters = 0;
    }

    private async clearMeasurement(): Promise<void> {
        const pending = this.docs.activeDocument;
        if (pending?.pendingObject && (!this.completeShape || !this.points.length)) {
            await this.queue;
            if (pending === this.docs.activeDocument) this.discardUnfinished(pending);
            return;
        }
        this.invalidatePreview();
        this.dragging = false;
        this.clearing = true;
        ++this.generation;
        this.committedPending = [];
        this.previewPending = undefined;
        await Promise.all([this.starting, this.queue, this.previewQueue]);
        this.resetPlacement();
        const doc = this.committedId ? this.docs.documents.get(this.committedId) : undefined;
        this.errors.input = '';
        this.docs.notify('incomplete', '');
        if (doc) {
            doc.pendingObject = undefined;
            this.docs.persist(doc);
        }
        if (doc && this.objectId)
            await this.docs
                .objectEdit(doc, [{type: 'delete', id: this.objectId}], undefined, true)
                .then(() => {
                    this.errors.document = '';
                })
                .catch(error => this.fail(error));
        if (this.previewId)
            await this.sources
                .remove(this.previewId)
                .then(() => {
                    this.errors.preview = '';
                })
                .catch(error => this.fail(error, 'preview'));
        this.previewId = undefined;
        this.committedText = '';
        this.previewText = '';
        this.objectId = undefined;
        this.objectIdentity = crypto.randomUUID();
        this.clearing = false;
        this.changed.next();
    }
    /** Drain accepted controls before deciding whether there is anything to keep. */
    close(): Promise<void> {
        if (!this.workspaceOpen || this.starting || this.curveTransition) return Promise.resolve();
        return this.runTransition(async () => {
            if (!(await this.docs.leaveEditor(true))) return;
            await this.pause(true, true);
            if (this.docs.requestClose()) await this.docs.releaseWorkspace();
        });
    }

    /** Successful removal, exit and replacement all drain the same transient state. */
    private async closeMeasurement(switching: boolean): Promise<void> {
        this.toolChoice?.resolve('cancel');
        this.finish(!switching);
        this.editing = undefined;
        this.highlight('');
        await this.clearingTask;
        this.clearing = true;
        await Promise.all([this.queue, this.previewQueue]);
        ++this.generation;
        const doc = this.committedId ? this.docs.documents.get(this.committedId) : undefined;
        if (doc) doc.stopInput = undefined;
        if (this.previewId)
            await this.sources.remove(this.previewId).catch(error => this.fail(error, 'preview'));
        this.committedId = undefined;
        this.previewId = undefined;
        this.committedPending = [];
        this.previewPending = undefined;
        this.committedText = '';
        this.previewText = '';
        this.objectId = undefined;
        this.objectIdentity = crypto.randomUUID();
        this.resetPlacement();
        this.shift = false;
        if (!switching) {
            this.workspaceOpen = false;
            this.docs.trayVisible = false;
        }
        this.clearing = false;
        this.errors.input = '';
        this.errors.document = '';
        this.errors.preview = '';
        this.docs.notify('preview', '');
        this.changed.next();
    }
    /** Protect a click waiting for its first document or latest native geometry during page exit. */
    get pendingUpdates(): boolean {
        return (
            !!this.starting || this.committedFlushing || !!this.committedPending.length || !!this.clearingTask
        );
    }

    /** Display unit changes never modify geometry or accumulated meter values. */
    format(value: number | null | undefined, unit = this.state.unit.value, area = false): string {
        if (value == null || !Number.isFinite(value)) return 'Unavailable';
        const {meters, symbol} = DRAWING_UNITS[unit];
        const scaled = value / (area ? meters * meters : meters);
        return scaled.toLocaleString(undefined, {maximumFractionDigits: meters === 1 ? 2 : 4}) +
            ' ' + symbol + (area ? '²' : '');
    }
    formatArea(area: number | null | undefined, unit = this.state.unit.value): string {
        return this.format(area, unit, true);
    }
    /** Measure pointer spacing with a physical chord between consecutive positions. */
    private distance(a: DrawingPosition, b: DrawingPosition): number {
        return this.space === '2d'
            ? coreLib.drawingDistance(a[0], a[1], b[0], b[1])
            : coreLib.drawingPointDistance(a[0], a[1], a[2] ?? 0, b[0], b[1], b[2] ?? 0);
    }

    /** Serialize click/history mutations, skipping superseded generations after Clear. */
    private publishCommitted(): void {
        if ((this.dragging && this.mode === 'pen') || this.annotationPrompt) return;
        if (this.clearing || (!this.points.length && !this.committedId && !this.committedFlushing)) return;
        const text = JSON.stringify(this.authoring()),
            generation = this.generation;
        if (text === this.committedText) return;
        this.committedText = text;
        this.committedPending.push({
            text,
            generation,
            mode: this.mode,
            identity: this.objectIdentity,
            color: this.color,
            strokeToleranceMeters: this.mode === 'pen' ? this.strokeTolerance : undefined
        });
        if (this.committedFlushing) return;
        this.committedFlushing = true;
        this.queue = this.flushCommitted().catch(error => {
            this.committedText = '';
            this.fail(error);
        });
    }

    /** Keep each accepted action in order; only cursor previews coalesce. */
    private async flushCommitted(): Promise<void> {
        try {
            while (this.committedPending.length) {
                const {text, generation, mode, identity, color, strokeToleranceMeters} =
                    this.committedPending.shift()!;
                if (generation !== this.generation) continue;
                try {
                    const authoring: DrawingAuthoring = JSON.parse(text);
                    const minimum = ['point', 'annotation'].includes(authoring.kind)
                        ? 1
                        : authoring.kind === 'polygon'
                          ? 3
                          : 2;
                    await this.ensureDocument();
                    const doc = this.docs.documents.get(this.committedId!)!;
                    const input: DrawingInputHistory = {mode, identity};
                    if ((authoring.points?.length ?? 0) < minimum) {
                        input.pending = authoring;
                        if (this.objectId) {
                            doc.nextInputHistory = input;
                            await this.docs.objectEdit(
                                doc,
                                [{type: 'delete', id: this.objectId}],
                                undefined,
                                true
                            );
                        } else this.docs.recordInput(doc, input);
                        this.objectId = undefined;
                        await this.persistPending();
                        continue;
                    }
                    doc.nextInputHistory = input;
                    doc.pendingObject = undefined;
                    if (this.objectId)
                        await this.docs.objectEdit(
                            doc,
                            [
                                {type: 'author', id: this.objectId, value: authoring, strokeToleranceMeters},
                                {type: 'set', id: this.objectId, path: '/properties/color', value: color}
                            ],
                            undefined,
                            true
                        );
                    else {
                        await this.docs.objectEdit(
                            doc,
                            [
                                {
                                    type: 'insert',
                                    strokeToleranceMeters,
                                    feature: {
                                        type: 'Feature',
                                        geometry: null,
                                        properties: {
                                            color,
                                            name:
                                                authoring.kind === 'annotation'
                                                    ? authoring.text
                                                    : authoring.kind
                                        },
                                        'erdblick:object': identity,
                                        'erdblick:drawing': authoring
                                    }
                                }
                            ],
                            undefined,
                            true
                        );
                        const count = this.sources.sources.get(doc.mapId)!.summary.rowCount;
                        this.objectId = (await this.sources.rows(doc.mapId, count - 1, 1))[0]?.id;
                        if (this.objectId && this.docs.activeId === doc.mapId)
                            await this.docs.selectObject(doc.mapId, this.objectId, '', true);
                    }
                    if (
                        strokeToleranceMeters !== undefined &&
                        !this.dragging &&
                        this.mode === 'pen' &&
                        this.committedText === text &&
                        generation === this.generation &&
                        this.objectId
                    ) {
                        const branch = await this.sources.branch(doc.mapId, {
                            id: this.objectId,
                            editing: true,
                            count: 1
                        });
                        if (!this.dragging && this.committedText === text && generation === this.generation) {
                            this.points = branch.object!.feature['erdblick:drawing']!.points!;
                            this.strokeTolerance = undefined;
                            this.committedText = JSON.stringify(this.authoring());
                            this.changed.next();
                        }
                    }
                    if (this.errors.document) {
                        this.errors.document = '';
                        this.docs.notify('document', '');
                        this.changed.next();
                    }
                } catch (error) {
                    if (!this.committedPending.length) this.committedText = '';
                    this.fail(error);
                }
            }
        } finally {
            // Release alongside the final pending check, as in the preview lane.
            this.committedFlushing = false;
        }
    }
    /** Queue controls once per frame; native geometry stays in the independent preview worker. */
    private publishPreview(): void {
        if (this.clearing || this.destroyed) return;
        const gesture = this.editGesture,
            editing = this.editing;
        let feature: DrawingPreviewRequest['feature'];
        if (gesture && editing) {
            const author = recognizedDrawingAuthoring(editing.object.feature['erdblick:drawing']);
            // Authored geometry is derived in the worker. Sending its old sampled coordinates
            // would copy potentially megabytes just to move a single control.
            feature =
                author && author.kind !== 'ordinary'
                    ? {...editing.object.feature, geometry: null}
                    : editing.object.feature;
        }
        const heightEdit = this.heightEdit;
        if (heightEdit) {
            if (heightEdit.target.kind === 'object' && editing) feature = editing.object.feature;
            else
                feature = {
                    type: 'Feature',
                    geometry: null,
                    properties: {},
                    'erdblick:drawing': this.authoring()
                };
        }
        if (!feature && !this.points.length && !this.previewId && !this.previewFlushing) return;
        const cursor =
            this.active && this.mode !== 'select' && this.cursor
                ? this.space === '2d'
                    ? ([this.cursor[0], this.cursor[1], 0] as DrawingPosition)
                    : this.cursor
                : undefined;
        const last = this.points.at(-1);
        const hasTail = !!cursor && !!last && cursor.some((value, index) => value !== (last[index] ?? 0));
        const index = this.viewState.viewIds.indexOf(this.viewId);
        const height = index < 0 ? 500 : this.viewState.getCameraPosition(index).height;
        const request: DrawingPreviewRequest = {
            measurementBasis: this.measurementBasis,
            measurementSettings: this.sources.measurementSettings,
            authoring: this.authoring(),
            cursor: hasTail ? cursor : undefined,
            feature,
            strokeToleranceMeters: this.mode === 'pen' ? this.strokeTolerance : undefined,
            edit: heightEdit
                ? {path: heightEdit.path, position: heightEdit.position}
                : gesture
                  ? {path: gesture.path, position: gesture.position}
                  : undefined,
            visible: !!feature || hasTail || (this.annotationPrompt && !!this.annotation.trim()),
            color: this.color,
            toleranceMeters: Math.max(
                0.02,
                Math.min(50000, height / Math.max(1, this.viewBounds?.height ?? window.innerHeight))
            )
        };
        const text = JSON.stringify(request),
            generation = this.previewEpoch;
        if (text === this.previewText) return;
        const mapId = feature && editing ? editing.mapId : this.committedId,
            objectId = feature && editing ? editing.object.id : this.objectId;
        this.previewText = text;
        this.previewPending = {
            text,
            generation,
            viewId: this.viewId,
            target:
                mapId && objectId
                    ? {
                          mapTileKey: coreLib.createMapTileKey('Features', mapId, 'Drawing', 'object/0'),
                          featureId: 'DrawingFeature.' + objectId
                      }
                    : undefined
        };
        if (this.previewFlushing) return;
        this.previewFlushing = true;
        this.previewQueue = this.flushPreview();
    }

    /** One executing and one latest pending revision; retirement rejects both metrics and geometry. */
    private async flushPreview(): Promise<void> {
        try {
            while (this.previewPending && !this.destroyed) {
                const {text, generation, viewId, target} = this.previewPending;
                this.previewPending = undefined;
                if (generation !== this.previewEpoch) continue;
                try {
                    if (!this.previewId) {
                        const id = 'drawing-' + crypto.randomUUID();
                        await this.sources.create(id, EMPTY_DRAWING, 'Measurement preview', true);
                        this.previewId = id;
                        this.restrictView(id, '');
                    }
                    if (generation !== this.previewEpoch || this.destroyed) continue;
                    const reply = await this.sources.updatePreview(
                        this.previewId,
                        text,
                        () => generation === this.previewEpoch && !this.destroyed && !this.clearing
                    );
                    if (!reply) continue;
                    this.previewLabelReplacement = target
                        ? {
                              viewId,
                              target,
                              previewMapTileKey: coreLib.createMapTileKey(
                                  'Features',
                                  this.previewId,
                                  'Drawing',
                                  'object/0'
                              )
                          }
                        : undefined;
                    const request: DrawingPreviewRequest = JSON.parse(text);
                    this.applyMetrics(reply);
                    this.restrictView(this.previewId, request.visible ? this.viewId : '');
                    if (this.errors.preview) {
                        this.errors.preview = '';
                        this.docs.notify('preview', '');
                        this.readoutChanged.next();
                    }
                } catch (error) {
                    if (generation !== this.previewEpoch || this.destroyed) continue;
                    if (!this.previewPending) this.previewText = '';
                    if (this.previewId) this.restrictView(this.previewId, '');
                    this.fail(error, 'preview');
                }
            }
        } finally {
            // Release the running flag in the same turn as the final pending check. A
            // promise finalizer leaves a microtask gap in which a new cursor can be lost.
            this.previewFlushing = false;
        }
    }
    /** Only transient preview sources are limited to the currently focused view. */
    private restrictView(mapId: string, targetView = this.viewId): void {
        this.viewState.viewIds.forEach((id, index) =>
            this.views.setMapLayerVisibility(index, mapId, 'Drawing', id === targetView)
        );
    }
    /** Report native/worker failures in the widget without dropping the editable point history. */
    private fail(error: unknown, lane: 'document' | 'preview' = 'document'): void {
        this.errors[lane] = error instanceof Error ? error.message : String(error);
        this.docs.notify(lane, this.errors[lane]);
        this.changed.next();
    }
    /** Release callbacks and pending animation work with the application. */
    ngOnDestroy(): void {
        this.destroyed = true;
        this.docs.workspaceSession = undefined;
        this.toolChoice?.resolve('cancel');
        this.helpers.destroy();
        this.invalidatePreview();
        clearTimeout(this.colorTimer);
        this.colorPending = undefined;
        this.views.drawingInput = undefined;
        this.subscriptions.unsubscribe();
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.changed.complete();
        this.readoutChanged.complete();
        this.surfacesChanged.complete();
    }
}
