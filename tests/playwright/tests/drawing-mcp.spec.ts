import {writeFile} from 'node:fs/promises';
import {expect,test} from '../fixtures/test';
import {drawingMcp,authored,DrawingTransport} from '../utils/drawing-mcp';
import type {APIRequestContext,Page} from '@playwright/test';
import {viewerActions} from '../utils/viewer-contract';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:20000});
test.skip(process.env['EB_MAPGET_MCP_LOCAL']!=='1','Requires real native HTTP MCP and browser relay.');

let operationCoverage:Set<string>;
/** Attach protocol operation coverage for each browser/adapter, including failed runs. */
async function setup(page:Page,request:APIRequestContext,transport:DrawingTransport){const m=await drawingMcp(page,request,transport);operationCoverage=m.calls;return m;}
test.afterEach(async({},info)=>{
    const path=info.outputPath('drawing-mcp-operations.json');
    await writeFile(path,JSON.stringify({browser:info.project.name||'chromium',transport:info.titlePath.includes('document')?'document':'remote',status:info.status,operations:[...(operationCoverage??[])]}));
    await info.attach('drawing-mcp-operations',{path,contentType:'application/json'});
});

for(const transport of ['remote','document'] as DrawingTransport[])test.describe(transport,()=>{
    test('discovers every drawing tool and controls independent documents, saving, history and reload',async({page,request})=>{
        const m=await setup(page,request,transport);
        const listed=await m.client.rpc('tools/list');
        const expected=Object.keys(viewerActions).filter(n=>n.startsWith('viewer_drawing_')).sort();
        expect(listed.message.result.tools.map((t:any)=>t.name).filter((n:string)=>n.startsWith('viewer_drawing_')).sort()).toEqual(expected);
        expect(await page.evaluate(()=>Object.keys((window as any).drawingMcpTools).filter(n=>n.startsWith('viewer_drawing_')).sort())).toEqual(expected);
        const initial=await m.call('state');expect(initial.active).toBe(false);expect(initial.activeTarget).toBeNull();
        await m.workspace('new');
        expect(await m.call('state')).toMatchObject({visible:true,active:false,trayVisible:true});
        await m.workspace('close');
        expect(await m.call('state')).toMatchObject({visible:false,active:false,trayVisible:false,activeTarget:null});
        expect(await m.call('list')).toMatchObject({activeId:'',activeTarget:null,total:0});
        const first=(await m.workspace('new',{name:'First 🌍'})).activeId;
        const stale=await m.target();
        await m.edit(first,[{type:'insert',feature:authored('point',[[11,48,3]],{name:'One'})}]);
        expect((await m.call('state')).undo).toBe(true);
        await m.failure('workspace',{action:'save',target:stale},'stale_revision');
        await m.failure('workspace',{action:'close',target:await m.target()},'unsaved_document');
        expect((await m.call('list')).activeId).toBe(first);
        for(const direction of ['undo','redo']){await m.call('history',{mapId:first,revision:(await m.target()).revision,direction});expect((await m.call('objects',{mapId:first})).total).toBe(direction==='undo'?0:1);}
        await m.workspace('rename',{name:'Renamed'});expect((await m.call('list')).documents[0].name).toBe('Renamed');
        await m.workspace('save');
        await m.workspace('close');expect((await m.call('state')).trayVisible).toBe(false);
        const second=(await m.workspace('new',{name:'Second'})).activeId;expect(second).not.toBe(first);
        await m.edit(second,[{type:'insert',feature:authored('point',[[12,49]])}]);
        await m.failure('workspace',{action:'select',target:await m.target(),mapId:first},'unsaved_document');
        await m.workspace('save');
        await m.workspace('select',{mapId:first});
        expect((await m.call('list')).documents.find((d:any)=>d.mapId===second)).toMatchObject({saved:true,dirty:false});
        expect((await m.call('state')).undo).toBe(false);
        const one=(await m.call('objects',{mapId:first})).rows[0].id;
        await m.edit(first,[{type:'set',id:one,path:'/properties/name',value:'Discard me'}]);
        await m.workspace('discard');expect(await m.read(first)).not.toContain('Discard me');
        await m.workspace('open',{mapId:second});await m.workspace('save');
        await m.reload();expect((await m.call('list')).documents).toHaveLength(2);
        expect(await m.call('state')).toMatchObject({visible:false,active:false,trayVisible:false,activeTarget:null});
        await m.workspace('open',{mapId:first});
        const before=(await m.call('list')).activeTarget;
        const secondObject=(await m.call('objects',{mapId:second})).rows[0].id;
        await m.edit(second,[{type:'set',id:secondObject,path:'/properties/name',value:'Background saved'}]);
        expect((await m.call('list')).activeTarget).toEqual(before);
        expect((await m.call('list',{offset:1,count:1})).documents).toHaveLength(1);
        await m.call('workspace',{action:'delete',target:await m.target(second)});
        await m.workspace('delete');expect((await m.call('list')).total).toBe(0);
        await m.reload();expect((await m.call('list')).total).toBe(0);
    });

    test('imports both formats, pages exact Unicode, exports geodesics, and handles transfer failures',async({page,request})=>{
        const m=await setup(page,request,transport);
        const coordinates=await m.transfer('11 48 123 Test café\n11.001\t48.001\tSecond',{kind:'coordinates',name:'Points.txt'});
        const source=JSON.parse(await m.read(coordinates.mapId));expect(source.features).toHaveLength(2);
        expect(source.features[0].geometry.coordinates).toEqual([11,48,1.23]);
        expect((await m.call('list')).documents[0].name).toBe('Points.geojson');
        const text='{"type":"Feature","id":18446744073709551615,"geometry":{"type":"Point","coordinates":[11,48,0]},"properties":{"name":"🌍 über","long":"'+('abc'.repeat(8000))+'"}}';
        const imported=await m.transfer(text,{name:'Exact'});const exact=await m.read(imported.mapId,{length:701});
        expect(exact).toContain('18446744073709551615');expect(exact).toContain('🌍 über');
        const offset=exact.indexOf('🌍');
        expect((await m.call('read',{mapId:imported.mapId,offset,length:1})).text).toBe('🌍');
        await m.failure('read',{mapId:imported.mapId,offset:offset+1},'invalid_offset');
        const {transferId}=await m.call('transfer',{action:'begin',total:3});
        await m.failure('transfer',{action:'commit',transferId},'incomplete_transfer');
        await m.failure('transfer',{action:'append',transferId,offset:1,text:'abc'},'invalid_chunk');
        if(transport==='document')await m.failure('transfer',{action:'append',transferId,offset:0,text:'\ud800'},'invalid_chunk');
        else {const malformed=await m.client.rpc('tools/call',{name:'viewer_drawing_transfer',arguments:{action:'append',transferId,offset:0,text:'\ud800'}});expect(malformed.response.status()).toBe(400);}
        await m.call('transfer',{action:'append',transferId,offset:0,text:'bad'});
        await m.failure('transfer',{action:'commit',transferId});
        expect((await m.call('transfer',{action:'cancel',transferId})).outcome).toBe('not_applied');
        await m.failure('transfer',{action:'status',transferId},'missing_transfer');
        const slots=[];for(let i=0;i<4;i++)slots.push((await m.call('transfer',{action:'begin',total:0})).transferId);
        await m.failure('transfer',{action:'begin',total:0},'transfer_limit');
        for(const id of slots)await m.call('transfer',{action:'cancel',transferId:id});
        const line=(await m.workspace('new')).activeId;
        await m.edit(line,[{type:'insert',feature:authored('polyline',[[0,45,10],[2,46,200]],{}, {measurements:{distances:true}})}]);
        const compact=await m.read(line),full=JSON.parse(await m.read(line,{completeGeometry:true,length:1000}));
        expect(JSON.parse(compact).features[0].geometry).toBeNull();
        expect(full.features[0].geometry.coordinates.length).toBeGreaterThan(2);expect(await m.read(line)).toBe(compact);
        const roundtrip=await m.transfer(JSON.stringify(full),{name:'Round trip'});
        expect(JSON.parse(await m.read(roundtrip.mapId)).features[0].geometry).toBeNull();
        expect(JSON.parse(await m.read(roundtrip.mapId)).features[0]['erdblick:drawing'].points).toEqual(JSON.parse(compact).features[0]['erdblick:drawing'].points);
        const multipart={type:'FeatureCollection',features:[
            {type:'Feature',properties:{},geometry:{type:'MultiPoint',coordinates:[[11,48,1],[11.001,48,2]]}},
            {type:'Feature',properties:{},geometry:{type:'MultiLineString',coordinates:[[[11,48,1],[11.001,48,2]],[[11,48.001,3],[11.001,48.001,4]]]}},
            {type:'Feature',properties:{},geometry:{type:'MultiPolygon',coordinates:[[[[11,48,1],[11.001,48,2],[11.001,48.001,3],[11,48,1]]]]}},
            {type:'Feature',properties:{},geometry:{type:'GeometryCollection',geometries:[{type:'Point',coordinates:[11,48,1]},{type:'LineString',coordinates:[[11,48,1],[11.001,48,2]]}]}}
        ]};
        const mixed=(await m.transfer(JSON.stringify(multipart),{name:'Multipart'})).mapId;
        for(const row of (await m.call('objects',{mapId:mixed})).rows){const branch=await m.call('branch',{mapId:mixed,objectId:row.id,revision:(await m.target(mixed)).revision,controls:true,count:1});expect(branch.branch.entries).toHaveLength(1);}
        const row=(await m.call('objects',{mapId:line})).rows[0];
        await m.failure('read',{mapId:line,objectId:row.id,completeGeometry:true},'document_required');
        await m.failure('read',{mapId:line,revision:0},'stale_revision');
        await m.failure('transfer',{action:'begin',kind:'coordinates',mapId:line,total:0},'new_document_required');
        const replacement=JSON.stringify({type:'FeatureCollection',features:[authored('point',[[1,2,3]])]});
        await m.transfer(replacement,{...await m.target(),destination:'accepted'});
        expect(JSON.parse(await m.read(line)).features[0]['erdblick:drawing'].kind).toBe('point');
    });

    test('edits every native operation, all shape families and physical versus ground metrics atomically',async({page,request})=>{
        const m=await setup(page,request,transport),mapId=(await m.workspace('new')).activeId;
        const shapes=[authored('point',[[11,48,5]]),authored('polyline',[[11,48,0],[11.001,48,100]]),authored('polygon',[[11,48,0],[11.001,48,10],[11.001,48.001,30]]),authored('ellipse',[[11,48,10],[11.001,48.001,10]]),authored('annotation',[[11,48,5]],{},{text:'Text'}),{type:'Feature',geometry:{type:'LineString',coordinates:[[11,48,1],[11.001,48,2],[11.002,48,3]]},properties:{name:'Imported'}}];
        await m.edit(mapId,shapes.map(feature=>({type:'insert',feature})));
        const rows=(await m.call('objects',{mapId})).rows;expect(rows).toHaveLength(6);
        expect((await m.call('objects',{mapId,count:2})).nextOffset).toBe(2);
        for(const row of rows){
            const branch=(await m.call('branch',{mapId,objectId:row.id,revision:(await m.target()).revision,controls:true})).branch;expect(branch.entries.length).toBeGreaterThan(0);
            const field=branch.entries.flatMap((entry:any)=>entry.fields)[0];
            await m.edit(mapId,[{type:'setExact',id:row.id,path:field.path,text:'['+field.values.slice(0,2).join(',')+',25]'}]);
            if(row.kind==='annotation')await m.edit(mapId,[{type:'setExact',id:row.id,path:branch.entries.find((r:any)=>r.kind==='annotation').path,text:JSON.stringify('Edited label')}]);
        }
        const id=rows[1].id;
        await m.edit(mapId,[{type:'set',id,path:'/properties/name',value:'Line renamed'},{type:'setExact',id,path:'/properties/exact',text:'9223372036854775807'},{type:'visibility',id,visible:false}]);
        expect(JSON.stringify(await m.call('branch',{mapId,objectId:id,revision:(await m.target()).revision,path:'/properties'}))).toContain('9223372036854775807');
        expect((await m.call('objects',{mapId})).rows[1]).toMatchObject({description:'Line renamed',visible:false});
        await m.edit(mapId,[{type:'visibility',id,visible:true},{type:'remove',id,path:'/properties/exact'},{type:'height',id,meters:20}]);
        await m.edit(mapId,[{type:'curve',id,index:0,enabled:true},{type:'curve',id:rows[2].id,index:2,enabled:true}]);
        let controls=(await m.call('branch',{mapId,objectId:id,revision:(await m.target()).revision,controls:true})).branch;
        const curve=controls.entries.find((r:any)=>r.curve?.enabled);expect(curve.fields).toHaveLength(2);
        await m.edit(mapId,[{type:'setExact',id,path:curve.fields[0].path,text:'[11.0002,48.0001,75]'}]);
        await m.edit(mapId,[{type:'curve',id,index:0,enabled:false}]);
        await m.edit(mapId,[{type:'insertVertex',id,path:'/erdblick:drawing/points',index:0,value:[11.0005,48,50]}]);
        await m.edit(mapId,[{type:'deleteVertex',id,path:'/erdblick:drawing/points',index:1}]);
        await m.edit(mapId,[{type:'author',id,value:{points:[[11,48,0],[11.001,48,100]],curves:{},measurements:{enabled:true,distances:true,angles:true,ticks:true,intervalMeters:10,marker:'tick'}}}]);
        const ground=JSON.parse(await m.read(mapId,{objectId:id,measurementBasis:'ground'})),physical=JSON.parse(await m.read(mapId,{objectId:id,measurementBasis:'physical'}));
        expect(physical.metrics.lengthMeters).toBeGreaterThan(ground.metrics.lengthMeters);
        const before=await m.read(mapId),revision=(await m.target()).revision;
        await m.failure('edit',{mapId,revision,operations:[{type:'set',id,path:'/properties/name',value:'Must roll back'},{type:'delete',id:'missing'}]});
        expect(await m.read(mapId)).toBe(before);
        await m.failure('edit',{mapId,revision:revision-1,operations:[{type:'delete',id}]},'stale_revision');
        await m.edit(mapId,[{type:'convert',id}]);expect(JSON.parse(await m.read(mapId,{objectId:id})).feature.geometry.type).toBe('LineString');
        await m.edit(mapId,[{type:'delete',id}]);expect((await m.call('objects',{mapId})).total).toBe(5);
        const stroke=Array.from({length:100},(_,i)=>[11+i*.00001,48+Math.sin(i)*.000001,10]);
        await m.edit(mapId,[{type:'insert',strokeToleranceMeters:1,feature:authored('polyline',stroke,{name:'Pen'})}]);
        const pen=(await m.call('objects',{mapId})).rows.at(-1);
        expect(JSON.parse(await m.read(mapId,{objectId:pen.id})).feature['erdblick:drawing'].points.length).toBeLessThan(20);
        expect([...m.calls].filter(k=>k.startsWith('edit:')).map(k=>k.slice(5)).sort()).toEqual(['author','convert','curve','delete','deleteVertex','height','insert','insertVertex','remove','set','setExact','visibility'].sort());
    });

    test('drives all placement modes, preview, curves, continuation, recovery and measurement defaults',async({page,request})=>{
        const m=await setup(page,request,transport);await m.workspace('new');
        expect((await m.call('state')).editingPopovers).toBe(true);
        expect((await m.tool('configure',{editingPopovers:false})).editingPopovers).toBe(false);
        const viewId=(await m.call('viewer_get_controls',{targets:[{control:'app.views'}]})).values[0].value.focusedViewId;
        await m.call('viewer_set_control',{target:{control:'view.projection',viewId},value:'3d'});
        await m.tool('configure',{viewId,snap:true,color:'#123456',unit:'miles',measurements:{enabled:true,distances:true,angles:true,ticks:true,intervalMeters:50,marker:'tick'}});
        const start=await m.tool('start',{mode:'polyline',viewId});expect(start).toMatchObject({active:true,snap:true,measurementBasis:'physical'});
        await m.failure('tool',{action:'point',target:await m.target(),position:[11,48,42],unit:'meters'});
        const oldTarget=await m.target();
        const first=await m.tool('point',{position:[11,48,42]});expect(first).toMatchObject({pointCount:1,pendingObject:true});
        await m.failure('tool',{action:'clear',target:oldTarget},'stale_revision');
        await m.tool('preview',{position:[11.001,48.001,50],shift:true});
        await m.tool('finish');expect((await m.call('state')).active).toBe(false);
        await m.failure('tool',{action:'point',target:await m.target(),position:[11,48]});
        await m.reload();
        expect((await m.call('state')).pendingObject).toBe(true);
        await m.failure('tool',{action:'start',mode:'polygon',viewId},'unfinished_object');
        expect(await m.call('state')).toMatchObject({pendingObject:true,active:false});
        await expect(page.getByRole('dialog',{name:'Unfinished drawing'})).toHaveCount(0);
        await m.tool('start',{mode:'polyline',viewId});expect((await m.call('state')).pointCount).toBe(1);
        await m.tool('point',{position:[11.001,48,100]});
        expect((await m.tool('bend',{segment:0})).canContinue).toBe(true);
        await m.tool('continue');expect((await m.call('state')).interaction).toBe('draw');
        await m.tool('point',{position:[11.002,48.001,50]});
        await m.tool('backspace');expect((await m.call('state')).pointCount).toBe(2);
        await m.tool('finish');await m.tool('new');expect((await m.call('state')).pointCount).toBe(0);
        await m.tool('point',{position:[11,48]});await m.tool('clear');expect((await m.call('state')).pointCount).toBe(0);
        for(const mode of ['point','polygon','ellipse','annotation','distance','area','angle','pen']){
            await m.tool('start',{mode,viewId});
            if(mode==='pen'){await m.tool('finish');continue;}
            const positions=mode==='point'||mode==='annotation'?[[11,48,10]]:mode==='ellipse'||mode==='distance'?[[11,48,10],[11.001,48.001,20]]:[[11,48,10],[11.001,48,20],[11.001,48.001,30]];
            for(const position of positions)await m.tool('point',{position,...(mode==='annotation'?{annotation:'MCP 🌍 label'}:{})});
            await m.tool('finish');
        }
        await m.tool('start',{mode:'select'});expect((await m.call('state')).active).toBe(false);
        await m.tool('done');
        const mapId=(await m.target()).mapId,object=(await m.call('objects',{mapId})).rows.find((r:any)=>r.kind==='polyline');
        await m.call('presentation',{action:'select',viewId,mapId,objectId:object.id,revision:(await m.target()).revision});
        await m.tool('configure',{measurementScope:'current',measurementTarget:{mapId,objectId:object.id,revision:(await m.target()).revision},measurements:{enabled:false}});
        expect(JSON.parse(await m.read(mapId,{objectId:object.id})).feature['erdblick:drawing'].measurements.enabled).toBe(false);
        await m.call('viewer_set_control',{target:{control:'view.projection',viewId},value:'2d'});
        expect((await m.call('state')).measurementBasis).toBe('ground');
        expect(JSON.parse(await m.read(mapId,{objectId:object.id,viewId,measurementBasis:'both'})).metricsByBasis.physical).toBeDefined();
        await m.workspace('save');await m.reload();expect((await m.call('state')).measurementDefaults.enabled).toBe(false);expect((await m.call('state')).snap).toBe(true);
        expect((await m.call('state')).editingPopovers).toBe(false);
        await m.call('tool',{action:'configure',editingPopovers:true});
        expect((await m.call('state')).editingPopovers).toBe(true);
        expect([...m.calls].filter(k=>k.startsWith('mode:')).map(k=>k.slice(5)).sort()).toEqual(['select','polyline','point','polygon','ellipse','annotation','distance','area','angle','pen'].sort());
    });

    test('replaces the single helper across control types and manages tray presentation',async({page,request})=>{
        const m=await setup(page,request,transport),mapId=(await m.workspace('new')).activeId,viewId='0';
        await m.edit(mapId,[{type:'insert',feature:authored('polyline',[[11,48,0],[11.001,48,50]],{}, {curves:{0:[[11.0002,48.0002,10],[11.0008,48.0002,40]]}})},{type:'insert',feature:authored('annotation',[[11,48,0]],{},{text:'Label'})}]);
        const rows=(await m.call('objects',{mapId})).rows;let revision=(await m.target()).revision;
        await m.call('presentation',{action:'fit',viewId,mapId,objectId:rows[0].id,revision});
        await expect.poll(async()=>(await m.call('viewer_get_controls',{targets:[{control:'view.camera',viewId}]})).values[0].value.destination.lon).toBeCloseTo(11.0005,3);
        const line=(await m.call('branch',{mapId,objectId:rows[0].id,revision,controls:true})).branch;
        const label=(await m.call('branch',{mapId,objectId:rows[1].id,revision,controls:true})).branch;
        const native=[line.entries.find((r:any)=>r.kind==='vertex').targets[0],...line.entries.find((r:any)=>r.curve?.enabled).targets];
        const targets=[...native.map((h:any)=>({mapId,objectId:rows[0].id,kind:h.kind,path:h.path})),{mapId,objectId:rows[1].id,...label.entries.find((r:any)=>r.kind==='annotation').targets[0]}].map(({mapId,objectId,kind,path})=>({mapId,objectId,kind,path}));
        for(const target of targets){await m.call('presentation',{action:'select',viewId,revision,target});await expect(page.getByTestId('drawing-helper')).toHaveCount(1);}
        let selection=await m.call('presentation',{action:'read',viewId});expect(selection.selection).toMatchObject(targets.at(-1)!);
        await m.call('presentation',{action:'edit',viewId});await expect(page.getByTestId('drawing-helper')).toHaveCount(1);
        await m.call('presentation',{action:'dismiss',viewId});
        await m.call('presentation',{action:'edit',viewId,revision,target:targets[0]});
        await expect(page.getByLabel('Longitude (°)',{exact:true}).first()).toBeVisible();
        for(const action of ['reset','apply']){
            const snapshot=await m.call('viewer_take_snapshot',{limit:300});
            const field=snapshot.elements.find((e:any)=>e.tag==='input'&&e.name==='Longitude (°)');expect(field).toBeDefined();
            await m.call('viewer_fill',{uid:field.uid,value:'11.00005'});expect((await m.call('state')).pendingFields).toBe(true);
            await m.failure('edit',{mapId,revision,operations:[{type:'visibility',id:rows[0].id,visible:false}]});
            await m.call('presentation',{action,viewId,mapId,revision});expect((await m.call('state')).pendingFields).toBe(false);
            revision=(await m.target()).revision;
        }
        await m.call('presentation',{action:'dismiss',viewId});selection=await m.call('presentation',{action:'read',viewId});expect(selection.helperOpen).toBe(false);
        await m.call('presentation',{action:'select',viewId,revision,target:targets[0]});
        for(const action of ['highlight','fit'])await m.call('presentation',{action,viewId,mapId,objectId:rows[0].id,revision});
        await m.call('presentation',{action:'unhighlight',viewId});
        for(const action of ['collapse','show']){
            await m.call('presentation',{action,viewId});
            expect(await m.call('state')).toMatchObject({trayVisible:true,trayCollapsed:action==='collapse'});
            await expect(page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit')).toBeVisible();
        }
        for(const action of ['apply','reset'])await m.call('presentation',{action,viewId,mapId,revision});
        await m.call('presentation',{action:'clear',viewId});expect((await m.call('presentation',{action:'read',viewId})).selection).toBeNull();
        await m.failure('presentation',{action:'select',viewId,revision:revision-1,target:targets[0]},'stale_revision');
        await m.failure('presentation',{action:'select',viewId:'missing',revision,target:targets[0]},'missing_target');
    });

    test('opens and formats the source editor, preserves invalid drafts and guards stale replacements',async({page,request})=>{
        const m=await setup(page,request,transport),mapId=(await m.workspace('new')).activeId;
        await m.call('editor',{action:'open',target:await m.target()});await expect(page.getByTestId('drawing-format')).toBeVisible();
        const text='{"type":"FeatureCollection","features":[{"type":"Feature","id":18446744073709551615,"geometry":{"type":"Point","coordinates":[11,48,9]},"properties":{"name":"🌍"}}]}';
        await m.transfer(text,{...await m.target(),destination:'draft'});
        const raw=await m.call('editor',{action:'read',target:await m.target()});expect(raw.text).toContain('18446744073709551615');
        await m.failure('editor',{action:'format',target:await m.target(),offset:1},'invalid_offset');
        expect((await m.call('editor',{action:'read',target:await m.target()})).text).toBe(raw.text);
        const formatted=await m.call('editor',{action:'format',target:await m.target()});expect(formatted.text).toContain('\n');expect(formatted.text).toContain('18446744073709551615');expect(formatted.error).toBe('');
        await m.workspace('save');const accepted=await m.read(mapId),stale=await m.target();
        const broken=await m.transfer('{"type": invalid 🌍',{...await m.target(),destination:'draft'});expect(broken.error).toBeTruthy();
        expect(await m.read(mapId)).toBe(accepted);
        const invalid=await m.call('editor',{action:'read',target:await m.target()});expect(invalid.text).toBe('{"type": invalid 🌍');expect(invalid.error).toBeTruthy();
        await m.failure('editor',{action:'format',target:await m.target()});
        await m.failure('workspace',{action:'new',target:await m.target()});expect((await m.call('list')).total).toBe(1);
        await m.failure('editor',{action:'read',target:stale},'stale_revision');
        await m.reload();expect((await m.call('editor',{action:'read',target:await m.target()})).text).toBe(invalid.text);
        await m.transfer(text,{...await m.target(),destination:'draft'});expect((await m.call('editor',{action:'read',target:await m.target()})).error).toBe('');
        const undone=await m.failure('history',{mapId,revision:(await m.target()).revision,direction:'undo'},'invalid_draft');expect(undone.outcome).toBe('applied');
        await m.call('history',{mapId,revision:(await m.target()).revision,direction:'redo'});
        await m.call('editor',{action:'convert',target:await m.target()});
        await m.call('editor',{action:'close',target:await m.target(),decision:'keep'});
        await m.workspace('save');await m.workspace('close');await m.workspace('open',{mapId});
        const begun=await m.call('transfer',{action:'begin',...await m.target(),total:text.length});
        await m.call('transfer',{action:'append',transferId:begun.transferId,offset:0,text});
        const id=(await m.call('objects',{mapId})).rows[0].id;
        await m.edit(mapId,[{type:'set',id,path:'/properties/name',value:'Newer'}]);
        await m.failure('transfer',{action:'commit',transferId:begun.transferId},'stale_revision');
        await m.call('transfer',{action:'cancel',transferId:begun.transferId});
    });
    test('resolves rendered XYZ snapping and controls local visibility, default style and map scale through MCP',async({page,request})=>{
        const m=await setup(page,request,transport),viewId='0';
        const text=JSON.stringify({type:'Feature',properties:{name:'Vertical profile'},geometry:{type:'LineString',coordinates:[[11,48,10],[11.0005,48,70],[11.001,48,20]]}});
        const source=(await m.transfer(text,{name:'Snap source'})).mapId;
        await m.workspace('new');
        await m.call('viewer_set_control',{target:{control:'view.projection',viewId},value:'3d'});
        const object=(await m.call('objects',{mapId:source})).rows[0];
        await m.call('presentation',{action:'fit',viewId,mapId:source,objectId:object.id});
        await m.tool('start',{mode:'point',viewId,snap:true});
        let resolved:any;
        await expect.poll(async()=>{resolved=await m.tool('resolve',{position:[11.00025,48,40]});return resolved.resolvedPosition?.[2];}).toBeCloseTo(40,1);
        expect(resolved.snapTarget).toMatch(/Line|Vertex/);
        await m.tool('point',{position:resolved.resolvedPosition});
        const mapId=(await m.target()).mapId;
        const placed=JSON.parse(await m.read(mapId));expect(placed.features[0]['erdblick:drawing'].points[0][2]).toBeCloseTo(40,1);
        await m.tool('new');await m.tool('configure',{snap:false});
        const fixed=await m.tool('resolve',{position:[11.00025,48,40]});expect(fixed.resolvedPosition[2]).toBe(0);
        expect((await m.tool('resolve',{position:[-100,-60,0]})).resolvedPosition).toBeNull();
        await m.tool('done');
        const pointId=(await m.call('objects',{mapId})).rows[0].id;
        await m.call('presentation',{action:'edit',viewId,revision:(await m.target()).revision,target:{mapId,objectId:pointId,kind:'vertex',path:'/erdblick:drawing/points/0'}});
        await m.tool('configure',{snap:false});
        expect((await m.tool('resolve',{position:[11.0003,48,40]})).resolvedPosition[2]).toBeCloseTo(40,1);
        await m.call('viewer_set_control',{target:{control:'view.projection',viewId},value:'2d'});
        const groundEdit=await m.tool('resolve',{position:[11.0003,48,0]});expect(groundEdit.resolvedPosition[2]).toBeCloseTo(40,1);
        await m.edit(mapId,[{type:'setExact',id:pointId,path:'/erdblick:drawing/points/0',text:JSON.stringify(groundEdit.resolvedPosition)}]);
        await m.tool('done');await m.workspace('save');
        const target={control:'view.layer',viewId,mapId:source,layerId:'Drawing'};
        const current=(await m.call('viewer_get_controls',{targets:[target]})).values[0].value;
        await m.call('viewer_set_control',{target,value:{...current,visible:false}});
        expect((await m.call('viewer_get_controls',{targets:[target]})).values[0].value.visible).toBe(false);
        await m.call('viewer_set_control',{target,value:{...current,visible:true}});
        const options=await m.call('viewer_list_style_options',{viewId,mapId:source,layerId:'Drawing'});
        const color=options.items.find((item:any)=>item.name==='Default');expect(color).toBeDefined();
        await m.call('viewer_set_control',{target:color.writeTarget,value:'#44aa88'});
        expect((await m.call('viewer_get_controls',{targets:[color.writeTarget]})).values[0].value).toBe('#44aa88');
        await m.call('viewer_set_control',{target:{control:'view.mapScale',viewId},value:true});
        expect((await m.call('viewer_get_controls',{targets:[{control:'view.mapScale',viewId}]})).values[0].value).toBe(true);
        await m.call('viewer_set_control',{target:{control:'view.mapScale',viewId},value:false});
    });

    test('reports failed browser persistence without losing drafts or publishing unsaved imports',async({page,request})=>{
        const m=await setup(page,request,transport),mapId=(await m.workspace('new')).activeId;
        await m.edit(mapId,[{type:'insert',feature:authored('point',[[1,2,3]])}]);
        await page.evaluate(()=>{
            const original=Storage.prototype.setItem;
            (window as any).restoreDrawingStorage=()=>{Storage.prototype.setItem=original;};
            Storage.prototype.setItem=function(key,value){if(key.startsWith('drawingDocumentData:'))throw new DOMException('Test quota exceeded','QuotaExceededError');return original.call(this,key,value);};
        });
        const before=await m.read(mapId);
        await m.failure('workspace',{action:'save',target:await m.target()},'save_failed');
        expect(await m.read(mapId)).toBe(before);expect((await m.call('list')).documents[0]).toMatchObject({saved:false,dirty:true});
        await m.failure('workspace',{action:'new',target:await m.target()});expect((await m.call('list')).total).toBe(1);
        const text=JSON.stringify(authored('point',[[4,5,6]])),{transferId}=await m.call('transfer',{action:'begin',total:text.length});
        await m.call('transfer',{action:'append',transferId,offset:0,text});
        await m.failure('transfer',{action:'commit',transferId},'storage_unavailable');expect((await m.call('list')).total).toBe(1);
        await m.call('transfer',{action:'cancel',transferId});
        await page.evaluate(()=>(window as any).restoreDrawingStorage());
        await m.workspace('save');await m.reload();expect(await m.read(mapId)).toBe(before);
    });

});
