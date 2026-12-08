import {Subject, Subscription} from 'rxjs';
import type {DrawingDocumentsService} from './drawing-documents.service';
import type {DrawingMetrics, DrawingMeasurementBasis, DrawingControlPage, DrawingControlRow, DrawingHandle, DrawingObjectEdit, DrawingPosition, DrawingTarget} from './drawing.model';
import {drawingTargetKey} from './drawing-selection.model';

/** Curve controls keep their drag identity but share the edge diamond's helper. */
function helperTarget(target:DrawingTarget):DrawingTarget {
    const edge=target.kind==='curve'&&/^\/erdblick:drawing\/curves\/(\d+)\/[01]$/.exec(target.path);
    return edge?{...target,kind:'segment',path:'segment/'+edge[1],position:undefined}:target;
}

/** One presentation key for an edge, independent of which physical control is selected. */
function helperKey(target:DrawingTarget):string {return drawingTargetKey(helperTarget(target));}

/** One expanded helper keeps a small page, never a document or its history. */
export interface DrawingHelper {
    key:string; target:DrawingTarget; rows:DrawingControlRow[]; revision:number; offset:number;
    nextOffset:number|null; kind:string; title:string; name?:string; anchor?:DrawingPosition; error:string; loading:boolean;
    signature:string; generation:number; previousOffsets:number[];
    measurements?: {basis:DrawingMeasurementBasis;unit:'meters'|'miles';metrics:DrawingMetrics|null};
}

/** Shared pending text for a row, including duplicate parent/child representations. */
interface FieldDraft {
    mapId:string; objectId:string; path:string; revision:number; row:DrawingControlRow;
    values:Record<string,string[]>; deltas:Record<string,string>; text?:string; error:string; stale:boolean;
}

/** Drawing-local presentation and field drafts; accepted edits remain with Documents/CodeMirror. */
export class DrawingHelpersController {
    readonly changed=new Subject<void>();
    readonly highlightChanged=new Subject<void>();
    readonly focusRequested=new Subject<{key:string;field?:string}>();
    readonly helpers:DrawingHelper[]=[];
    highlight?:DrawingTarget;
    provisional?:{mapId:string;objectId:string;path:string;position:DrawingPosition};
    private draft?:FieldDraft;
    private applying?:Promise<void>;
    private readonly cache=new Map<string,Promise<DrawingControlPage>>();
    private readonly subscription:Subscription;
    private activeId='';
    private readonly selectedControls=new Map<string,{signature:string;handle?:DrawingHandle}>();
    private selectedHandles:DrawingHandle[]=[];
    private alive=true;
    get busy():boolean {return !!this.applying;}
    get hasOpen():boolean {return !!this.helpers.length;}
    get draftError():string{return this.draft?.error??'';}
    get draftText():string{return this.draft?JSON.stringify({...this.draft.values,...(this.draft.text!==undefined?{text:this.draft.text}:{})}):'';}
    /** Keep a stale/hidden row recoverable when a structural edit removed its address. */
    orphanDraft(mapId:string,objectId:string,rows:DrawingControlRow[]):boolean{return this.draft?.mapId===mapId&&this.draft.objectId===objectId&&!rows.some(row=>row.path===this.draft!.path);}

    /** Register the one field writer with existing Save/switch ownership. */
    constructor(private readonly documents:DrawingDocumentsService) {
        documents.fieldEditor=this;
        this.subscription=documents.changed.subscribe(()=>this.synchronize());
    }

    /** An open field edit contributes to Unsaved without creating a second recovered source. */
    pending(mapId:string):boolean {return this.draft?.mapId===mapId;}

    /** Same object/revision pages are shared by aggregate and child controls. */
    page(mapId:string,objectId:string,revision:number,offset=0,targetPath=''):Promise<DrawingControlPage> {
        const key=JSON.stringify([mapId,objectId,revision,offset,targetPath]);
        let task=this.cache.get(key);
        if(!task) {
            task=this.documents.sources.controls(mapId,{id:objectId,revision,offset,count:50,targetPath});
            this.cache.set(key,task);
            while(this.cache.size>24)this.cache.delete(this.cache.keys().next().value!);
            void task.catch(()=>{if(this.cache.get(key)===task)this.cache.delete(key);});
        }
        return task;
    }

