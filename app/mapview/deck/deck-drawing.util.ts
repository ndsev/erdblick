import {closestVisibleProjectedSegmentPoint} from './navigation/erdblick-navigation-anchor.util';
import {longitudeInNearestWorld} from './navigation/web-mercator-feature-navigation.adapter';
import type {Viewport} from '@deck.gl/core';
import type {DrawingPlane, DrawingPosition} from '../../drawing/drawing.model';
import {coreLib} from '../../integrations/wasm.adapter';

/** Invert the actual Mercator projection on a physical plane, not an ECEF screen ray. */
export function drawingPlanePosition(view: Pick<Viewport, 'project'>, screen: [number, number], plane: DrawingPlane): DrawingPosition | undefined {
    const project = (x: number, y: number): {position: DrawingPosition; screen: number[]} => {
        const position: DrawingPosition = JSON.parse(coreLib.drawingPlane(JSON.stringify({action: 'global', plane, position: [x, y]})));
        return {position, screen: view.project(position as number[])};
    };
    let x = 0, y = 0;
    for (let iteration = 0; iteration < 24; ++iteration) {
        const point = project(x, y), errorX = screen[0] - point.screen[0], errorY = screen[1] - point.screen[1];
        if (Math.hypot(errorX, errorY) < .1) return point.position;
        const step = Math.max(1, Math.hypot(x, y) * 1e-5);
        const dx = project(x + step, y).screen, dy = project(x, y + step).screen;
        const a = (dx[0] - point.screen[0]) / step, b = (dy[0] - point.screen[0]) / step;
        const c = (dx[1] - point.screen[1]) / step, d = (dy[1] - point.screen[1]) / step, det = a*d-b*c;
        if (!Number.isFinite(det) || Math.abs(det) < 1e-14) return undefined;
        const moveX = (d*errorX-b*errorY)/det, moveY = (a*errorY-c*errorX)/det;
        if (!Number.isFinite(moveX) || !Number.isFinite(moveY) || Math.hypot(moveX, moveY) > 2e7) return undefined;
        x += moveX; y += moveY;
    }
    return undefined;
}

/** Bounded logical geometry from one already-rendered native subset row. */
export interface DrawingSnapPart {points: DrawingPosition[]; line: boolean; closed: boolean; mesh?:boolean;}
export interface DrawingSnapCandidate {position: DrawingPosition; key: string; score: number;}

