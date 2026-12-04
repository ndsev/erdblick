import type {DrawingTarget, DrawingObjectEdit} from './drawing.model';

/** Coordinate/scalar edits keep addresses; replacing topology cannot safely retain child indices. */
export function drawingEditChangesAddresses(operation: DrawingObjectEdit): boolean {
    if(['insertVertex','deleteVertex','convert','curve'].includes(operation.type))return true;
    if(operation.type==='author')return ['points','curves','kind'].some(key=>key in operation.value);
    if(operation.type!=='set'&&operation.type!=='setExact'&&operation.type!=='remove')return false;
    if(!/^\/(?:geometry|erdblick:drawing\/(?:points|curves))(?:\/|$)/.test(operation.path))return false;
    if(operation.type==='remove')return true;
    try {
        const value=operation.type==='set'?operation.value:JSON.parse(operation.text);
        return !(typeof value==='number'||Array.isArray(value)&&value.length>=2&&value.length<=3&&value.every(item=>typeof item==='number'));
    } catch {return true;}
}

/** Stable object identity and semantic address distinguish equal paths in different objects. */
export function drawingTargetKey(target: DrawingTarget): string {
    return JSON.stringify([target.mapId,target.objectId,target.kind,target.path]);
}

/** One document's transient mixed selection; ordering also supplies deterministic helper focus. */
export class DrawingSelection {
    private entries = new Map<string, DrawingTarget>();
    private primaryKey = '';
    version=0;
    get targets(): readonly DrawingTarget[] { return [...this.entries.values()]; }
    get primary(): DrawingTarget | undefined { return this.entries.get(this.primaryKey); }
    get size(): number { return this.entries.size; }
    /** Test membership without treating array paths as object-independent identities. */
    has(target: DrawingTarget): boolean { return this.entries.has(drawingTargetKey(target)); }
    /** Replace/add/remove/toggle from the same boundary used by map, Quick, tray and automation. */
    update(target: DrawingTarget, mode: 'replace'|'add'|'remove'|'toggle' = 'replace'): void {
        ++this.version;const key=drawingTargetKey(target);
        if(mode==='replace')this.entries.clear();
        if(mode==='remove'||mode==='toggle'&&this.entries.has(key)) {
            this.entries.delete(key);
            if(this.primaryKey===key)this.primaryKey=[...this.entries.keys()].at(-1)??'';
        } else {
            this.entries.set(key,target);this.primaryKey=key;
        }
    }
    /** Focus changes the primary projection without dropping the rest of the selected targets. */
    focus(target: DrawingTarget): void { if(this.has(target)&&this.primaryKey!==drawingTargetKey(target)){this.primaryKey=drawingTargetKey(target);++this.version;} }
    /** Unknown structural changes retain object context instead of rebinding shifted vertex indices. */
    invalidateChildren(mapId: string, objectIds?: ReadonlySet<string>): void {
        ++this.version;const previous=this.primary;
        const objects=new Map<string,DrawingTarget>();
        for(const target of this.entries.values()) {
            const affected=target.mapId===mapId && (!objectIds||objectIds.has(target.objectId));
            const next=affected?{mapId:target.mapId,objectId:target.objectId,kind:'object' as const,path:''}:target;
            objects.set(drawingTargetKey(next),next);
        }
        this.entries=objects;
        if(previous) {
            const affected=previous.mapId===mapId && (!objectIds||objectIds.has(previous.objectId));
            this.primaryKey=drawingTargetKey(affected?{...previous,kind:'object',path:''}:previous);
        }
    }
    /** Deleted objects cannot retain helper targets. */
    removeObject(mapId:string,objectId:string):void {
        ++this.version;for(const [key,target] of this.entries)if(target.mapId===mapId&&target.objectId===objectId)this.entries.delete(key);
        if(!this.entries.has(this.primaryKey))this.primaryKey=[...this.entries.keys()].at(-1)??'';
    }
    /** A document switch releases all editing references. */
    clear(): void { ++this.version;this.entries.clear();this.primaryKey=''; }
}