    /** Open every selected target without moving focus once per asynchronous page reply. */
    openSelection(focus=true,field?:string):void {
        this.synchronize();
        for(const target of this.documents.selection.targets)this.open(target);
        const primary=this.documents.selection.primary;
        if(focus&&primary)this.focusRequested.next({key:helperKey(primary),field});
    }

    /** Add one expanded anchored surface; opening is a read, not an authoring edit. */
    open(target:DrawingTarget):void {
        target=helperTarget(target);
        const key=drawingTargetKey(target);
        if(this.helpers.some(item=>item.key===key))return;
        const helper:DrawingHelper={key,target,rows:[],revision:0,offset:0,nextOffset:null,kind:'',
            title:target.kind==='object'?'Object':target.kind==='annotation'?'Label':target.kind==='curve'?'Curve control':target.kind==='segment'?'Edge':'Vertex',
            anchor:target.position,error:'',loading:false,signature:'',generation:0,previousOffsets:[]};
        this.helpers.push(helper);void this.load(helper);this.changed.next();
    }

    /** Focus the selected physical control represented by a shared edge helper. */
    focus(helper:DrawingHelper):void {
        const primary=this.documents.selection.primary;
        const target=primary&&helperKey(primary)===helper.key?primary:
            this.documents.selection.targets.find(item=>helperKey(item)===helper.key);
        if(target)this.documents.focusTarget(target);
    }

    /** Automation and physical controls address the same canonical edge surface. */
    dismissTarget(target:DrawingTarget):void {this.dismiss(helperKey(target));}
    /** Report one shared helper consistently for its diamond and either curve control. */
    isOpen(target:DrawingTarget):boolean {return this.helpers.some(helper=>helper.key===helperKey(target));}

    /** Explicit dismissal discards shared unapplied text, retaining selection and accepted edits. */
    dismiss(key?:string):void {
        if(!key){this.helpers.splice(0);this.cancel();}
        else {
            const helper=this.helpers.find(item=>item.key===key);
            if(helper&&this.draft&&this.represents(helper.target,this.draft))this.cancel();
            const index=this.helpers.findIndex(item=>item.key===key);
            if(index>=0){++this.helpers[index].generation;this.helpers.splice(index,1);}
        }
        this.setHighlight();this.changed.next();
    }

    /** Reset only pending fields; dirty text must never later apply from a hidden helper. */
    cancel():void {const changed=!!this.draft;this.draft=undefined;if(changed)this.documents.changed.next();this.changed.next();}

    /** Determine whether a selection contains the row whose fields are being edited. */
    private represents(target:DrawingTarget,draft:FieldDraft):boolean {
        return target.mapId===draft.mapId&&target.objectId===draft.objectId&&
            (target.kind==='object'||target.path===draft.path||draft.row.targets.some(item=>item.path===target.path));
    }

    /** Prevent a selection transition from hiding an unresolved field draft. */
    guardSelection(target:DrawingTarget,mode:'replace'|'add'|'remove'|'toggle'):void {
        const draft=this.draft;if(!draft||this.applying)return;
        const removes=mode==='remove'||mode==='toggle'&&this.documents.selection.has(target);
        if(mode==='replace'&&!this.represents(target,draft)||removes&&this.represents(target,draft))
            throw new Error('Apply or reset the pending fields before changing this selection.');
    }

    /** Structured operations cannot silently discard a pending helper through tool quiescence. */
    guardEdit(mapId:string):void {if(this.pending(mapId)&&!this.applying)throw new Error('Apply or reset the pending fields before editing this document.');}

    /** One writer prevents a pointer drag from overwriting an unfinished typed coordinate. */
    guardGesture():boolean {
        if(!this.draft&&!this.applying)return true;
        this.documents.notify('fields','Apply or reset the pending fields before dragging.');
        return false;
    }

    /** Begin a single row draft; a curve row includes both controls atomically. */
    private begin(mapId:string,objectId:string,revision:number,row:DrawingControlRow):FieldDraft|undefined {
        if(this.applying||this.provisional){this.documents.notify('fields','Finish the active drag before typing coordinates.');return;}
        if(this.draft&&(this.draft.mapId!==mapId||this.draft.objectId!==objectId||this.draft.path!==row.path)) {
            this.documents.notify('fields','Apply or reset the other pending fields first.');return;
        }
        if(!this.draft){this.draft={mapId,objectId,revision,path:row.path,row,
            values:Object.fromEntries(row.fields.map(field=>[field.path,[...field.values]])),deltas:{},text:row.text,error:'',stale:false};this.documents.changed.next();}
        return this.draft;
    }

