import type {Viewport} from '@deck.gl/core';
import type {DrawingPosition} from '../../drawing/drawing.model';

/** A height handle is hidden when its axis collapses in a top-down view. */
export function drawingHeightHandle(view:Pick<Viewport,'project'>,origin:DrawingPosition):DrawingPosition|undefined{
    const h=origin[2]??0,a=view.project([origin[0],origin[1],h]),b=view.project([origin[0],origin[1],h+10]);
    const scale=Math.hypot(b[0]-a[0],b[1]-a[1])/10;
    if(!Number.isFinite(scale)||scale<1e-5)return undefined;
    return [origin[0],origin[1],h+32/scale];
}

/** Solve just height at fixed longitude/latitude, retaining the initial grab offset. */
export function drawingHeightPosition(view:Pick<Viewport,'project'>,screen:[number,number],start:[number,number],origin:DrawingPosition):DrawingPosition|undefined{
    const project=(height:number)=>view.project([origin[0],origin[1],height]);
    const base=project(origin[2]??0),target=[base[0]+screen[0]-start[0],base[1]+screen[1]-start[1]];
    let height=origin[2]??0;
    for(let i=0;i<16;++i){
        const p=project(height),q=project(height+1),dx=q[0]-p[0],dy=q[1]-p[1],norm=dx*dx+dy*dy;
        if(!Number.isFinite(norm)||norm<1e-12)return undefined;
        const delta=((target[0]-p[0])*dx+(target[1]-p[1])*dy)/norm;
        height+=delta;
        if(!Number.isFinite(height)||Math.abs(height)>1e8)return undefined;
        if(Math.abs(delta)*Math.sqrt(norm)<.05)return [origin[0],origin[1],height];
    }
    return undefined;
}
