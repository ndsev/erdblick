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

/** One semantic target belongs to the active drawing document. */
export class DrawingSelection {
    primary?:DrawingTarget;
    version=0;
    /** Compare semantic addresses without confusing equal paths in different objects. */
    has(target:DrawingTarget):boolean{return !!this.primary&&drawingTargetKey(this.primary)===drawingTargetKey(target);}
    /** Selecting a target always replaces the previous selection. */
    update(target:DrawingTarget):void{this.primary=target;++this.version;}
    /** Topology changes retain object context instead of rebinding shifted child indices. */
    invalidateChildren(mapId:string,objectIds?:ReadonlySet<string>):void{
        const target=this.primary;
        if(target&&target.mapId===mapId&&(!objectIds||objectIds.has(target.objectId)))
            this.update({mapId:target.mapId,objectId:target.objectId,kind:'object',path:''});
    }
    /** Deleted objects cannot retain helper targets. */
    removeObject(mapId:string,objectId:string):void{if(this.primary?.mapId===mapId&&this.primary.objectId===objectId)this.clear();}
    /** A document switch releases all editing references. */
    clear():void{this.primary=undefined;++this.version;}
}
