import {InspectionSelectionService} from '../inspection/inspection-selection.service';
import {drawingActions, drawingPositionSchema} from './drawing-action.util';
import {z} from 'zod';
import type {AppActionContributor, AppActionRegistration} from '../action/action-contributor.model';
import {Injectable, OnDestroy, Optional} from '@angular/core';
import {Subject, Subscription} from 'rxjs';
import {coreLib} from '../integrations/wasm.adapter';
import {MapViewService, ViewRecalculationReason} from '../mapview/mapview.service';
import {MapViewState} from '../mapview/mapview.state';
import {DrawingDocumentsService} from './drawing-documents.service';
import {VirtualSourceService} from './virtual-source.service';
import {DrawingState} from './drawing.state';
import {EMPTY_DRAWING, DrawingPosition, DrawingHandle, DrawingAuthoring, DrawingPlane, DrawingObject, DrawingObjectEdit, DrawingPreviewRequest, DrawingReply, recognizedDrawingAuthoring} from './drawing.model';

export type DrawingTool = 'select' | 'polyline' | 'distance' | 'area' | 'angle' | 'pen' | 'point' | 'polygon' | 'ellipse' | 'annotation';

/** One tool owns map clicks at a time, bound to a stable view identity. */
@Injectable({providedIn: 'root'})
export class DrawingToolsService implements OnDestroy, AppActionContributor {
    readonly changed = new Subject<void>();
    readonly readoutChanged = new Subject<void>();
    visible = false;
    active = false;
    clearing = false;
    viewId = '';
    points: DrawingPosition[] = [];
    cursor?: DrawingPosition;
    totalMeters = 0;
    tailMeters = 0;
    private readonly errors = {input: '', document: '', preview: ''};
    get error(): string { return this.errors.document || this.errors.preview || this.errors.input; }
    mode: DrawingTool = 'polyline';
    color = '#ff8a24';
    space: '2d' | '3d' = '2d';
    elevation = 0;
    snapGeometry = false;
    snapPoints = true;
    snapSegments = true;
    snapTolerance = 10;
    private starting?: Promise<void>;
    private transition?: Promise<void>;
    get preparing(): boolean { return !!this.starting || !!this.transition || !!this.curveTransition; }
    annotation = '';
    annotationPrompt = false;
    planeMethod: 'horizontal' | 'through' = 'through';
    projectSnapToPlane = false;
    snapTarget = '';
    private colorTimer?: ReturnType<typeof setTimeout>;
    private colorPending?:{mapId:string;id:string;color:string;revision:number};
    private colorWork?:Promise<void>;
    plane?: DrawingPlane;
    editing?: {mapId: string; object: DrawingObject};
    handles: DrawingHandle[] = [];
    private curveTransition?: Promise<void>;
    private continuation?: {mode: DrawingTool; mapId: string; id: string};
    private continuedAuthor?: DrawingAuthoring;
    private curves: DrawingAuthoring['curves'] = {};
    private strokeTolerance?: number;
    private editingRefresh?: Promise<void>;
    private editGesture?: {path: string; start: DrawingPosition; position: DrawingPosition; revision: number; placement?: boolean};
    private focusedHandlePath='';
    definingPlane = false;
    private planePoints: DrawingPosition[] = [];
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
    private committedPending?: {text: string; generation: number; strokeToleranceMeters?: number};
    private previewPending?: {text: string; generation: number};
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
    constructor(public readonly state: DrawingState, private readonly sources: VirtualSourceService,
                private readonly docs: DrawingDocumentsService, private readonly views: MapViewService,
                private readonly viewState: MapViewState, @Optional() private readonly inspection?: InspectionSelectionService) {
        this.subscriptions.add(this.changed.subscribe(() => views.drawingChanged.next()));
        views.drawingInput = {
            configuration: viewId => viewId === this.viewId && this.compatibleView ? {active: this.active, placing: this.active && (this.mode !== 'select' || this.definingPlane),
                cursor: this.definingPlane || this.editGesture?.placement ? 'crosshair' : this.mode === 'annotation' ? 'text' : this.mode === 'select' ? this.editGesture ? 'grabbing' : 'default' : 'crosshair', snap: this.snapGeometry,
                snapPoints: this.snapPoints, snapSegments: this.snapSegments, tolerance: this.snapTolerance,
                projectSnapToPlane:this.projectSnapToPlane,editedPosition:this.editGesture?.start,constrain:this.shift ? point=>this.snapped(point) : undefined,
                excludeFeatureId: this.editing?.object.id ? 'DrawingFeature.' + this.editing.object.id : undefined,
                excludeMapId: this.editing?.mapId, previewMapId: this.previewId,
                elevation: this.elevation, plane: this.active && !this.definingPlane ? this.plane : undefined, handles: this.active ? this.handles : []} : undefined,
            diagnostic: message => this.docs.notify('snap', message),
            snapTarget: target=>{if(this.snapTarget!==target){this.snapTarget=target;this.changed.next();}},
            select: (viewId,targets,position)=>this.selectPicked(viewId,targets,position),
            click: (viewId, point, shift) => this.click(viewId, point, shift),
            move: (viewId, point, shift) => this.move(viewId, point, shift),
            down: (viewId, point, shift, handle) => this.down(viewId, point, shift, handle),
            up: (viewId, point) => this.up(viewId, point),
            cancel: () => this.cancelGesture(),
            leave: viewId => { if (viewId === this.viewId) this.move(viewId, undefined); }
        };
        this.subscriptions.add(viewState.viewIdsState.subscribe(ids => {
            if (this.viewId && !ids.includes(this.viewId)) { this.finish(); this.docs.notify('view', 'The drawing view closed. Rebind the tray to a compatible view to continue.'); }
            const previewView = this.viewId;
            if (this.previewId && ids.includes(previewView) && sources.sources.has(this.previewId))
                this.restrictView(this.previewId, this.active || this.editGesture ? previewView : '');
        }));
        this.subscriptions.add(sources.recovered.subscribe(id => {
            if (id === this.previewId) this.restrictView(id, this.active || this.editGesture ? this.viewId : '');
            if (id === this.editing?.mapId) { this.cancelGesture(); this.editing = undefined; this.handles = []; this.docs.notify('drag', 'Drawing recovered. Select the object again before dragging.'); }
        }));
        this.subscriptions.add(views.viewStateChanged.subscribe(reason => {
            if (reason !== ViewRecalculationReason.Viewport) return;
            if ((this.active || this.editGesture) && !this.compatibleView) {
                this.cancelGesture(); this.docs.notify('view', 'Drawing paused: its authoring space differs from this view. Switch back to resume.');
            }
            else if(this.compatibleView)this.docs.notify('view','');
            if (this.cursor || this.editGesture) this.publishPreview();
            this.changed.next();
        }));
        this.subscriptions.add(docs.changed.subscribe(() => {
            if (this.editing && (!docs.documents.has(this.editing.mapId) || docs.activeId !== this.editing.mapId || docs.selectedObjectId !== this.editing.object.id)) { this.cancelGesture(); this.editing = undefined; this.handles = []; }
            if (this.editing && !this.editGesture && this.sources.sources.get(this.editing.mapId)?.summary.revision !== this.editing.object.revision) void this.refreshEditing();
            if (!docs.trayVisible) this.highlight('');
        }));
        this.subscriptions.add(state.unit.subscribe(() => {
            if (this.points.length) { this.publishCommitted(); this.publishPreview(); }
            this.changed.next();
        }));
    }

