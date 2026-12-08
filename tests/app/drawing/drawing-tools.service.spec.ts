import '@angular/compiler';
import {describe, expect, it} from 'vitest';
import {WebMercatorViewport} from '@deck.gl/core';
import {coreLib} from '../../../app/integrations/wasm.adapter';
import {drawingPlanePosition, drawingSnapCandidate, drawingHeightHandle, drawingHeightPosition, drawingMeshPosition} from '../../../app/mapview/deck/deck-drawing.util';
import {EditorService} from '../../../app/editor/editor.service';

describe('Drawing physical projection and shared history', () => {
    it('changes height at fixed longitude/latitude and preserves the initial pointer grab offset',()=>{
        const origin:[number,number,number]=[11,48,125];
        const view=new WebMercatorViewport({width:1200,height:800,longitude:11,latitude:48,zoom:16,pitch:60,bearing:25});
        const a=view.project(origin),b=view.project([11,48,157]);
        const start:[number,number]=[a[0]+7,a[1]-32];
        const actual=drawingHeightPosition(view,[start[0]+b[0]-a[0],start[1]+b[1]-a[1]],start,origin)!;
        expect(actual.slice(0,2)).toEqual(origin.slice(0,2));expect(actual[2]).toBeCloseTo(157,2);
        expect(drawingHeightHandle(view,origin)?.[2]).toBeGreaterThan(125);
        const top=new WebMercatorViewport({width:800,height:600,longitude:11,latitude:48,zoom:16,pitch:0});
        expect(drawingHeightHandle(top,origin)).toBeUndefined();
        expect(drawingHeightPosition(top,[401,300],[400,300],origin)).toBeUndefined();
    });
    it('picks the physical point inside a sloped mesh rather than the average feature height',()=>{
        const a:[number,number,number]=[11,48,100],b:[number,number,number]=[11.001,48,130],c:[number,number,number]=[11,48.001,110];
        const plane=JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'through',points:[a,b,c]})));
        const local=(position:number[])=>JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'local',plane,position})));
        const lb=local(b),lc=local(c);
        const expected=JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'global',plane,position:[lb[0]*.15+lc[0]*.2,lb[1]*.15+lc[1]*.2]})));
        const view=new WebMercatorViewport({width:1200,height:800,longitude:11,latitude:48,zoom:17,pitch:60,bearing:20});
        const screen=view.project(expected),parts=[{points:[a,b,c],mesh:true,line:false,closed:false}];
        const actual=drawingMeshPosition(view,[screen[0],screen[1]],parts)!;
        expect(actual[0]).toBeCloseTo(expected[0],6);expect(actual[1]).toBeCloseTo(expected[1],6);expect(actual[2]).toBeCloseTo(expected[2],1);
        expect(Math.abs(actual[2]!-(100+130+110)/3)).toBeGreaterThan(5);
        expect(drawingMeshPosition(view,[-100,-100],parts)).toBeUndefined();
    });
    it('inverts the actual pitched Mercator camera on horizontal, tilted and vertical planes', () => {
        const origin = [11,48,100];
        const horizontal = JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'horizontal',origin})));
        const up = [horizontal.u[1]*horizontal.v[2]-horizontal.u[2]*horizontal.v[1],horizontal.u[2]*horizontal.v[0]-horizontal.u[0]*horizontal.v[2],horizontal.u[0]*horizontal.v[1]-horizontal.u[1]*horizontal.v[0]];
        const view = new WebMercatorViewport({width:1200,height:800,longitude:11,latitude:48,zoom:16,pitch:60,bearing:20});
        for (const v of [horizontal.v,up,horizontal.v.map((n:number,i:number)=>(n+up[i])/Math.sqrt(2))]) {
            const plane = {...horizontal,v};
            const expected = JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'global',plane,position:[25,30]})));
            const screen = view.project(expected), actual = drawingPlanePosition(view,[screen[0],screen[1]],plane);
            expect(actual).toBeDefined();
            const local = JSON.parse(coreLib.drawingPlane(JSON.stringify({action:'local',plane,position:actual})));
            expect(local[0]).toBeCloseTo(25,1); expect(local[1]).toBeCloseTo(30,1);
        }
    });
    it('snaps original points and segments within CSS tolerance, with point preference and stable tie breaking', () => {
        const view = new WebMercatorViewport({width:800,height:600,longitude:0,latitude:0,zoom:15});
        const parts = [{line:true,closed:false,points:[[0,0,50],[.01,0,70]] as [number,number,number][]}];
        const p = view.project([0,0,50]);
        const options = {snapPoints:true,snapSegments:true,tolerance:10};
        expect(drawingSnapCandidate(view,[p[0]+1,p[1]],parts,'a',options)?.key).toContain(':v0');
        const middle = view.project([.005,0,60]);
        const snapped = drawingSnapCandidate(view,[middle[0],middle[1]],parts,'a',options);
        expect(snapped?.key).toContain(':s0'); expect(snapped?.position[2]).toBeCloseTo(60,2);
        expect(drawingSnapCandidate(view,[middle[0],middle[1]+30],parts,'a',options)).toBeUndefined();
        expect(drawingSnapCandidate(view,[middle[0],middle[1]],parts,'a',{...options,snapSegments:false})).toBeUndefined();
    });
    it('does not turn a missing segment height into an acquired zero height',()=>{
        const view=new WebMercatorViewport({width:800,height:600,longitude:0,latitude:0,zoom:15});
        const parts=[{line:true,closed:false,points:[[0,0],[.01,0]] as [number,number][]}];
        const p=view.project([.005,0]),options={snapPoints:true,snapSegments:true,tolerance:10};
        expect(drawingSnapCandidate(view,[p[0],p[1]],parts,'missing',options)?.position).toHaveLength(2);
        expect(drawingSnapCandidate(view,[p[0],p[1]],parts,'missing',{...options,requireHeight:true})).toBeUndefined();
    });
    it('retains one undo history before and after a raw editor attaches and preserves CRLF', () => {
        const editors = new EditorService(); editors.createSession({id:'a',source:'one\r\ntwo\r\n',language:'json',preserveLineEndings:true});
        editors.updateSessionSource('a','ONE\r\ntwo\r\n');
        editors.detachState('a'); expect(editors.history('a','undo')).toBe(true);
        expect(editors.getSession('a')!.source$.value).toBe('one\r\ntwo\r\n');
        expect(editors.history('a','redo')).toBe(true);
        expect(editors.getSession('a')!.source$.value).toBe('ONE\r\ntwo\r\n');
        editors.closeSession('a');
    });
});

