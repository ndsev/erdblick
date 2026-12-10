import type {PickingInfo, Viewport} from '@deck.gl/core';
import {longitudeInNearestWorld} from './navigation/web-mercator-feature-navigation.adapter';

/** Source coordinates may omit height; acquisition must preserve that provenance. */
export type GeometryPosition = [number, number, number?];

/** Bounded source refinement data; surfaces remain on the GPU. Null parts signal the point budget. */
export interface SourceGeometry {parts: SourceGeometryPart[] | null; surface: boolean; surfaceHasHeight: boolean;}

/**
 * Deck reads depth at the winning device pixel, including hits within the pick
 * radius, but unprojects it on the requested CSS-pixel ray. Use the center of
 * the sampled pixel so a nearby edge or an inclined face anchors on the mesh.
 * An identity-only pick has just longitude and latitude.
 */
export function pickedSurfacePosition(picked: PickingInfo): [number, number, number] | null {
    const coordinate = picked.coordinate;
    if (!coordinate || coordinate.length < 3 || !coordinate.every(Number.isFinite)) {
        return null;
    }
    const {devicePixel, pixelRatio, viewport} = picked;
    const canvas = picked.layer?.context?.device?.canvasContext;
    if (devicePixel && viewport && canvas && pixelRatio > 0) {
        const [, height] = canvas.getDrawingBufferSize();
        const depth = viewport.project(coordinate)[2];
        const position = viewport.unproject([
            (devicePixel[0] + 0.5) / pixelRatio - viewport.x,
            (height - devicePixel[1] - 0.5) / pixelRatio - viewport.y,
            depth
        ]);
        if (position.every(Number.isFinite)) {
            return [position[0], position[1], position[2]];
        }
    }
    return [coordinate[0], coordinate[1], coordinate[2]];
}

/** Bounded logical geometry from one already-rendered native subset row. */
export interface SourceGeometryPart {points: GeometryPosition[]; line: boolean; closed: boolean; vertices?:boolean;}
export interface GeometrySnapCandidate {position: GeometryPosition; key: string; score: number;}