    /** Select local geometry from the map through the same workspace target as the tray. */
    private async selectPicked(viewId:string, targets:{mapTileKey:string;featureId:string}[], position?:DrawingPosition):Promise<boolean>{
        const edit = this.active && this.visible && this.compatibleView && this.mode === 'select' && viewId === this.viewId;
        if ((this.active && !edit) || this.docs.workspaceBusy) return false;
        for(const target of targets){
            if (!target.featureId.startsWith('DrawingFeature.') || !this.sources.ownsKey(target.mapTileKey)) continue;
            const mapId=coreLib.parseMapPartitionKey(target.mapTileKey)[0];
            if(!this.docs.documents.has(mapId))continue;
            const id=target.featureId.slice('DrawingFeature.'.length).split(':')[0];
            try{
                if (!edit) {
                    // Inspection may reveal another document while a placement tool
                    // is paused. Drain it without discarding its resumable controls.
                    const paused = this.pause(), epoch = this.inputEpoch;
                    await paused;
                    if (epoch !== this.inputEpoch || this.destroyed) return false;
                    if (this.editing && (this.editing.mapId !== mapId || this.editing.object.id !== id)) this.doneEditing();
                    const selectionEpoch = this.inputEpoch;
                    await this.docs.selectObject(mapId, id, '', true);
                    if (selectionEpoch !== this.inputEpoch || this.destroyed) return false;
                    this.revealInTray(mapId, id);
                    return false; // Ordinary inspection keeps its click and keyboard ownership.
                }
                await this.editTarget(mapId,id);
                const author=this.editing?.object.feature['erdblick:drawing'];
                if(this.active&&this.editing?.mapId===mapId&&this.editing?.object.id===id&&position&&author?.kind==='polyline'){
                    const segment=JSON.parse(coreLib.drawingEvaluate(JSON.stringify({action:'segment',authoring:author,position})));
                    await this.docs.selectObject(mapId,id,'/erdblick:drawing/points/'+segment.index);
                }
            }catch(error){this.docs.notify('edit',String(error));}
            return edit;
        }
        return false;
    }
    /** Reveal the selected row using the existing tray layout, without entering an edit tool. */
    private revealInTray(mapId: string, id: string): void {
        this.visible = true;
        this.state.trayCollapsed.next(false);
        this.docs.revealInTray(mapId, id);
        this.changed.next();
    }
    /** Refuse oversized handle transfers; Quick stays available for the complete paged geometry. */
    async editTarget(mapId:string,id:string):Promise<void>{
        const epoch = ++this.inputEpoch;
        const branch=await this.sources.branch(mapId,{id,count:1});
        if (epoch !== this.inputEpoch || this.destroyed) return;
        if(branch.row?.space==='3d'&&branch.row.heightState!=='present'){await this.docs.selectObject(mapId,id);await this.docs.open(mapId);this.docs.notify('height','Assign missing ellipsoidal heights in Quick before editing in 3D.');return;}
        if((branch.controlCount||branch.row?.vertexCount||0)>10000){this.docs.notify('handles','This object has more than 10,000 handles. Select a coordinate in the paged Quick editor.');this.docs.open(mapId);return;}
        const object = (await this.sources.branch(mapId,{id,revision:branch.revision,editing:true,count:1})).object!;
        if (epoch === this.inputEpoch && !this.destroyed) await this.editObject(mapId,object);
    }
    /** Bind a bounded object's control handles to its captured compatible view. */
    async editObject(mapId: string, object: DrawingObject): Promise<void> {
        this.focusedHandlePath='';
        const author = recognizedDrawingAuthoring(object.feature['erdblick:drawing']);
        if (!author) { this.docs.open(mapId); this.docs.notify('edit', 'Choose 2D or 3D in Quick before editing imported geometry in the map.'); return; }
        if ((object.feature.geometry as {type?: string})?.type === 'GeometryCollection' && !author.points) this.docs.notify('handles','Choose a part in Quick when handles overlap.');
        const paused = this.pause(), epoch = this.inputEpoch;
        await paused;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        // Selecting another document is intentional here. Retire the previous
        // resume target before its document-change observer can cancel this handoff.
        this.editing = undefined; this.handles = []; this.focusedHandlePath = '';
        await this.docs.selectObject(mapId,object.id,'',true);
        if (epoch !== this.inputEpoch || this.destroyed) return;
        this.mode = 'select';
        this.editing = {mapId, object}; this.visible = true; this.docs.trayVisible = true;
        const doc = this.docs.documents.get(mapId);
        if(doc)doc.stopInput=()=>this.pause();
        this.viewId = doc?.viewId || this.viewState.viewIdAt(this.viewState.focusedView);
        this.space = author.space;
        this.active = this.compatibleView;
        const color=object.feature.properties?.['color'];if(typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color))this.color=color;
        this.plane = this.space === '3d' ? author?.plane : undefined;
        this.restoreHandles();
        this.revealInTray(mapId, object.id);
        this.docs.notify('view',this.compatibleView?'':'Switch to a matching 2D/3D view to edit this object.');
    }
    /** Refresh handles after Quick/MCP/history edits; deleted objects cannot retain drag targets. */
    private refreshEditing(): Promise<void> {
        if (this.editingRefresh) return this.editingRefresh;
        const editing = this.editing;
        if (!editing) return Promise.resolve();
        return this.editingRefresh = (async () => {
            try {
                const object = (await this.sources.branch(editing.mapId, {id:editing.object.id,editing:true,count:1})).object!;
                if (this.editing !== editing || this.editGesture) return;
                this.editing = {...editing, object}; this.restoreHandles();
            } catch {
                if (this.editing === editing) { this.editing = undefined; this.handles = []; this.highlight(''); }
            } finally { this.editingRefresh = undefined; this.changed.next(); }
        })();
    }
    private restoreHandles(): void {
        this.handles = [];
        const feature = this.editing?.object.feature, author = recognizedDrawingAuthoring(feature?.['erdblick:drawing']);
        if (!this.editing) { this.placementHandles(); return; }
        let limited = false;
        const collect = (value: unknown, path: string) => {
            if (this.handles.length >= 10000) { limited = true; return; }
            if (Array.isArray(value)) {
                if (value.length >= 2 && value.every(item => typeof item === 'number')) {
                    this.handles.push({path, position: value as DrawingPosition}); return;
                }
                const closed = value.length >= 4 && JSON.stringify(value[0]) === JSON.stringify(value.at(-1));
                value.forEach((child, index) => { if (!closed || index !== value.length - 1) collect(child, path + '/' + index); });
            } else if (value && typeof value === 'object') {
                for (const [key, child] of Object.entries(value)) if (key === 'coordinates' || key === 'geometries') collect(child, path + '/' + key);
            }
        };
        if (author?.points) {
            collect(author.points, '/erdblick:drawing/points');
            for (const [segment, controls] of Object.entries(author.curves ?? {})) collect(controls, '/erdblick:drawing/curves/' + segment);
        } else collect(feature?.geometry, '/geometry');
        if (author?.kind === 'polyline') this.handles.push(...this.segmentHandles(author));
        this.docs.notify('handles', limited ? 'Only the first 10,000 edit handles are shown. All coordinates remain editable in Quick or Advanced.' : '');
        this.changed.next();
    }
    cancelGesture(): void {
        if (this.definingPlane) { this.definingPlane=false; this.planePoints=[]; this.restoreHandles(); this.finish(); return; }
        if (this.annotationPrompt) { this.annotationPrompt=false;this.changed.next();void this.clear().catch(error=>this.fail(error));return; }
        this.editGesture = undefined;if(this.editing)this.restoreHandles();this.finish();
        if(this.editing&&this.sources.sources.get(this.editing.mapId)?.summary.revision!==this.editing.object.revision)void this.refreshEditing();
    }
    /** Escape leaves vertex editing, rolling back any uncommitted drag. */
    escape(): void {
        if (this.editing) this.doneEditing();
        else this.cancelGesture();
    }
    /** End the edit session without discarding accepted edits or the selected tray row. */
    doneEditing(): void {
        this.finish();
        this.continuation = undefined;
        this.editing = undefined; this.handles = []; this.focusedHandlePath = '';
        this.highlight(''); this.changed.next();
        void this.flushColor().catch(error => this.fail(error));
    }
    get viewBounds(): DOMRect | undefined { return this.views.drawingViewBounds.get(this.viewId)?.(); }
    get annotationPosition(): [number,number] | undefined { return this.points[0] && this.views.drawingViewGeometry?.get(this.viewId)?.project(this.points[0]); }
    /** Return keyboard ownership to the same canvas after an anchored form closes. */
    focusView(): void { this.views.drawingViewGeometry?.get(this.viewId)?.focus(); }
    get controlsOnLeft():boolean{return this.viewState.viewIds.length>1&&this.viewState.viewIds[0]===this.viewId;}

    private hoverTarget?: {mapTileKey: string; featureId: string};
    highlight(mapId: string, id?: string): void {
        const current = this.inspection?.hoverIdsTopic?.getValue();
        if (!id) {
            if (this.hoverTarget && current?.length === 1 && current[0].mapTileKey === this.hoverTarget.mapTileKey && current[0].featureId === this.hoverTarget.featureId) this.inspection?.setHoveredFeatures([]);
            this.hoverTarget = undefined; return;
        }
        this.hoverTarget = {mapTileKey:coreLib.createMapTileKey('Features',mapId,'Drawing','object/0'),featureId:'DrawingFeature.'+id};
        this.inspection?.setHoveredFeatures([this.hoverTarget]);
    }
    async fitObject(mapId: string, id: string, viewId: string): Promise<void> {
        const targetView=this.viewState.viewIds.indexOf(viewId); if(targetView<0)throw new Error('Drawing view no longer exists.');
        const object=(await this.sources.branch(mapId,{id,count:1})).object!, presentation=object.presentation;
        if (presentation?.projectionLimited) this.docs.notify('projection','Polar coordinates are preserved. Fit shows the part within the Web Mercator latitude limit.');
        if (!presentation?.bounds) throw new Error('This object has no geographic extent.');
        const [west,rawSouth,east,rawNorth]=presentation.bounds;
        const south=Math.max(-85.0511287798066,rawSouth), north=Math.min(85.0511287798066,rawNorth);
        if (south>north) throw new Error('The complete object lies beyond the Web Mercator viewing limit. Its source coordinates remain available in Quick.');
        this.views.moveToRectangleTopic.next({targetView,rectangle:{west,south,east,north}});
    }
    registerActions(actions: AppActionRegistration): void {
        actions = drawingActions(actions);
        actions.registerAction({name:'viewer_drawing_presentation',description:'Select handles, highlight or fit an object in an explicit view; show or collapse the Objects tray.',mutation:true,
            inputSchema:z.strictObject({action:z.enum(['select','highlight','fit','show','collapse']),viewId:z.string(),mapId:z.string().optional(),objectId:z.string().optional()}),outputSchema:z.object({viewId:z.string(),activeId:z.string()})},async input=>{
                if(!this.viewState.viewIds.includes(input.viewId))throw new Error('Drawing view no longer exists.');
                if(['select','highlight','fit'].includes(input.action)) {
                    if(!input.mapId||!input.objectId)throw new Error('Document and object identity are required.');
                    const object=(await this.sources.branch(input.mapId,{id:input.objectId,count:1})).object!;
                    if(input.action==='select'){this.docs.openTray([input.mapId]); const doc=this.docs.documents.get(input.mapId)!; doc.viewId=input.viewId;await this.editTarget(input.mapId,object.id);}
                    if(input.action==='highlight')this.highlight(input.mapId,input.objectId);
                    if(input.action==='fit')await this.fitObject(input.mapId,input.objectId,input.viewId);
                } else {this.docs.trayVisible=input.action==='show';this.visible=true;this.state.trayCollapsed.next(input.action==='collapse');if(input.action==='collapse')this.highlight('');}
                this.changed.next(); return {viewId:input.viewId,activeId:this.docs.activeId};
            });
        actions.registerAction({name: 'viewer_drawing_tool', description: 'Configure/start the view-bound drawing tool, snapping and elevation. Finish pauses; done ends editing; continue resumes line placement after midpoint curve editing. Shift remains angle snapping. Use viewer_drawing_edit for programmatic geometry.', mutation: true,
            inputSchema: z.strictObject({action: z.enum(['start', 'finish', 'done', 'continue', 'configure', 'rebind']), mode: z.enum(['select','polyline','distance','area','angle','pen','point','polygon','ellipse','annotation']).optional(),
                viewId:z.string().optional(), unit:z.enum(['meters','miles']).optional(), snapPoints:z.boolean().optional(), snapSegments:z.boolean().optional(), tolerance:z.number().min(2).max(30).optional(),
                plane:z.discriminatedUnion('method',[z.object({method:z.literal('horizontal'),origin:drawingPositionSchema}),z.object({method:z.literal('through'),positions:z.array(drawingPositionSchema).length(3)})]).optional(),
                snap: z.boolean().optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), elevation: z.number().finite().optional(), annotation: z.string().max(4096).optional()}),
            outputSchema: z.object({viewId: z.string(), space: z.enum(['2d','3d']), active: z.boolean(), snap: z.boolean()})}, async input => {
                const target=input.viewId??this.viewId;
                if((input.action==='start'||input.action==='rebind')&&!this.viewState.viewIds.includes(target))throw new Error('Specify an existing viewId.');
                if(input.viewId&&this.viewId&&input.viewId!==this.viewId&&input.action!=='rebind')throw new Error('The drawing belongs to a different view. Rebind explicitly.');
                const space=this.viewId?this.space:this.viewState.mode2dState.getValue(target)?'2d':'3d';
                if(input.action==='rebind'&&(this.viewState.mode2dState.getValue(target)?'2d':'3d')!==space)throw new Error('Incompatible authoring space.');
                if(input.mode&&input.mode!==this.mode&&this.points.length&&!this.completeShape)throw new Error('Finish or clear the incomplete object before switching tools.');
                // Validate every fallible composite field before changing configuration or starting input.
                let plane:DrawingPlane|undefined;
                if(input.plane){
                    if(space!=='3d')throw new Error('A physical plane requires 3D authoring space.');
                    plane=JSON.parse(coreLib.drawingPlane(JSON.stringify(input.plane.method==='through'?{action:'through',points:input.plane.positions}:{action:'horizontal',origin:input.plane.origin})));
                }
                if(input.viewId){this.viewId=target;this.space=space;}
                if(input.mode)await this.select(input.mode);
                if(plane)this.plane=plane;
                if(input.unit)this.state.unit.next(input.unit);
                if(input.snapPoints!==undefined)this.snapPoints=input.snapPoints;
                if(input.snapSegments!==undefined)this.snapSegments=input.snapSegments;
                if(input.tolerance!==undefined)this.snapTolerance=input.tolerance;
                if (input.snap !== undefined) this.snapGeometry = input.snap;
                if (input.color) this.setColor(input.color);
                if (input.elevation !== undefined) this.elevation = input.elevation;
                if (input.annotation !== undefined) this.annotation = input.annotation;
                if (input.action === 'start') this.start();
                if (input.action === 'finish') await this.pause();
                if (input.action === 'done') { this.doneEditing(); await this.pause(); }
                if (input.action === 'continue') await this.continueLine();
                if (input.action === 'rebind') this.start();
                this.changed.next(); return {viewId: this.viewId, space: this.space, active: this.active, snap: this.snapGeometry};
            });
    }

    /** Fixed-point tools must be undone or restarted before accepting another position. */
    get canResume(): boolean {
        if (this.mode === 'select' && !this.editing) return false;
        return this.compatibleView && (!(this.mode === 'point' || this.mode === 'annotation') || this.points.length < 1) && (this.mode !== 'angle' || this.points.length < 3) && (this.mode !== 'ellipse' || this.points.length < 2);
    }

    /** Open the palette and resume incomplete input in its captured view. */
    start(): void {
        if (this.clearing || this.destroyed) return;
        const epoch = ++this.inputEpoch;
        this.visible = true; this.docs.trayVisible = true;
        if (!this.viewId) { this.viewId = this.viewState.viewIdAt(this.viewState.focusedView); this.space = this.viewState.mode2dState.getValue(this.viewId) ? '2d' : '3d'; }
        this.active = this.mode === 'select' ? this.compatibleView : this.canResume;
        if(this.compatibleView)this.docs.notify('view','');
        this.errors.input = '';
        if (this.mode !== 'select') void this.ensureDocument().then(() => {
            if (epoch === this.inputEpoch && this.active && !this.destroyed) this.recoverPending();
        }).catch(error => { if (epoch === this.inputEpoch && !this.destroyed) this.fail(error); });
        this.changed.next();
    }
    private ensureDocument(): Promise<void> {
        if (this.committedId && this.docs.documents.has(this.committedId)) return Promise.resolve();
        return this.starting ??= (async () => {
            let doc = this.docs.documents.get(this.docs.activeId);
            if (!doc || !this.docs.workingIds.includes(doc.mapId)) {
                doc = await this.docs.create('geojson', 'Untitled drawing', EMPTY_DRAWING, false, {openEditor: false, implicit: true});
                this.docs.openTray([doc.mapId]);
            }
            this.committedId = doc.mapId; doc.viewId = this.viewId; doc.stopInput = () => this.releaseDocumentInput(); this.restrictView(doc.mapId);
        })().finally(() => { this.starting = undefined; this.changed.next(); });
    }
    private recoverPending(): void {
        const pending = this.docs.documents.get(this.committedId ?? '')?.pendingObject;
        if (!pending || this.points.length) return;
        this.mode = pending.mode; this.color = pending.color; this.objectIdentity = pending.identity;
        const author = pending.authoring as unknown as DrawingAuthoring;
        this.points = (author.points ?? []).map(point => [...point]); this.space = author.space;
        this.plane = author.plane; this.annotation = author.text ?? '';
        this.curves = author.curves ?? {};
        this.annotationPrompt=this.mode==='annotation';
        this.active = this.compatibleView && !this.annotationPrompt; this.publishPreview(); this.changed.next();
    }
    private async persistPending(): Promise<void> {
        await this.ensureDocument(); const doc = this.docs.documents.get(this.committedId ?? '');
        if (!doc) return;
        doc.pendingObject = this.mode !== 'select' && this.points.length && !this.completeShape ? {mode: this.mode, color: this.color, identity: this.objectIdentity, authoring: this.authoring() as unknown as NonNullable<typeof doc.pendingObject>['authoring']} : undefined;
        this.docs.persist(doc);
    }

    /** A tool switch retains finished objects in the same working document. */
    select(mode: DrawingTool): Promise<void> {
        return this.transition ??= this.selectMode(mode).finally(()=>{this.transition=undefined;this.changed.next();});
    }
    /** Serialize asynchronous tool changes so pending source creation cannot swallow the next gesture. */
    private async selectMode(mode: DrawingTool): Promise<void> {
        if (this.clearing) return;
        if (mode === this.mode && (this.active || this.canResume)) { if (!this.active) this.start(); return; }
        if (this.points.length && !this.completeShape) { this.docs.notify('incomplete', 'Finish or clear the incomplete object before switching tools.'); return; }
        const paused = this.pause(), epoch = this.inputEpoch;
        await paused;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        if (mode === 'select') {
            this.mode=mode; this.visible=true; this.docs.trayVisible=true;
            if(!this.viewId){this.viewId=this.viewState.viewIdAt(this.viewState.focusedView);this.space=this.viewState.mode2dState.getValue(this.viewId)?'2d':'3d';}
            if (this.docs.selectedObjectId) await this.editTarget(this.docs.activeId,this.docs.selectedObjectId);
            else this.active=this.compatibleView;
            this.changed.next(); return;
        }
        await this.newDrawing(mode);
    }
    /** Start another result of the selected kind without removing the previous source. */
    async newDrawing(mode = this.mode): Promise<void> {
        this.finish(); const epoch = this.inputEpoch;
        await this.starting; await this.queue;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        const old = this.docs.documents.get(this.committedId ?? '');
        if (old?.pendingObject) { this.docs.notify('incomplete', 'Finish or clear the incomplete object before starting another.'); return; }
        this.invalidatePreview();
        this.mode = mode === 'select' ? 'polyline' : mode;
        this.annotation=''; this.annotationPrompt=false;
        this.continuation=undefined;this.continuedAuthor=undefined;this.curves={};this.strokeTolerance=undefined;
        // Re-enter document binding so only the active working set is reused and
        // its pause/save callback is restored after a previous Save or editor visit.
        this.editing = undefined; this.handles = []; this.committedId = undefined;
        this.objectId = undefined; this.objectIdentity = crypto.randomUUID(); this.committedText = '';
        this.points = []; this.cursor = undefined; this.rawCursor = undefined; this.plane = undefined;
        if(this.viewState.viewIds.includes(this.viewId))this.space=this.viewState.mode2dState.getValue(this.viewId)?'2d':'3d';
        this.totalMeters = 0; this.tailMeters = 0; this.areaSquareMeters = 0; this.perimeterMeters = 0; this.angleDegrees = 0;
        this.start();
    }
    get compatibleView(): boolean { return !this.viewId || this.viewState.viewIds.includes(this.viewId) && !this.views.renderViewFor?.(this.viewId)?.isFirstPersonViewActive() && (this.viewState.mode2dState.getValue(this.viewId) ? '2d' : '3d') === this.space; }
    rebind(): void {
        const target = this.viewState.viewIdAt(this.viewState.focusedView);
        if ((this.viewState.mode2dState.getValue(target) ? '2d' : '3d') !== this.space) { this.docs.notify('view', 'Choose a view matching the object’s authoring space.'); return; }
        this.invalidatePreview(); this.viewId = target; this.docs.notify('view', ''); this.start(); this.publishPreview();
    }
    async pause(): Promise<void> { this.finish(); await this.flushColor(); await this.starting; await this.clearingTask; await this.queue; await this.previewQueue; }
    private async releaseDocumentInput(): Promise<void> {
        const paused = this.pause(), epoch = this.inputEpoch;
        await paused;
        if (epoch !== this.inputEpoch || this.destroyed) return;
        const doc = this.docs.documents.get(this.committedId ?? ''); if (doc) doc.stopInput = undefined;
        this.committedId = undefined; this.objectId = undefined; this.points = []; this.cursor = undefined;
        this.curves={};this.continuedAuthor=undefined;this.continuation=undefined;this.strokeTolerance=undefined;this.handles=[];
        this.committedText = ''; this.totalMeters = 0; this.changed.next();
    }
    beginPlane(method: 'horizontal' | 'through' = 'through'): void {
        if (this.space !== '3d') return;
        this.finish(); this.planeMethod=method; this.definingPlane = true; this.planePoints = []; this.active = true; this.changed.next();
    }
    get selectedHandle(){return this.editing&&this.handles.find(handle=>handle.path===this.docs.selectedPath);}
    get canDeleteFocusedVertex():boolean{return this.active&&!!this.selectedHandle&&this.focusedHandlePath===this.docs.selectedPath;}
    get placingVertex():boolean{return !!this.editGesture?.placement;}
    get selectedSegment(): number | undefined {
        const author = this.editing?.object.feature['erdblick:drawing'];
        if (author?.kind !== 'polyline') return undefined;
        const match = this.docs.selectedPath.match(/^\/erdblick:drawing\/(?:points|curves)\/(\d+)(?:\/\d+)?$/);
        const index = match ? +match[1] : undefined;
        return index !== undefined && index < (author.points?.length ?? 0) - 1 ? index : undefined;
    }
    get selectedSegmentCurved(): boolean {
        return this.selectedSegment !== undefined && !!this.editing?.object.feature['erdblick:drawing']?.curves?.[this.selectedSegment];
    }
    /** Curve controls use the same native, revision-checked operation as Quick and MCP. */
    async curveSegment(enabled: boolean): Promise<void> {
        const editing = this.editing, index = this.selectedSegment, epoch = this.inputEpoch;
        if (!editing || index === undefined) return;
        const doc = this.docs.documents.get(editing.mapId);
        if (!doc) return;
        try {
            await this.docs.objectEdit(doc, [{type:'curve', id:editing.object.id, index, enabled}], editing.object.revision, true);
            this.docs.notify('curve', '');
            if (this.inputEpoch === epoch && this.editing?.object.id === editing.object.id) await this.refreshEditing();
        } catch (error) { this.docs.notify('curve', String(error)); }
    }
    /** Midpoint actions share native geographic/planar interpolation with the curve evaluator. */
    private segmentHandles(author: DrawingAuthoring): DrawingHandle[] {
        const positions: DrawingPosition[] = JSON.parse(coreLib.drawingEvaluate(JSON.stringify({action:'segment-handles',authoring:author})));
        return positions.map((position,index)=>({path:'segment/'+index,position,kind:'segment'}));
    }
    /** Only clicked line tools expose curve actions during placement; pen strokes keep pointer capture. */
    private placementHandles(): void {
        this.handles = ['polyline','distance','angle'].includes(this.mode) && this.points.length>1 ? this.segmentHandles(this.authoring()) : [];
    }
    /** Consume a segment action before placement, then edit the existing object's controls. */
    private beginCurve(index: number): void {
        if (this.curveTransition) return;
        this.curveTransition = (async()=>{
            const placing = this.mode !== 'select', mode = this.mode;
            const paused=this.pause(),epoch=this.inputEpoch;
            await paused;
            if(epoch!==this.inputEpoch||this.destroyed)return;
            const mapId=this.editing?.mapId??this.committedId,id=this.editing?.object.id??this.objectId;
            if(!mapId||!id)return;
            await this.docs.documents.get(mapId)?.mutation;
            if(epoch!==this.inputEpoch||this.destroyed)return;
            await this.editTarget(mapId,id);
            if(!this.active||this.editing?.mapId!==mapId||this.editing.object.id!==id)return;
            if(placing)this.continuation={mode,mapId,id};
            await this.docs.selectObject(mapId,id,'/erdblick:drawing/points/'+index,true);
            if(!this.selectedSegmentCurved)await this.curveSegment(true);
        })().catch(error=>this.docs.notify('curve',String(error))).finally(()=>{this.curveTransition=undefined;this.changed.next();});
    }
    get canContinueLine(): boolean { return !!this.continuation && this.editing?.mapId===this.continuation.mapId && this.editing?.object.id===this.continuation.id; }
    /** Continue the same line and identity, retaining accepted curve edits and measurement settings. */
    async continueLine(): Promise<void> {
        if(this.curveTransition||!this.canContinueLine)return;
        const continuation=this.continuation!,paused=this.pause(),epoch=this.inputEpoch;
        await paused;await this.docs.documents.get(continuation.mapId)?.mutation;await this.refreshEditing();
        if(epoch!==this.inputEpoch||!this.canContinueLine)return;
        const author=recognizedDrawingAuthoring(this.editing?.object.feature['erdblick:drawing']);
        if(!author?.points)return;
        this.continuedAuthor=structuredClone(author);this.points=structuredClone(author.points);this.curves=structuredClone(author.curves??{});
        this.mode=continuation.mode;this.committedId=continuation.mapId;this.objectId=continuation.id;
        this.editing=undefined;this.focusedHandlePath='';this.continuation=undefined;
        this.committedText=JSON.stringify(this.authoring());
        this.docs.documents.get(continuation.mapId)!.stopInput=()=>this.releaseDocumentInput();
        this.placementHandles();this.start();this.focusView();
    }
    /** Select then click a destination offers the same validated edit without dragging. */
    placeSelectedVertex():void{
        const handle=this.selectedHandle;
        if(!handle||!this.editing||!this.compatibleView)return;
        ++this.inputEpoch; this.active=true;
        this.editGesture={path:handle.path,start:handle.position,position:handle.position,revision:this.editing.object.revision,placement:true};
        this.changed.next();
    }
    /** Delete only the selected coordinate; native validation preserves minimum sizes and closure. */
    async deleteSelectedVertex():Promise<void>{
        const handle=this.selectedHandle,editing=this.editing;if(!handle||!editing)return;
        const doc=this.docs.documents.get(editing.mapId);if(!doc)return;
        const match=handle.path.match(/^(.*)\/(\d+)$/),curve=handle.path.match(/^\/erdblick:drawing\/curves\/(\d+)\//);
        const operation:DrawingObjectEdit=curve?{type:'curve',id:editing.object.id,index:+curve[1],enabled:false}:match?{type:'deleteVertex',id:editing.object.id,path:match[1],index:+match[2]}:{type:'delete',id:editing.object.id};
        try{await this.docs.objectEdit(doc,[operation],editing.object.revision,true);}
        catch(error){this.docs.notify('edit',String(error));}
    }
    /** Store an explicitly selected plane on an existing object; validation never moves its vertices. */
    private async applyEditingPlane(plane:DrawingPlane):Promise<void>{
        const editing=this.editing,doc=editing&&this.docs.documents.get(editing.mapId);if(!editing||!doc)return;
        this.active=false; const epoch=this.inputEpoch;
        try{await this.docs.objectEdit(doc,[{type:'author',id:editing.object.id,value:{plane}}],editing.object.revision,true);if(epoch===this.inputEpoch)await this.editTarget(editing.mapId,editing.object.id);}
        catch(error){this.plane=recognizedDrawingAuthoring(editing.object.feature['erdblick:drawing'])?.plane;this.restoreHandles();this.docs.notify('plane',String(error));}
    }
    get planePrompt(): string { return ['Choose plane origin', 'Choose second plane anchor', 'Choose third plane anchor'][this.planePoints.length] ?? 'Choose plane origin'; }
    get planeAnchorCount(): number { return this.planePoints.length; }
    /** Remove only the last setup anchor, leaving the previous working plane intact. */
    undoPlaneAnchor(): void { this.planePoints.pop(); this.showPlaneAnchors(); }
    /** Temporary anchor handles explain setup without adding document objects. */
    private showPlaneAnchors(): void {
        this.handles=this.planePoints.map((position,index)=>({path:'plane-anchor/'+index,position}));
        this.changed.next();
    }
    get measurements() { return this.editing?.object.feature['erdblick:drawing']?.measurements ?? this.authoring().measurements ?? {}; }
    private authoring(points = this.points): DrawingAuthoring {
        const kind = this.mode === 'distance' || this.mode === 'angle' || this.mode === 'pen' || this.mode === 'select' ? 'polyline' : this.mode === 'area' ? 'polygon' : this.mode;
        return {version: 1, kind, space: this.space, plane: this.plane, unit: this.state.unit.value,
            ...(kind === 'annotation' ? {text: this.annotation} : {}),
            measurements: {distances: this.mode === 'distance', angles: this.mode === 'angle', area: this.mode === 'area', perimeter: this.mode === 'area'},
            ...this.continuedAuthor, points, ...(kind==='polyline'?{curves:this.curves}:{})};
    }
    private get completeShape(): boolean { return (this.mode !== 'annotation' || (!this.annotationPrompt && !!this.annotation.trim())) && this.points.length >= (this.mode === 'point' || this.mode === 'annotation' ? 1 : this.mode === 'area' || this.mode === 'polygon' ? 3 : 2); }
    /** Style is stored with generated GeoJSON so exported drawings retain the chosen color. */
    setColor(color: string): void {
        if (!/^#[0-9a-f]{6}$/i.test(color)) return;
        this.color = color;
        if (this.mode === 'select' && this.docs.selectedObjectId) {
            const mapId=this.docs.activeId,id=this.docs.selectedObjectId,revision=this.sources.sources.get(mapId)?.summary.revision;
            clearTimeout(this.colorTimer);
            if(revision!==undefined)this.colorPending={mapId,id,color,revision};
            this.colorTimer=setTimeout(()=>void this.flushColor(),180);
        } else this.publishCommitted();
        this.publishPreview(); this.changed.next();
    }
    /** Flush a picker gesture as one history edit before Save, Close or target changes. */
    private async flushColor():Promise<void>{
        clearTimeout(this.colorTimer);
        const pending=this.colorPending;this.colorPending=undefined;
        await this.colorWork;
        if(!pending)return;
        const doc=this.docs.documents.get(pending.mapId);if(!doc)return;
        this.colorWork=this.docs.objectEdit(doc,[{type:'set',id:pending.id,path:'/properties/color',value:pending.color}],pending.revision,true).catch(error=>this.docs.notify('color',String(error)));
        await this.colorWork;this.colorWork=undefined;
    }
    /** Reproject a stationary cursor immediately when the Shift key changes. */
    setShift(shift: boolean): void { this.shift = shift; this.move(this.viewId, this.rawCursor, shift); this.changed.next(); }
    /** Losing window focus clears snapping and finishes only an in-flight pen stroke. */
    blur(): void { this.setShift(false); if (this.dragging) this.finish(); }
    private snapped(point: DrawingPosition): DrawingPosition {
        const origin = this.editGesture?.start ?? this.points.at(-1);
        if (this.shift && origin && this.plane) {
            return JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'snap',plane:this.plane,origin,position:point})));
        }
        return this.shift && origin ? ([...JSON.parse(coreLib.drawingSnap(origin[0], origin[1], point[0], point[1])), ...(this.space === '3d' ? [point[2] ?? this.elevation] : [])] as DrawingPosition) : point;
    }
    /** A 2D drag changes horizontal coordinates without discarding imported altitude. */
    private dragPosition(point: DrawingPosition, start: DrawingPosition): DrawingPosition {
        return this.space === '2d' ? (start[2] !== undefined ? [point[0], point[1], start[2]] : [point[0], point[1]]) : point;
    }
    /** Freehand strokes capture the pointer while ordinary tools leave map navigation available. */
    private down(viewId: string, point: DrawingPosition, shift = false, handle?: string): boolean {
        if (!this.active || !this.compatibleView || this.clearing || viewId !== this.viewId) return false;
        if(this.editGesture?.placement&&viewId===this.viewId&&this.compatibleView){this.move(viewId,point,shift);return true;}
        if (handle?.startsWith('segment/')) { this.beginCurve(+handle.slice(8)); return true; }
        if (this.editing && handle && viewId === this.viewId && this.compatibleView) {
            const value = this.handles.find(item => item.path === handle);
            if (!value) return false;
            this.editGesture = {path: handle, start: value.position, position: value.position, revision: this.editing.object.revision};
            this.changed.next();
            return true;
        }
        if (!this.active || this.clearing || this.viewId !== viewId || this.mode !== 'pen') return false;
        const scale=this.views.drawingViewGeometry?.get(viewId)?.metersPerPixel(point);
        this.strokeTolerance=Math.max(.001,Math.min(50000,(scale??1)*1.5));
        this.shift = shift; this.dragging = true; this.appendPoint(this.snapped(point)); return true;
    }
    private up(viewId: string, point?: DrawingPosition): void {
        if (viewId === this.viewId && this.editGesture && this.editing) {
            const gesture = this.editGesture, editing = this.editing, epoch = this.inputEpoch;
            this.invalidatePreview(); this.editGesture = undefined; this.publishPreview(); this.changed.next();
            const doc = this.docs.documents.get(editing.mapId);
            if (gesture.position.every((value,index)=>value===gesture.start[index])) {
                void this.docs.selectObject(editing.mapId,editing.object.id,gesture.path).then(()=>{if(this.editing===editing){this.focusedHandlePath=gesture.path;this.changed.next();}}).catch(error=>this.docs.notify('edit',String(error)));
                this.restoreHandles();return;
            }
            if (doc) void this.docs.objectEdit(doc, [{type: 'set', id: editing.object.id, path: gesture.path, value: gesture.position}], gesture.revision, true)
                .then(async () => {
                    if (epoch !== this.inputEpoch) return;
                    await this.refreshEditing();
                    if (epoch !== this.inputEpoch || this.editing?.mapId !== editing.mapId || this.editing?.object.id !== editing.object.id) return;
                    // Refresh the accepted controls without starting a new edit session:
                    // the dragged handle and its curve segment remain selected.
                    await this.docs.selectObject(editing.mapId, editing.object.id, gesture.path, true);
                    if (epoch === this.inputEpoch) { this.focusedHandlePath = gesture.path; this.changed.next(); }
                })
                .catch(error => { this.docs.notify('drag', String(error)); this.restoreHandles();void this.refreshEditing(); });
            return;
        }
        if (!this.dragging || viewId !== this.viewId) return;
        if (point) this.appendPoint(this.snapped(point));
        this.finish();
    }

    /** Consume tool clicks before feature inspection, while preserving unrelated view input. */
    private click(viewId: string, point: DrawingPosition, shift = false): boolean {
        if (!this.active || !this.compatibleView || this.viewId !== viewId) return false;
        if (this.definingPlane) {
            this.planePoints.push(point);
            if (this.planePoints.length === (this.planeMethod === 'horizontal' ? 1 : 3)) {
                try { this.plane = JSON.parse(coreLib.drawingPlane(JSON.stringify(this.planeMethod === 'horizontal' ? {action:'horizontal',origin:point} : {action: 'through', points: this.planePoints}))); this.definingPlane = false; this.planePoints=[]; this.docs.notify('plane','');if(this.editing)void this.applyEditingPlane(this.plane!); }
                catch (error) { this.docs.notify('plane', String(error)); this.planePoints = []; }
            }
            this.showPlaneAnchors(); return true;
        }
        if (this.mode === 'select') return false;
        if (this.clearing || this.mode === 'pen') return true;
        this.shift = shift;
        if (this.space === '3d' && ['area','polygon','ellipse'].includes(this.mode) && !this.plane) {this.docs.notify('plane','Choose Horizontal plane or Three-anchor plane in Drawing options before placing a 3D shape.');return true;}
        this.appendPoint(this.snapped(point));
        if (this.mode === 'annotation') this.annotationPrompt=true;
        if ((this.mode === 'point' || this.mode === 'annotation') || (this.mode === 'angle' && this.points.length === 3) || (this.mode === 'ellipse' && this.points.length === 2)) this.finish();
        return true;
    }

    private appendPoint(point: DrawingPosition): void {
        if (this.points.length >= 10000) { this.errors.input = 'Drawing is limited to 10,000 positions.'; this.docs.notify('input', this.errors.input); this.changed.next(); return; }
        if (!this.compatibleView) { this.finish(); return; }
        point = this.space === '3d' ? [point[0], point[1], point[2] ?? this.elevation] : [point[0], point[1]];
        if(this.mode==='pen'&&this.strokeTolerance!==undefined){
            const scale=this.views.drawingViewGeometry?.get(this.viewId)?.metersPerPixel(point);
            if(scale!==undefined&&Number.isFinite(scale)&&scale>0)this.strokeTolerance=Math.min(this.strokeTolerance,Math.max(.001,scale*1.5));
        }
        if (this.space === '3d' && ['area', 'polygon', 'ellipse'].includes(this.mode)) {
            if (!this.plane) { this.docs.notify('plane','Choose a working plane before placing a 3D shape.'); return; }
            const local = JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'local',plane:this.plane,position:point})));
            if (Math.abs(local[2]) > .01) { this.docs.notify('plane','The snapped target is outside the working plane. Enable explicit projection or choose another target.'); return; }
        }
        const previous = this.points.at(-1);
        if (previous && this.distance(previous, point) < 0.001) return;
        this.invalidatePreview(false);
        this.points.push(point); this.cursor = point; void this.persistPending().catch(error => this.fail(error));
        this.placementHandles();this.publishCommitted(); this.publishPreview(); this.changed.next();
    }

    /** Place the text only after the user supplies its label; cancelling leaves no placeholder feature. */
    completeAnnotation(text: string): void {
        if (!text.trim()) return;
        this.annotation=text; this.annotationPrompt=false; this.publishCommitted(); void this.persistPending().catch(error=>this.fail(error)); this.finish();
    }
    /** Coalesce pointer work and keep the preview independent of the document worker. */
    private move(viewId: string, point?: DrawingPosition, shift = this.shift): void {
        if (!this.active || !this.compatibleView || viewId !== this.viewId) return;
        if (viewId === this.viewId && this.editGesture && point) {
            this.shift = shift;
            point = this.dragPosition(this.snapped(point), this.editGesture.start);
            this.editGesture.position = point;
            const handle = this.handles.find(item => item.path === this.editGesture!.path);
            if (handle) handle.position = point;
        } else {
            if (!this.active || this.viewId !== viewId) return;
            this.shift = shift; this.rawCursor = point;
            this.cursor = point ? this.snapped(point) : undefined;
        }
        if (this.frame === undefined) this.frame = requestAnimationFrame(() => {
            this.frame = undefined;
            if (this.destroyed) return;
            if (this.dragging && this.cursor) {
                const previous = this.points.at(-1);
                const threshold = (this.strokeTolerance??1)*.5;
                if (!previous || this.distance(previous, this.cursor) >= threshold) this.appendPoint(this.cursor);
            }
            this.publishPreview();
            if (this.editGesture) this.changed.next();
        });
    }
    /** Preview pending text through the native label path without inserting a document object. */
    previewAnnotation(text: string): void {
        this.annotation=text; this.publishPreview(); void this.persistPending().catch(error=>this.fail(error));
    }
    /** Scalar readouts have their own notification; cursor results do not rebuild edit handles. */
    private applyMetrics(reply: DrawingReply): void {
        const metrics = reply.metrics;
        if (!metrics) return;
        const next = [metrics.tailMeters, (metrics.lengthMeters ?? 0) - metrics.tailMeters,
            metrics.areaSquareMeters ?? null, metrics.perimeterMeters ?? 0, metrics.anglesDegrees?.at(-1) ?? null];
        const previous = [this.tailMeters, this.totalMeters, this.areaSquareMeters, this.perimeterMeters, this.angleDegrees];
        this.tailMeters = next[0] ?? 0; this.totalMeters = next[1] ?? 0;
        this.areaSquareMeters = next[2]; this.perimeterMeters = next[3] ?? 0; this.angleDegrees = next[4];
        this.docs.notify('metrics', metrics.warning ?? '');
        this.docs.notify('preview-detail', reply.stats?.presentationLimited
            ? 'Preview detail is limited. Saved geometry and measurements retain full precision.' : '');
        if (next.some((value, index) => value !== previous[index])) this.readoutChanged.next();
    }

    /** Fence old worker results before ending input or changing its authoritative controls. */
    private invalidatePreview(hide = true): void {
        ++this.previewEpoch; this.previewText = ''; this.previewPending = undefined;
        if (this.frame !== undefined) { cancelAnimationFrame(this.frame); this.frame = undefined; }
        if (hide && this.previewId) this.restrictView(this.previewId, '');
    }

    /** ESC ends input and removes the cursor tail without committing it. */
    finish(): void {
        const stroke = this.dragging && this.mode==='pen';
        ++this.inputEpoch;
        this.invalidatePreview();
        const restore = !!this.editGesture || this.definingPlane;
        this.editGesture = undefined;
        this.definingPlane = false; this.planePoints = [];
        this.active = false; this.dragging = false; this.cursor = undefined; this.rawCursor = undefined; this.tailMeters = 0;
        if (restore) this.restoreHandles();
        if(stroke){this.committedText='';this.publishCommitted();}
        this.publishPreview(); this.changed.next();
    }
    /** Backspace repeatedly removes the last committed position, including the final one. */
    backspace(): void {
        if (this.definingPlane) { this.undoPlaneAnchor(); return; }
        if (this.clearing) return;
        this.errors.input = '';
        this.invalidatePreview();
        this.points.pop();
        this.curves=Object.fromEntries(Object.entries(this.curves??{}).filter(([index])=>+index<this.points.length-1));
        this.placementHandles();
        if (!this.points.length) { this.totalMeters = 0; this.tailMeters = 0; }
        if (this.rawCursor) this.cursor = this.snapped(this.rawCursor);
        void this.persistPending().catch(error => this.fail(error)); this.publishCommitted(); this.publishPreview(); this.changed.next();
    }
    /** Clear committed geometry through the same persistent GeoJSON document. */
    clear(): Promise<void> {
        if (this.closing) return this.closing;
        return this.clearingTask ??= this.clearMeasurement().finally(() => { this.clearingTask = undefined; });
    }
    private async clearMeasurement(): Promise<void> {
        this.invalidatePreview();
        this.dragging = false;
        this.clearing = true;
        ++this.generation;
        this.committedPending = undefined; this.previewPending = undefined;
        await Promise.all([this.starting, this.queue, this.previewQueue]);
        this.points = []; this.cursor = undefined; this.rawCursor = undefined; this.totalMeters = 0; this.tailMeters = 0;
        this.curves={};this.continuedAuthor=undefined;this.continuation=undefined;this.strokeTolerance=undefined;this.handles=[];
        this.areaSquareMeters = 0; this.angleDegrees = 0; this.perimeterMeters = 0;
        this.annotation='';this.annotationPrompt=false;
        const doc = this.committedId ? this.docs.documents.get(this.committedId) : undefined;
        this.errors.input = ''; this.docs.notify('incomplete', '');
        if (doc) { doc.pendingObject = undefined; this.docs.persist(doc); }
        if (doc && this.objectId) await this.docs.objectEdit(doc, [{type: 'delete', id: this.objectId}], undefined, true)
            .then(() => { this.errors.document = ''; }).catch(error => this.fail(error));
        if (this.previewId) await this.sources.remove(this.previewId)
            .then(() => { this.errors.preview = ''; }).catch(error => this.fail(error, 'preview'));
        this.previewId = undefined; this.committedText = ''; this.previewText = '';
        this.objectId = undefined; this.objectIdentity = crypto.randomUUID();
        this.clearing = false; this.changed.next();
    }
    /** Closing retains the local result and releases only cursor/input ownership. */
    async close(): Promise<void> {
        await this.pause();
        if (!this.docs.requestClose()) { this.finish(); return; }
        return this.closing ??= this.closeMeasurement().finally(() => { this.closing = undefined; });
    }
    private async closeMeasurement(): Promise<void> {
        this.finish(); this.visible = false; this.editing = undefined; this.handles = []; this.changed.next();
        this.continuation=undefined;this.continuedAuthor=undefined;this.curves={};this.strokeTolerance=undefined;
        await this.clearingTask;
        this.clearing = true;
        await Promise.all([this.queue, this.previewQueue]);
        ++this.generation;
        const doc = this.committedId ? this.docs.documents.get(this.committedId) : undefined;
        if (doc) doc.stopInput = undefined;
        if (this.previewId) await this.sources.remove(this.previewId).catch(error => this.fail(error, 'preview'));
        this.committedId = undefined; this.previewId = undefined;
        this.committedPending = undefined; this.previewPending = undefined;
        this.committedText = ''; this.previewText = '';
        this.points = []; this.cursor = undefined; this.rawCursor = undefined; this.totalMeters = 0; this.tailMeters = 0;
        this.areaSquareMeters = 0; this.angleDegrees = 0; this.perimeterMeters = 0;
        this.viewId = ''; this.clearing = false; this.errors.input = ''; this.errors.document = ''; this.errors.preview = ''; this.docs.notify('preview', ''); this.changed.next();
    }
    /** Protect a click waiting for its first document or latest native geometry during page exit. */
    get pendingUpdates(): boolean { return !!this.starting || this.committedFlushing || !!this.committedPending || !!this.clearingTask; }

    /** Display unit changes never modify geometry or accumulated meter values. */
    format(meters: number | null | undefined, unit = this.state.unit.value): string {
        if (meters == null || !Number.isFinite(meters)) return 'Unavailable';
        return (unit === 'miles' ? meters / 1609.344 : meters).toLocaleString(undefined,
            {maximumFractionDigits: unit === 'miles' ? 4 : 2}) + (unit === 'miles' ? ' mi' : ' m');
    }
    /** Area follows the configured distance unit squared. */
    formatArea(area: number | null | undefined, unit = this.state.unit.value): string {
        if (area == null || !Number.isFinite(area)) return 'Unavailable';
        const miles = unit === 'miles';
        return (area / (miles ? 1609.344 ** 2 : 1)).toLocaleString(undefined, {maximumFractionDigits: miles ? 4 : 2}) + (miles ? ' mi²' : ' m²');
    }
    /** Pointer spacing needs a physical chord, not a fully sampled and serialized 3D path. */
    private distance(a: DrawingPosition, b: DrawingPosition): number {
        return this.space === '2d' ? coreLib.drawingDistance(a[0], a[1], b[0], b[1])
            : coreLib.drawingPointDistance(a[0], a[1], a[2] ?? 0, b[0], b[1], b[2] ?? 0);
    }

    /** Serialize click/history mutations, skipping superseded generations after Clear. */
    private publishCommitted(): void {
        if (!this.completeShape && !this.objectId && !this.committedFlushing) return;
        if (this.clearing || (!this.points.length && !this.committedId && !this.committedFlushing)) return;
        const text = JSON.stringify(this.authoring()), generation = this.generation;
        if (text === this.committedText) return;
        this.committedText = text; this.committedPending = {text, generation, strokeToleranceMeters:this.mode==='pen'?this.strokeTolerance:undefined};
        if (this.committedFlushing) return;
        this.committedFlushing = true;
        this.queue = this.flushCommitted().catch(error => { this.committedText = ''; this.fail(error); });
    }

    /** Keep only the newest queued click/camera revision while a native history rebuild is running. */
    private async flushCommitted(): Promise<void> {
        try {
            while (this.committedPending) {
                const {text, generation, strokeToleranceMeters} = this.committedPending; this.committedPending = undefined;
                if (generation !== this.generation) continue;
                try {
                    const authoring: DrawingAuthoring = JSON.parse(text);
                    const minimum = ['point', 'annotation'].includes(authoring.kind) ? 1 : authoring.kind === 'polygon' ? 3 : 2;
                    if ((authoring.points?.length ?? 0) < minimum) {
                        const doc = this.docs.documents.get(this.committedId ?? '');
                        if (doc && this.objectId) await this.docs.objectEdit(doc, [{type: 'delete', id: this.objectId}], undefined, true);
                        this.objectId = undefined; continue;
                    }
                    await this.ensureDocument();
                    const doc = this.docs.documents.get(this.committedId!)!;
                    doc.pendingObject = undefined;
                    if (this.objectId) await this.docs.objectEdit(doc, [
                        {type: 'author', id: this.objectId, value: authoring,strokeToleranceMeters},
                        {type: 'set', id: this.objectId, path: '/properties/color', value: this.color}
                    ], undefined, true);
                    else {
                        await this.docs.objectEdit(doc, [{type: 'insert',strokeToleranceMeters, feature: {type: 'Feature', geometry: null,
                            properties: {color: this.color, name: authoring.kind === 'annotation' ? this.annotation : authoring.kind},
                            'erdblick:object': this.objectIdentity, 'erdblick:drawing': authoring}}], undefined, true);
                        const count = this.sources.sources.get(doc.mapId)!.summary.rowCount;
                        this.objectId = (await this.sources.rows(doc.mapId, count - 1, 1))[0]?.id;
                        if (this.objectId && this.docs.activeId === doc.mapId) await this.docs.selectObject(doc.mapId,this.objectId);
                    }
                    if(strokeToleranceMeters!==undefined&&!this.dragging&&this.mode==='pen'&&this.committedText===text&&generation===this.generation&&this.objectId){
                        const branch=await this.sources.branch(doc.mapId,{id:this.objectId,editing:true,count:1});
                        if(!this.dragging&&this.committedText===text&&generation===this.generation){
                            this.points=branch.object!.feature['erdblick:drawing']!.points!;this.strokeTolerance=undefined;
                            this.committedText=JSON.stringify(this.authoring());this.changed.next();
                        }
                    }
                    if (this.errors.document) { this.errors.document = ''; this.docs.notify('document', ''); this.changed.next(); }
                } catch (error) {
                    if (!this.committedPending) this.committedText = '';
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
        const gesture = this.editGesture, editing = this.editing;
        let feature: DrawingPreviewRequest['feature'];
        if (gesture && editing) {
            const author = recognizedDrawingAuthoring(editing.object.feature['erdblick:drawing']);
            // Authored geometry is derived in the worker. Sending its old sampled coordinates
            // would copy potentially megabytes just to move a single control.
            feature = author && author.kind !== 'ordinary'
                ? {...editing.object.feature, geometry: null} : editing.object.feature;
        }
        if (!feature && !this.points.length && !this.previewId && !this.previewFlushing) return;
        const cursor = this.active && this.cursor ? (this.space === '2d'
            ? [this.cursor[0], this.cursor[1]] as DrawingPosition : this.cursor) : undefined;
        const last = this.points.at(-1);
        const hasTail = !!cursor && !!last && cursor.some((value, index) => value !== (last[index] ?? 0));
        const index = this.viewState.viewIds.indexOf(this.viewId);
        const height = index < 0 ? 500 : this.viewState.getCameraPosition(index).height;
        const request: DrawingPreviewRequest = {
            authoring: this.authoring(), cursor: hasTail ? cursor : undefined, feature,
            strokeToleranceMeters:this.mode==='pen'?this.strokeTolerance:undefined,
            edit: gesture ? {path: gesture.path, position: gesture.position} : undefined,
            visible: !!feature || hasTail || (this.annotationPrompt && !!this.annotation.trim()),
            color: this.color,
            toleranceMeters: Math.max(.02, Math.min(50000, height / Math.max(1, this.viewBounds?.height ?? window.innerHeight)))
        };
        const text = JSON.stringify(request), generation = this.previewEpoch;
        if (text === this.previewText) return;
        this.previewText = text; this.previewPending = {text, generation};
        if (this.previewFlushing) return;
        this.previewFlushing = true;
        this.previewQueue = this.flushPreview();
    }

    /** One executing and one latest pending revision; retirement rejects both metrics and geometry. */
    private async flushPreview(): Promise<void> {
        try {
            while (this.previewPending && !this.destroyed) {
                const {text, generation} = this.previewPending; this.previewPending = undefined;
                if (generation !== this.previewEpoch) continue;
                try {
                    if (!this.previewId) {
                        const id = 'drawing-' + crypto.randomUUID();
                        await this.sources.create(id, EMPTY_DRAWING, 'Measurement preview', true);
                        this.previewId = id;
                        this.restrictView(id, '');
                    }
                    if (generation !== this.previewEpoch || this.destroyed) continue;
                    const reply = await this.sources.updatePreview(this.previewId, text,
                        () => generation === this.previewEpoch && !this.destroyed && !this.clearing);
                    if (!reply) continue;
                    const request: DrawingPreviewRequest = JSON.parse(text);
                    this.applyMetrics(reply);
                    this.restrictView(this.previewId, request.visible ? this.viewId : '');
                    if (this.errors.preview) { this.errors.preview = ''; this.docs.notify('preview', ''); this.readoutChanged.next(); }
                } catch (error) {
                    if (generation !== this.previewEpoch || this.destroyed) continue;
                    if (!this.previewPending) this.previewText = '';
                    this.fail(error, 'preview');
                }
            }
        } finally {
            // Release the running flag in the same turn as the final pending check. A
            // promise finalizer leaves a microtask gap in which a new cursor can be lost.
            this.previewFlushing = false;
        }
    }
    /** New measurements and live previews begin in their captured view. */
    private restrictView(mapId: string, targetView = this.viewId): void {
        this.viewState.viewIds.forEach((id, index) => this.views.setMapLayerVisibility(index, mapId, 'Drawing', id === targetView));
    }
    /** Report native/worker failures in the widget without dropping the editable point history. */
    private fail(error: unknown, lane: 'document' | 'preview' = 'document'): void {
        this.errors[lane] = error instanceof Error ? error.message : String(error); this.docs.notify(lane, this.errors[lane]); this.changed.next();
    }
    /** Release callbacks and pending animation work with the application. */
    ngOnDestroy(): void {
        this.destroyed = true; this.invalidatePreview();
        clearTimeout(this.colorTimer); this.colorPending=undefined;
        this.views.drawingInput = undefined; this.subscriptions.unsubscribe();
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.changed.complete(); this.readoutChanged.complete();
    }
}
