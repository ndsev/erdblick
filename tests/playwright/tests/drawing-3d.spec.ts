import {expect,test} from '../fixtures/test';
import {navigateToStateSnapshotRoot,waitForAppReady} from '../utils/ui-helpers';
import {drawingAction as action,readDrawingFeature as feature,startDrawing,drawingScreenPosition} from '../utils/drawing-helpers';
import {authored} from '../utils/drawing-mcp';
import type {Page} from '@playwright/test';

test.use({stateSnapshot:'drawing_3d',stateSnapshotOnce:true,actionTimeout:20000});
async function setup(page:Page){await navigateToStateSnapshotRoot(page);await startDrawing(page);return(await action(page,'list')).activeId as string;}
async function target(page:Page){return(await action(page,'list')).activeTarget;}
async function insert(page:Page,mapId:string,value:unknown){
    await action(page,'edit',{mapId,revision:(await action(page,'objects',{mapId})).revision,operations:[{type:'insert',feature:value}]});
    const rows=await action(page,'objects',{mapId});return{objectId:rows.rows.at(-1).id,revision:rows.revision};
}
async function projection(page:Page,value:'2d'|'3d'){await page.evaluate(value=>window.ebDebug!.executeAction('viewer_set_control',{target:{control:'view.projection',viewId:'0'},value}),value);}

test('places at reference ground on a miss and preserves independent XYZ through projection and history',async({page})=>{
    const mapId=await setup(page);await projection(page,'3d');
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    await page.mouse.click(bounds.x+bounds.width*.2,bounds.y+bounds.height*.65);
    expect((await action(page,'state')).pointCount).toBe(1);
    await action(page,'tool',{action:'point',target:await target(page),position:[11.001,48,125]});
    await action(page,'tool',{action:'finish',target:await target(page)});
    const id=(await action(page,'objects',{mapId})).rows[0].id;
    const before=(await feature(page,mapId,id))['erdblick:drawing'].points;expect(before[0][2]).toBe(0);expect(before[1][2]).toBe(125);
    for(const mode of ['2d','3d'] as const){await projection(page,mode);expect((await feature(page,mapId,id))['erdblick:drawing'].points).toEqual(before);}
    await action(page,'history',{mapId,revision:(await target(page)).revision,direction:'undo'});
    await action(page,'history',{mapId,revision:(await target(page)).revision,direction:'redo'});
    expect((await feature(page,mapId,id))['erdblick:drawing'].points).toEqual(before);
    await expect(page.getByTestId('drawing-placement')).toHaveCount(0);
});

test('retains a warped polygon and both measurement bases across save and reload',async({page})=>{
    const mapId=await setup(page),points=[[11,48,125],[11.001,48,125],[11.001,48.001,155],[11,48.001,125]];
    const {objectId}=await insert(page,mapId,authored('polygon',points,{}, {measurements:{enabled:true,area:true,perimeter:true,ground:true,physical:true}}));
    const read=async()=>JSON.parse((await action(page,'read',{mapId,objectId,measurementBasis:'both'})).text);
    const before=await read();expect(before.metricsByBasis.ground.areaSquareMeters).toBeGreaterThan(0);expect(before.metricsByBasis.physical.areaSquareMeters).toBeGreaterThan(before.metricsByBasis.ground.areaSquareMeters);
    await action(page,'workspace',{action:'save',target:await target(page)});await page.reload();await waitForAppReady(page);
    expect((await feature(page,mapId,objectId))['erdblick:drawing'].points).toEqual(points);
    expect((await read()).metricsByBasis).toEqual(before.metricsByBasis);
});