    /** Update a numeric lexeme locally; intermediate input never reaches native geometry. */
    input(mapId:string,objectId:string,revision:number,row:DrawingControlRow,path:string,axis:number,value:string):void {
        const draft=this.begin(mapId,objectId,revision,row);if(!draft)return;
        draft.values[path][axis]=value;draft.error=this.validate(draft);this.changed.next();
    }

    /** Delta altitude shares the same row draft and commits an ordinary absolute XYZ value. */
    inputDelta(mapId:string,objectId:string,revision:number,row:DrawingControlRow,path:string,value:string|undefined):void {
        const draft=this.begin(mapId,objectId,revision,row);if(!draft)return;
        if(value===undefined)delete draft.deltas[path];
        else {
            draft.deltas[path]=value;
            const base=Number(row.fields.find(field=>field.path===path)?.values[2]??0);
            draft.values[path][2]=String(base+Number(value));
        }
        draft.error=this.validate(draft);this.changed.next();
    }
    /** Duplicate aggregate/child rows share the altitude-input mode as well as its value. */
    delta(mapId:string,objectId:string,row:DrawingControlRow,path:string):string|undefined {
        return this.isDirty(mapId,objectId,row)?this.draft?.deltas[path]:undefined;
    }

    /** Keep annotation input plain text and validate native UTF-8 bytes, not UTF-16 length. */
    inputText(mapId:string,objectId:string,revision:number,row:DrawingControlRow,value:string):void {
        const draft=this.begin(mapId,objectId,revision,row);if(!draft)return;
        draft.text=value;draft.error=this.validate(draft);this.changed.next();
    }

    /** Give duplicate field components the same draft or immediate drag position. */
    values(mapId:string,objectId:string,row:DrawingControlRow,path:string):readonly string[] {
        if(this.draft?.mapId===mapId&&this.draft.objectId===objectId&&this.draft.path===row.path)return this.draft.values[path]??[];
        const live=this.provisional;
        if(live?.mapId===mapId&&live.objectId===objectId&&live.path===path)return live.position.map(String);
        const field=row.fields.find(field=>field.path===path);
        if(live?.mapId===mapId&&live.objectId===objectId&&field?.altitudePeers?.includes(live.path+'/2'))
            return [field.values[0],field.values[1],String(live.position[2]??0)];
        return field?.values??[];
    }

    /** Resolve text using the same draft as the map helpers. */
    text(mapId:string,objectId:string,row:DrawingControlRow):string {
        return this.isDirty(mapId,objectId,row)?this.draft?.text??'':row.text??'';
    }
    /** Scope Apply/Reset and error messages to their shared semantic row. */
    isDirty(mapId:string,objectId:string,row:DrawingControlRow):boolean {
        return this.draft?.mapId===mapId&&this.draft.objectId===objectId&&this.draft.path===row.path;
    }
    /** Expose validation without raising a toast for every keystroke. */
    error(mapId:string,objectId:string,row:DrawingControlRow):string {
        return this.isDirty(mapId,objectId,row)?this.draft?.error??'':'';
    }