/** Refine a broad-phase pick against original geometry; vertices get a small preference. */
export function drawingSnapCandidate(view: Viewport, screen: [number, number], parts: DrawingSnapPart[], key: string,
    options: {snapPoints: boolean; snapSegments: boolean; tolerance: number; requireHeight?:boolean; excluded?:DrawingPosition; constrain?:(position:DrawingPosition)=>DrawingPosition}, previous?: string): DrawingSnapCandidate | undefined {
    let best: DrawingSnapCandidate | undefined;
    const reference=(view as Viewport & {longitude?:number}).longitude??0;
    const display=(position:DrawingPosition)=>[longitudeInNearestWorld(position[0],reference),position[1],position[2]??0];
    const offer = (position: DrawingPosition, id: string, vertex: boolean) => {
        const common = view.projectPosition(display(position));
        if (!closestVisibleProjectedSegmentPoint(view.pixelProjectionMatrix, common, common, screen)) return;
        const pixel = view.project(display(position));
        if(options.constrain){const constrained=view.project(display(options.constrain(position)));if(Math.hypot(pixel[0]-constrained[0],pixel[1]-constrained[1])>.5)return;}
        const distance = Math.hypot(pixel[0]-screen[0],pixel[1]-screen[1]);
        if (!Number.isFinite(distance) || distance > options.tolerance) return;
        const score = distance - (vertex ? 1.5 : 0) - (id === previous ? 2 : 0);
        if (!best || score < best.score || score === best.score && id < best.key) best = {position, key: id, score};
    };
    parts.forEach((part, partIndex) => {
        const points = part.points;
        const excluded=(point:DrawingPosition)=>options.excluded && point.every((value,axis)=>Math.abs((value??0)-(options.excluded![axis]??0))<1e-9);
        for (let index = 0; index < points.length; ++index) {
            if(options.requireHeight && points[index][2]===undefined)continue;
            if (options.snapPoints && !excluded(points[index])) offer(points[index], key+':'+partIndex+':v'+index, true);
            if (!part.line || !options.snapSegments || excluded(points[index]) || excluded(points[(index+1)%points.length]) || (!part.closed && index + 1 === points.length)) continue;
            const next = points[(index+1)%points.length];
            const longitude = ((next[0]-points[index][0]+540)%360)-180;
            const startLongitude=longitudeInNearestWorld(points[index][0],reference);
            const first = view.projectPosition([startLongitude,points[index][1],points[index][2]??0]), second = view.projectPosition([startLongitude+longitude,next[1],next[2]??0]);
            if(options.requireHeight && next[2]===undefined)continue;
            const candidate = closestVisibleProjectedSegmentPoint(view.pixelProjectionMatrix, first, second, screen);
            if (candidate) {
                // Start with the perspective-correct common-space fraction. Only
                // nearby spans need refinement for Mercator's nonlinear latitude.
                const at=(t:number):DrawingPosition=>{
                    const xy:[number,number]=[startLongitude+longitude*t,points[index][1]+(next[1]-points[index][1])*t];
                    const a=points[index][2],b=next[2];
                    return a!==undefined&&b!==undefined?[...xy,a+(b-a)*t]:xy;
                };
                if (candidate.distanceSquared > (options.tolerance + 2) ** 2) continue;
                let t = candidate.fraction, nearest = t, distance = Infinity;
                for (let iteration=0; iteration<8; ++iteration) {
                    const pixel=view.project(at(t) as number[]), dx=pixel[0]-screen[0],dy=pixel[1]-screen[1];
                    const squared=dx*dx+dy*dy;
                    if (!Number.isFinite(squared) || squared > distance) break;
                    distance=squared;nearest=t;
                    const nextT=t<.9999?t+.0001:t-.0001, q=view.project(at(nextT) as number[]);
                    const vx=(q[0]-pixel[0])/(nextT-t),vy=(q[1]-pixel[1])/(nextT-t),norm=vx*vx+vy*vy;
                    if (!Number.isFinite(norm) || norm<1e-12) break;
                    const step=(dx*vx+dy*vy)/norm;
                    if (Math.abs(step)*Math.sqrt(norm)<.02) break;
                    t=Math.max(0,Math.min(1,t-step));
                }
                const position=at(nearest);
                position[0]=((position[0]+540)%360)-180;
                offer(position, key+':'+partIndex+':s'+index, false); }
        }
    });
    return best;
}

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

/** Refine a broad mesh hit on its physical triangle, never its feature-average altitude. */
export function drawingMeshPosition(view:Viewport,screen:[number,number],parts:DrawingSnapPart[]):DrawingPosition|undefined{
    const candidates:{points:DrawingPosition[];depth:number}[]=[];
    for(const part of parts){
        if(!part.mesh)continue;
        for(let i=0;i+2<part.points.length;i+=3){
            const points=part.points.slice(i,i+3),[a,b,c]=points.map(p=>view.project(p as number[]));
            const d=(b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1]);
            if(Math.abs(d)<1e-10)continue;
            const u=((b[1]-c[1])*(screen[0]-c[0])+(c[0]-b[0])*(screen[1]-c[1]))/d;
            const v=((c[1]-a[1])*(screen[0]-c[0])+(a[0]-c[0])*(screen[1]-c[1]))/d;
            if(u>=-1e-6&&v>=-1e-6&&u+v<=1.000001)candidates.push({points,depth:u*a[2]+v*b[2]+(1-u-v)*c[2]});
        }
    }
    for(const candidate of candidates.sort((a,b)=>a.depth-b.depth).slice(0,8)){
        try{
            const plane:DrawingPlane=JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'through',points:candidate.points})));
            const point=drawingPlanePosition(view,screen,plane);
            if(!point)continue;
            const local=(position:DrawingPosition):number[]=>JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'local',plane,position})));
            const [a,b,c]=candidate.points.map(local),p=local(point);
            const d=(b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1]);
            const u=((b[1]-c[1])*(p[0]-c[0])+(c[0]-b[0])*(p[1]-c[1]))/d;
            const v=((c[1]-a[1])*(p[0]-c[0])+(a[0]-c[0])*(p[1]-c[1]))/d;
            if(u>=-1e-6&&v>=-1e-6&&u+v<=1.000001)return point;
        }catch{/* Degenerate projected triangles are ineligible interaction targets. */}
    }
    return undefined;
}