test('snaps points and ellipse controls to a physical surface while curve controls keep their height',async({page},info)=>{
    const mapId=await setup(page);await projection(page,'3d');
    const polygon=await insert(page,mapId,authored('polygon',[[11,48,100],[11.001,48,100],[11.001,48.001,100],[11,48.001,100]]));
    await action(page,'presentation',{action:'fit',viewId:'0',mapId,objectId:polygon.objectId});
    const point=await insert(page,mapId,authored('point',[[11.0002,48.0002,5]]));
    await action(page,'tool',{action:'configure',snap:true});
    await action(page,'presentation',{action:'select',viewId:'0',revision:point.revision,target:{mapId,objectId:point.objectId,kind:'vertex',path:'/erdblick:drawing/points/0'}});
    let snapped:any;
    await expect.poll(async()=>{snapped=await action(page,'tool',{action:'resolve',target:await target(page),position:[11.0005,48.0005,100]});return snapped.snapTarget;}).toBe('Surface');
    expect(snapped.resolvedPosition[2]).toBeCloseTo(100,1);
    const ellipse=await insert(page,mapId,authored('ellipse',[[11.0001,48.0001,5],[11.0002,48.0002,5]]));
    await action(page,'presentation',{action:'select',viewId:'0',revision:ellipse.revision,target:{mapId,objectId:ellipse.objectId,kind:'vertex',path:'/erdblick:drawing/points/1'}});
    const destination=await action(page,'tool',{action:'resolve',target:await target(page),position:[11.0005,48.0005,100]});expect(destination.snapTarget).toBe('Surface');
    await action(page,'edit',{mapId,revision:ellipse.revision,operations:[{type:'setExact',id:ellipse.objectId,path:'/erdblick:drawing/points/1',text:JSON.stringify(destination.resolvedPosition)}]});
    const points=(await feature(page,mapId,ellipse.objectId))['erdblick:drawing'].points;expect(points[0][2]).toBe(points[1][2]);expect(points[0][2]).toBeCloseTo(100,1);
    const curve=await insert(page,mapId,authored('polyline',[[11.0002,48.0002,20],[11.0008,48.0008,20]],{}, {curves:{0:[[11.0003,48.0004,20],[11.0006,48.0007,20]]}}));
    await action(page,'presentation',{action:'select',viewId:'0',revision:curve.revision,target:{mapId,objectId:curve.objectId,kind:'curve',path:'/erdblick:drawing/curves/0/0'}});
    const unsnapped=await action(page,'tool',{action:'resolve',target:await target(page),position:[11.0005,48.0005,100]});expect(unsnapped.snapTarget).toBe('');expect(unsnapped.resolvedPosition[2]).toBe(20);
    await page.screenshot({path:info.outputPath('surface-and-controls.png')});
});

for(const flat of [false,true])test(`drags a point with snapping off in ${flat?'2D':'3D'} without flattening its height`,async({page})=>{
    const mapId=await setup(page);await projection(page,flat?'2d':'3d');
    const {objectId,revision}=await insert(page,mapId,authored('point',[[11,48,125]]));
    await action(page,'presentation',{action:'fit',viewId:'0',mapId,objectId});
    await action(page,'tool',{action:'configure',snap:false});
    await action(page,'presentation',{action:'select',viewId:'0',revision,target:{mapId,objectId,kind:'vertex',path:'/erdblick:drawing/points/0'}});
    await action(page,'presentation',{action:'dismiss',viewId:'0'});
    const p=await drawingScreenPosition(page,[11,48,125]);await page.mouse.move(p.x,p.y);await page.mouse.down();await page.mouse.move(p.x+40,p.y+40,{steps:5});await page.mouse.up();
    await expect.poll(async()=>(await feature(page,mapId,objectId))['erdblick:drawing'].points[0][0]).not.toBe(11);
    expect((await feature(page,mapId,objectId))['erdblick:drawing'].points[0][2]).toBe(125);
});

test('acquires varying physical heights inside a sloped surface without copying triangles',async({page})=>{
    const mapId=await setup(page);await projection(page,'3d');
    const surface=await insert(page,mapId,authored('polygon',[[11,48,100],[11.001,48,140],[11.001,48.001,140],[11,48.001,100]]));
    await action(page,'presentation',{action:'fit',viewId:'0',mapId,objectId:surface.objectId});
    const point=await insert(page,mapId,authored('point',[[11.0001,48.0001,5]]));
    await action(page,'tool',{action:'configure',snap:true});
    await action(page,'presentation',{action:'select',viewId:'0',revision:point.revision,target:{mapId,objectId:point.objectId,kind:'vertex',path:'/erdblick:drawing/points/0'}});
    const heights:number[]=[];
    for(const fraction of [.25,.75]){
        let resolved:any;
        await expect.poll(async()=>{
            resolved=await action(page,'tool',{action:'resolve',target:await target(page),position:[11+.001*fraction,48.0005,100+40*fraction]});
            return resolved.snapTarget;
        }).toBe('Surface');
        expect(Math.abs(resolved.resolvedPosition[2]-(100+40*fraction))).toBeLessThan(1);
        heights.push(resolved.resolvedPosition[2]);
    }
    expect(heights[1]-heights[0]).toBeGreaterThan(18);
});