/** Refine a broad-phase pick against original geometry; vertices get a small preference. */
export function snapToSourceGeometry(view: Viewport, screen: [number, number], parts: SourceGeometryPart[], key: string,
    options: {tolerance: number; requireHeight?:boolean}, previous?: string): GeometrySnapCandidate | undefined {
    let best: GeometrySnapCandidate | undefined;
    const reference=(view as Viewport & {longitude?:number}).longitude??0;
    const display=(position:GeometryPosition)=>[longitudeInNearestWorld(position[0],reference),position[1],position[2]??0];
    const offer = (position: GeometryPosition, id: string, vertex: boolean) => {
        const common = view.projectPosition(display(position));
        if (!closestVisibleProjectedSegmentPoint(view.pixelProjectionMatrix, common, common, screen)) return;
        const pixel = view.project(display(position));
        const distance = Math.hypot(pixel[0]-screen[0],pixel[1]-screen[1]);
        if (!Number.isFinite(distance) || distance > options.tolerance) return;
        const score = distance - (vertex ? 1.5 : 0) - (id === previous ? 2 : 0);
        if (!best || score < best.score || score === best.score && id < best.key) best = {position, key: id, score};
    };
    parts.forEach((part, partIndex) => {
        const points = part.points;
        for (let index = 0; index < points.length; ++index) {
            if(options.requireHeight && points[index][2]===undefined)continue;
            if (part.vertices!==false) offer(points[index], key+':'+partIndex+':v'+index, true);
            if (!part.line || (!part.closed && index + 1 === points.length)) continue;
            const next = points[(index+1)%points.length];
            const longitude = ((next[0]-points[index][0]+540)%360)-180;
            const startLongitude=longitudeInNearestWorld(points[index][0],reference);
            const first = view.projectPosition([startLongitude,points[index][1],points[index][2]??0]), second = view.projectPosition([startLongitude+longitude,next[1],next[2]??0]);
            if(options.requireHeight && next[2]===undefined)continue;
            const candidate = closestVisibleProjectedSegmentPoint(view.pixelProjectionMatrix, first, second, screen);
            if (candidate) {
                // Start with the perspective-correct common-space fraction. Only
                // nearby spans need refinement for Mercator's nonlinear latitude.
                const at=(t:number):GeometryPosition=>{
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

interface HomogeneousProjectedPoint {
    x: number;
    y: number;
    w: number;
    fraction: number;
}

/**
 * Returns the closest screen point on the front-of-camera portion of one
 * perspective-projected common-space segment. Clip homogeneous W before division
 * to avoid the enormous false projections produced when one source vertex is
 * behind the camera. This is not full viewport/near/far-frustum clipping.
 */
export function closestVisibleProjectedSegmentPoint(
    pixelProjectionMatrix: number[],
    first: number[],
    second: number[],
    screenPosition: [number, number]
): { fraction: number; distanceSquared: number } | null {
    let firstProjected = homogeneousProjection(pixelProjectionMatrix, first, 0);
    let secondProjected = homogeneousProjection(pixelProjectionMatrix, second, 1);
    const minimumW = Math.max(
        1,
        Math.abs(firstProjected.w),
        Math.abs(secondProjected.w)
    ) * 1e-9;
    if (firstProjected.w <= minimumW && secondProjected.w <= minimumW) {
        return null;
    }
    if (firstProjected.w <= minimumW) {
        firstProjected = clipProjectedEndpoint(firstProjected, secondProjected, minimumW);
    } else if (secondProjected.w <= minimumW) {
        secondProjected = clipProjectedEndpoint(secondProjected, firstProjected, minimumW);
    }

    const firstScreen = [
        firstProjected.x / firstProjected.w,
        firstProjected.y / firstProjected.w
    ];
    const secondScreen = [
        secondProjected.x / secondProjected.w,
        secondProjected.y / secondProjected.w
    ];
    if (![...firstScreen, ...secondScreen].every(Number.isFinite)) {
        return null;
    }
    const dx = secondScreen[0] - firstScreen[0];
    const dy = secondScreen[1] - firstScreen[1];
    const lengthSquared = dx * dx + dy * dy;
    const screenFraction = lengthSquared > 0
        ? Math.max(0, Math.min(1, (
            (screenPosition[0] - firstScreen[0]) * dx
            + (screenPosition[1] - firstScreen[1]) * dy
        ) / lengthSquared))
        : 0;
    const nearestX = firstScreen[0] + dx * screenFraction;
    const nearestY = firstScreen[1] + dy * screenFraction;
    const denominator = screenFraction * firstProjected.w
        + (1 - screenFraction) * secondProjected.w;
    if (!Number.isFinite(denominator) || Math.abs(denominator) <= 1e-12) {
        return null;
    }
    const clippedFraction = screenFraction * firstProjected.w / denominator;
    return {
        fraction: firstProjected.fraction
            + (secondProjected.fraction - firstProjected.fraction) * clippedFraction,
        distanceSquared:
            (screenPosition[0] - nearestX) ** 2
            + (screenPosition[1] - nearestY) ** 2
    };
}

/** Multiplies one common-space position by deck's column-major pixel projection matrix. */
function homogeneousProjection(
    matrix: number[],
    position: number[],
    fraction: number
): HomogeneousProjectedPoint {
    const x = Number(position[0]);
    const y = Number(position[1]);
    const z = Number(position[2]);
    return {
        x: matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
        y: matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
        w: matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15],
        fraction
    };
}

/** Clips one behind-camera homogeneous endpoint to a small positive projection divisor. */
function clipProjectedEndpoint(
    endpoint: HomogeneousProjectedPoint,
    visibleEndpoint: HomogeneousProjectedPoint,
    minimumW: number
): HomogeneousProjectedPoint {
    const fraction = (minimumW - endpoint.w) / (visibleEndpoint.w - endpoint.w);
    return {
        x: endpoint.x + (visibleEndpoint.x - endpoint.x) * fraction,
        y: endpoint.y + (visibleEndpoint.y - endpoint.y) * fraction,
        w: minimumW,
        fraction: endpoint.fraction
            + (visibleEndpoint.fraction - endpoint.fraction) * fraction
    };
}