it('keeps angle constraints and self-vertex exclusions independent of geometry snapping',()=>{
    const view=new WebMercatorViewport({width:800,height:600,longitude:0,latitude:0,zoom:15});
    const options={snapPoints:true,snapSegments:true,tolerance:12};
    const points:[[number,number,number],[number,number,number],[number,number,number]]=[[0,0,0],[.001,0,0],[.002,.001,0]];
    const parts=[{line:true,closed:false,points}];
    const pixel=view.project(points[1]);
    expect(drawingSnapCandidate(view,[pixel[0],pixel[1]],parts,'a',{...options,excluded:points[0]})?.key).toContain(':v1');
    const first=view.project(points[0]);
    expect(drawingSnapCandidate(view,[first[0],first[1]],parts,'a',{...options,excluded:points[0]})).toBeUndefined();
    expect(drawingSnapCandidate(view,[pixel[0],pixel[1]],parts,'a',{...options,constrain:p=>[p[0],p[1]+.01,p[2]]})).toBeUndefined();
});

it('snaps steep XYZ segments at high pitch using source-space fractions and rejects invisible geometry',()=>{
    const view=new WebMercatorViewport({width:1200,height:800,longitude:11.125,latitude:47.993,zoom:18,pitch:65,bearing:35});
    const cases:[number,number,number][][]=[
        [[11.1249,47.9929,10],[11.1251,47.9931,140]],
        [[11.125,47.993,10],[11.125,47.993,200]],
        [[11.1249,47.9929,10],[11.125,47.993,18],[11.1251,47.9931,11]]
    ];
    for(const points of cases){
        const a=points[0],b=points[1],t=.37,expected=a.map((n,i)=>n+(b[i]-n)*t);
        const pixel=view.project(expected);
        const actual=drawingSnapCandidate(view,[pixel[0],pixel[1]],[{points,line:true,closed:false}],'elevated',
            {snapPoints:true,snapSegments:true,tolerance:10,requireHeight:true})!;
        expect(actual).toBeDefined();expect(actual.position[0]).toBeCloseTo(expected[0],7);
        expect(actual.position[1]).toBeCloseTo(expected[1],7);expect(actual.position[2]).toBeCloseTo(expected[2],1);
    }
    const distant=[11,-80,0] as [number,number,number],pixel=view.project(distant);
    expect(drawingSnapCandidate(view,[pixel[0],pixel[1]],[{points:[distant],line:false,closed:false}],'behind',
        {snapPoints:true,snapSegments:true,tolerance:10})).toBeUndefined();
});

it('takes the short dateline segment without interpolating across Greenwich',()=>{
    const view=new WebMercatorViewport({width:800,height:600,longitude:179.999,latitude:0,zoom:14,pitch:40});
    const points:[[number,number,number],[number,number,number]]=[[179.998,0,10],[-179.998,0,30]],pixel=view.project([179.999,0,15]);
    const candidate=drawingSnapCandidate(view,[pixel[0],pixel[1]],[{points,line:true,closed:false}],'date',
        {snapPoints:true,snapSegments:true,tolerance:10,requireHeight:true})!;
    expect(candidate.position[0]).toBeCloseTo(179.999,6);expect(candidate.position[2]).toBeCloseTo(15,1);
    const otherPixel=view.project([180.001,0,25]);
    const other=drawingSnapCandidate(view,[otherPixel[0],otherPixel[1]],[{points,line:true,closed:false}],'date',
        {snapPoints:true,snapSegments:true,tolerance:10,requireHeight:true})!;
    expect(other.position[0]).toBeCloseTo(-179.999,6);expect(other.position[2]).toBeCloseTo(25,1);

});