test('snaps to a face under its own wide ribbon without treating the ribbon as a surface',async({page})=>{
    const mapId=await setup(page);await projection(page,'3d');
    const surface=await insert(page,mapId,{type:'Feature',properties:{},geometry:{type:'GeometryCollection',geometries:[
        {type:'Polygon',coordinates:[[[11,48,100],[11.001,48,100],[11.001,48.001,100],[11,48.001,100],[11,48,100]]]},
        {type:'LineString',coordinates:[[10.9998,48.0005,100],[11.0012,48.0005,100]]}
    ]}});
    // Both primitives must come from the same styled source entry. Remove the
    // bundled style so another copy of the face cannot mask this regression.
    const styles:any=await page.evaluate(()=>window.ebDebug!.executeAction('viewer_list_styles',{limit:100}));
    for(const style of styles.items.filter((item:any)=>item.visible))
        await page.evaluate(styleId=>window.ebDebug!.executeAction('viewer_edit_style',{operation:'visibility',styleId,visible:false}),style.id);
    await expect.poll(()=>page.evaluate(()=>window.ebDebug!.subsetRenderPresentation().activeContributions)).toBe(0);
    await page.evaluate(()=>window.ebDebug!.executeAction('viewer_edit_style',{operation:'create',visible:true,source:
        "version: 2\nname: Wide ribbon and face\nlayer: '^Drawing$'\nrules:\n  - geometry: [point, line, polygon, mesh]\n    color: red\n    width: 80\n"}));
    await expect.poll(()=>page.evaluate(()=>window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    await action(page,'presentation',{action:'fit',viewId:'0',mapId,objectId:surface.objectId});
    const point=await insert(page,mapId,authored('point',[[11.0001,48.0001,5]]));
    await action(page,'tool',{action:'configure',snap:true});
    await action(page,'presentation',{action:'select',viewId:'0',revision:point.revision,target:{mapId,objectId:point.objectId,kind:'vertex',path:'/erdblick:drawing/points/0'}});
    // Stay 24px from the source centerline: within the 80px painted ribbon,
    // outside the 10px source snapping tolerance, and away from polygon edges.
    const left=await drawingScreenPosition(page,[10.9998,48.0005,100]);
    const right=await drawingScreenPosition(page,[11.0012,48.0005,100]);
    const dx=right.x-left.x,dy=right.y-left.y,length=Math.hypot(dx,dy);
    for(const [longitude,expected] of [[11.0005,'Surface'],[10.9999,'']] as const){
        const center=await drawingScreenPosition(page,[longitude,48.0005,100]);
        const offset=await drawingScreenPosition(page,[longitude,48.0006,100]);
        const distance=Math.abs((offset.x-center.x)*dy-(offset.y-center.y)*dx)/length;
        const position=[longitude,48.0005+.0001*24/distance,100];
        const pixel=await drawingScreenPosition(page,position);
        expect(Math.abs((pixel.x-center.x)*dy-(pixel.y-center.y)*dx)/length).toBeGreaterThan(12);
        expect(Math.abs((pixel.x-center.x)*dy-(pixel.y-center.y)*dx)/length).toBeLessThan(40);
        let resolved:any;
        await expect.poll(async()=>{
            resolved=await action(page,'tool',{action:'resolve',target:await target(page),position});
            return resolved.snapTarget;
        }).toBe(expected);
        if(expected==='Surface')expect(resolved.resolvedPosition[2]).toBeCloseTo(100,1);
    }
});