    /** Check syntax/ranges locally while retaining native validation as the acceptance boundary. */
    private validate(draft:FieldDraft):string {
        if(draft.stale)return 'This object changed. Reset these fields before editing the new revision.';
        if(Object.values(draft.deltas).some(value=>!value.trim()||!Number.isFinite(Number(value))))return 'Enter a finite altitude change.';
        for(const values of Object.values(draft.values)) {
            for(let axis=0;axis<3;++axis) {
                const text=values[axis]??'';
                if(!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)||!Number.isFinite(Number(text)))
                    return 'Enter a finite number for every coordinate.';
                if(axis<2&&Math.abs(Number(text))>(axis===0?180:90))return axis===0?'Longitude must be between −180° and 180°.':'Latitude must be between −90° and 90°.';
            }
        }
        if(draft.text!==undefined&&new TextEncoder().encode(draft.text).length>4096)return 'A label supports at most 4,096 UTF-8 bytes.';
        return '';
    }

    /** Apply exactly one atomic row transaction through the current document/history owner. */
    apply(mapId?:string):Promise<void> {
        if(this.applying)return this.applying;
        const draft=this.draft;if(!draft||mapId&&draft.mapId!==mapId)return Promise.resolve();
        const task=Promise.resolve().then(async()=>{
            draft.error=this.validate(draft);
            if(draft.error)throw new Error(draft.error);
            const doc=this.documents.documents.get(draft.mapId);
            if(!doc||this.documents.activeId!==draft.mapId)throw new Error('The active drawing changed.');
            const operations:DrawingObjectEdit[]=[];
            for(const field of draft.row.fields) {
                const values=draft.values[field.path];
                if(values.some((value,axis)=>value!==field.values[axis]))
                    operations.push({type:'setExact',id:draft.objectId,path:field.path,text:'['+values.join(',')+']'});
            }
            if(draft.text!==draft.row.text)operations.push({type:'setExact',id:draft.objectId,path:draft.path,text:JSON.stringify(draft.text??'')});
            if(operations.length)await this.documents.objectEdit(doc,operations,draft.revision,true);
            if(this.draft===draft)this.draft=undefined;
            this.documents.notify('fields','');
        });
        this.applying=task.finally(()=>{this.applying=undefined;this.documents.changed.next();this.synchronize();this.changed.next();});
        this.changed.next();return this.applying;
    }

    /** UI commands report errors through the existing notification service. */
    async applyFromUi():Promise<void> {
        try{await this.apply();}catch(error){if(this.draft)this.draft.error=String(error);this.documents.notify('fields',String(error));this.changed.next();}
    }

    /** Bend/Straighten and vertex edits share the ordinary native transaction boundary. */
    async action(mapId:string,objectId:string,revision:number,row:DrawingControlRow,type:'curve'|'insertVertex'|'deleteVertex'):Promise<void> {
        if(!this.guardGesture())return;
        const doc=this.documents.documents.get(mapId);if(!doc)return;
        const operation:DrawingObjectEdit|undefined=type==='curve'&&row.curve?
            {type:'curve',id:objectId,index:row.curve.index,enabled:!row.curve.enabled}:
            type!=='curve'&&row.vertexEdit?{type,id:objectId,...row.vertexEdit}:undefined;
        if(!operation)return;
        try{await this.documents.objectEdit(doc,[operation],revision,true);}
        catch(error){this.documents.notify('fields',String(error));}
    }

    /** Row focus is a transient highlight, independent of persistent selection and inspection. */
    setHighlight(target?:DrawingTarget):void {this.highlight=target;this.highlightChanged.next();}

    /** Drag values are shared directly; no control-page request is made on movement. */
    preview(value?:{mapId:string;objectId:string;path:string;position:DrawingPosition}):void {
        this.provisional=value;this.changed.next();
    }

    /** Bound each aggregate page and keep the helper expanded during navigation. */
    pageHelper(helper:DrawingHelper,direction:number):void {
        if(direction>0){if(helper.nextOffset===null)return;helper.previousOffsets.push(helper.offset);helper.offset=helper.nextOffset;}
        else helper.offset=helper.previousOffsets.pop()??0;
        helper.signature='';void this.load(helper);
    }

    /** Reconcile accepted revisions and selection without stealing focus. */
    private synchronize():void {
        if(!this.alive)return;
        if(this.activeId!==this.documents.activeId) {
            this.activeId=this.documents.activeId;this.dismiss();this.cache.clear();this.selectedControls.clear();
        }
        const draft=this.draft;
        if(draft&&!this.applying&&this.documents.sources.sources.get(draft.mapId)?.summary.revision!==draft.revision) {
            draft.stale=true;draft.error=this.validate(draft);
        }
        const selected=new Set(this.documents.selection.targets.map(helperKey));
        for(let i=this.helpers.length-1;i>=0;--i)if(!selected.has(this.helpers[i].key)) {
            const previous=this.helpers[i];++previous.generation;this.helpers.splice(i,1);
            const object=this.documents.selection.targets.find(target=>target.mapId===previous.target.mapId&&target.objectId===previous.target.objectId&&target.kind==='object');
            if(object)this.open(object);
        }
        this.refreshSelectedControls();
        for(const helper of this.helpers)void this.load(helper);
        this.changed.next();
    }

    /** Load only a bounded control page and reject responses belonging to a retired helper. */
    private async load(helper:DrawingHelper):Promise<void> {
        const revision=this.documents.sources.sources.get(helper.target.mapId)?.summary.revision;
        if(revision===undefined)return;
        const signature=JSON.stringify([revision,helper.offset,helper.target.path]);
        if(helper.signature===signature)return;
        helper.signature=signature;helper.loading=true;helper.error='';helper.measurements=undefined;
        const generation=++helper.generation;
        try {
            const page=await this.page(helper.target.mapId,helper.target.objectId,revision,helper.offset,helper.target.kind==='object'?'':helper.target.path);
            if(!this.alive||generation!==helper.generation||!this.helpers.includes(helper))return;
            helper.rows=page.entries;helper.revision=page.revision;helper.nextOffset=page.nextOffset;helper.kind=page.kind;helper.name=page.name;
            const row=page.entries[0];
            helper.anchor=helper.target.kind==='object'?helper.anchor??row?.position:
                row?.targets.find(target=>target.path===helper.target.path)?.position??row?.position;
            if(helper.target.kind!=='object'&&row)helper.title=row.label;
        } catch(error) {if(generation===helper.generation)helper.error=String(error);}
        finally {if(generation===helper.generation){helper.loading=false;this.changed.next();}}
    }

    /** Exact accepted values remain available on demand without per-frame semantic reads. */
    async showMeasurements(helper:DrawingHelper,basis:DrawingMeasurementBasis):Promise<void> {
        const generation=helper.generation;
        try {
            const branch=await this.documents.sources.branch(helper.target.mapId,{id:helper.target.objectId,revision:helper.revision,count:1,measurementBasis:basis});
            if(!this.alive||generation!==helper.generation||!this.helpers.includes(helper))return;
            const object=branch.object;
            helper.measurements={basis,unit:object?.feature['erdblick:drawing']?.unit??'meters',metrics:object?.metrics??null};
            this.changed.next();
        }catch(error){this.documents.notify('measurements',String(error));}
    }

    /** Fetch selected child descriptors once per accepted revision, including while helpers are closed. */
    private refreshSelectedControls():void {
        const targets=this.documents.selection.targets.filter(target=>target.kind!=='object');
        const keys=new Set(targets.map(drawingTargetKey));
        for(const key of this.selectedControls.keys())if(!keys.has(key))this.selectedControls.delete(key);
        for(const target of targets) {
            const key=drawingTargetKey(target),revision=this.documents.sources.sources.get(target.mapId)?.summary.revision;
            if(revision===undefined)continue;
            const signature=JSON.stringify([revision,target.path]);
            if(this.selectedControls.get(key)?.signature===signature)continue;
            const entry={signature,handle:this.selectedControls.get(key)?.handle};this.selectedControls.set(key,entry);
            void this.page(target.mapId,target.objectId,revision,0,target.path).then(page=>{
                if(!this.alive||this.selectedControls.get(key)!==entry)return;
                const handle=page.entries.flatMap(row=>row.targets).find(handle=>handle.path===target.path);
                entry.handle=handle?{...handle,mapId:target.mapId,objectId:target.objectId}:undefined;
                this.publishSelectedControls();
            }).catch(()=>{if(this.selectedControls.get(key)===entry){entry.handle=undefined;this.publishSelectedControls();}});
        }
        this.publishSelectedControls();
    }
    /** New descriptor arrays invalidate renderer caches only when their actual contents change. */
    private publishSelectedControls():void {
        const handles=[...this.selectedControls.values()].flatMap(entry=>entry.handle?[entry.handle]:[]);
        if(handles.length===this.selectedHandles.length&&handles.every((handle,index)=>handle===this.selectedHandles[index]))return;
        this.selectedHandles=handles;this.highlightChanged.next();
    }
    /** Secondary controls do not require a second complete editing-object transfer. */
    handles():DrawingHandle[] {return this.selectedHandles;}

    /** Release the optional field-writer registration and all pending UI resources. */
    destroy():void {
        this.alive=false;this.subscription.unsubscribe();this.cache.clear();this.selectedControls.clear();this.selectedHandles=[];this.dismiss();
        if(this.documents.fieldEditor===this)this.documents.fieldEditor=undefined;
        this.changed.complete();this.highlightChanged.complete();this.focusRequested.complete();
    }
}
