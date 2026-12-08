import {setMapScalePreference,startDrawing} from '../utils/drawing-helpers';
import {expect, test} from '../fixtures/test';
import {addComparisonView, closeLayerDialog, captureDocsScreenshotWithLabels, navigateToStateSnapshotRoot, openMainMenu, waitForAppReady} from '../utils/ui-helpers';
import {mcpClient} from '../utils/mcp-client';
import type {Page} from '@playwright/test';
import {createDeckMapViewport, DECK_MAP_FOV_DEGREES} from '../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:20000});
/** Read the current target before an ordinary command; stale-target cases supply their own explicit values. */
async function action(page:Page,name:string,input:Record<string,unknown>={}) {
    const outcome=await page.evaluate(async({name,input})=>{
        try {
            if(name==='workspace'&&['new','open','save','discard','close','select'].includes(String(input.action))&&!('target' in input))input.target=(await window.ebDebug.executeAction('viewer_drawing_list',{}) as any).activeTarget;
            if(name==='history'&&input.revision===undefined)input.revision=(await window.ebDebug.executeAction('viewer_drawing_objects',{mapId:input.mapId}) as any).revision;
            return {ok:true,result:await window.ebDebug.executeAction('viewer_drawing_'+name,input)};
        } catch(error) {
            // Firefox's evaluation wrapper can report a rejected read as a page error even when polling retries it.
            return {ok:false,error:error instanceof Error?error.message:String(error)};
        }
    },{name,input});
    if(!outcome.ok)throw new Error(outcome.error);
    return outcome.result as any;
}
async function start(page:Page) {
    await page.route(/\/sources(?:\?.*)?$/,async route=>route.fulfill({response:await route.fetch(),json:[]}));
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page,true);
    await expect(page.getByTestId('drawing-toolbar')).toBeVisible();
}

test('draws before naming, saves one document, restores it, drags an annotation and undoes deletion',async({page,browserName},testInfo)=>{
    const errors:string[]=[], requests:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{if(/drawing-[0-9a-f]{8}-/.test(request.url()+(request.postData()??'')))requests.push(request.url());});
    await start(page); const toolbar=page.getByTestId('drawing-toolbar');
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    const a={x:bounds.x+bounds.width*.18,y:bounds.y+bounds.height*.4}, b={x:a.x+100,y:a.y+40};
    await page.mouse.click(a.x,a.y);await expect(toolbar.getByTestId('measurement-points')).toHaveText('1 positions');
    await page.mouse.click(b.x,b.y);await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await expect(async()=>{const docs=await action(page,'list');expect(docs.documents).toHaveLength(1);expect((await action(page,'objects',{mapId:docs.documents[0].mapId})).total).toBe(1);}).toPass();
    await expect.poll(()=>page.evaluate(()=>window.ebDebug.subsetRenderPresentation().labels)).toBeGreaterThanOrEqual(1);
    await toolbar.getByTestId('drawing-tool-annotation').click();
    const label={x:a.x,y:a.y+150};await page.mouse.click(label.x,label.y);
    const annotation=page.getByTestId('drawing-annotation-popover');
    await annotation.getByRole('textbox',{name:'Annotation text',exact:true}).fill('Über <b>plain text</b>');await annotation.getByRole('button',{name:'Add annotation',exact:true}).click();
    await expect(async()=>{const docs=await action(page,'list');expect((await action(page,'objects',{mapId:docs.documents[0].mapId})).total).toBe(2);}).toPass();
    await page.getByRole('button',{name:'Save document',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'Save document',exact:true});await dialog.getByLabel('Name',{exact:true}).fill('Survey');
    await dialog.getByTestId('drawing-save-confirm').click();await expect(dialog).toBeHidden();
    let docs=(await action(page,'list')).documents;expect(docs).toHaveLength(1);expect(docs.every((doc:any)=>doc.saved&&!doc.dirty)).toBe(true);
    await page.reload();await waitForAppReady(page);await expect.poll(async()=>(await action(page,'list')).documents.length).toBe(1);docs=(await action(page,'list')).documents;
    await page.getByTestId('maps-toggle').click();
    await page.getByRole('button',{name:'Edit '+docs[0].name,exact:true}).click();
    if(await page.getByTestId('map-tree-0').isVisible())await page.getByTestId('maps-toggle').click();
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');
    await editor.getByRole('button',{name:'Open document in Objects tray',exact:true}).click();
    await editor.getByTestId('surface-close-button').click();
    const tray=page.getByTestId('drawing-objects-tray');await expect(tray).toBeVisible();
    const rows=await action(page,'objects',{mapId:docs[0].mapId});const id=rows.rows.find((row:any)=>row.description==='Über <b>plain text</b>').id;
    const row=tray.locator('.tray-row').filter({hasText:'Über <b>plain text</b>'});
    await row.getByRole('button',{name:'Edit object in map',exact:true}).click();
    const before=await action(page,'read',{mapId:docs[0].mapId,objectId:id});
    await page.mouse.move(label.x,label.y);await page.mouse.down();await page.mouse.move(label.x+45,label.y+30,{steps:8});await page.mouse.up();
    await expect(async()=>{expect(JSON.parse((await action(page,'read',{mapId:docs[0].mapId,objectId:id})).text).revision).toBeGreaterThan(JSON.parse(before.text).revision);}).toPass({timeout:10000});
    await tray.getByRole('button',{name:'Undo drawing edit',exact:true}).click();
    // Undo may replace the revision while the first read is in flight; retry that read too.
    await expect(async()=>{expect(JSON.parse((await action(page,'read',{mapId:docs[0].mapId,objectId:id})).text).feature).toEqual(JSON.parse(before.text).feature);}).toPass({timeout:10000});
    // Undo preserves the selected edit target and pointer ownership.
    await expect(toolbar.getByRole('button',{name:'Done editing',exact:true})).toBeVisible();
    await page.mouse.click(label.x,label.y);
    await page.locator('canvas').first().focus();await page.keyboard.press('Escape'); // Expose the nearby destination beneath the label helper.
    await toolbar.getByRole('button',{name:'Move selected vertex',exact:true}).click();
    await expect(toolbar).toContainText('Click the vertex destination');
    await page.mouse.click(label.x+60,label.y+25);
    await expect(async()=>{expect(JSON.parse((await action(page,'read',{mapId:docs[0].mapId,objectId:id})).text).feature.geometry).not.toEqual(JSON.parse(before.text).feature.geometry);}).toPass();
    await tray.getByRole('button',{name:'Undo drawing edit',exact:true}).click();
    await expect(async()=>{expect(JSON.parse((await action(page,'read',{mapId:docs[0].mapId,objectId:id})).text).feature).toEqual(JSON.parse(before.text).feature);}).toPass();
    // Selecting another object keeps the same document and editing session.
    await tray.getByRole('button',{name:'Edit object in map',exact:true}).first().click();
    await expect.poll(async()=>(await action(page,'list')).activeId).toBe(docs[0].mapId);
    await expect(toolbar.getByRole('button',{name:'Done editing',exact:true})).toBeVisible();
    await row.getByRole('button',{name:'Edit object in map',exact:true}).click();
    await expect.poll(async()=>(await action(page,'list')).activeId).toBe(docs[0].mapId);
    await expect(toolbar.getByRole('button',{name:'Done editing',exact:true})).toBeVisible();
    await row.getByRole('button',{name:'Delete object',exact:true}).click();await expect(row.getByRole('button',{name:'Delete object',exact:true})).toHaveCount(0);
    await expect(tray.getByRole('grid',{name:'Drawing objects'})).toBeFocused();
    await tray.getByRole('button',{name:'Undo drawing edit',exact:true}).click();await expect(row.getByRole('button',{name:'Delete object',exact:true})).toHaveCount(1);
    await tray.getByRole('button',{name:'Save document',exact:true}).click();
    await expect(dialog).toHaveCount(0);
    docs=(await action(page,'list')).documents;expect(docs).toHaveLength(1);expect((await action(page,'objects',{mapId:docs[0].mapId})).total).toBe(2);
    await page.mouse.move(0,0);
    if(browserName!=='chromium')await page.screenshot({path:testInfo.outputPath('drawing-workspace.png'),fullPage:true});
    expect(errors).toEqual([]);expect(requests).toEqual([]);
    if (browserName === 'chromium') await captureDocsScreenshotWithLabels(page, 'docs/screenshots/drawing-workspace.png', [
        {locator:toolbar.getByTestId('drawing-tool-select'),through:toolbar.getByTestId('drawing-options-toggle'),label:'Tools, measurements, snapping and color',placement:'left'},
        {locator:toolbar.getByTestId('drawing-status-document'),through:toolbar.getByTestId('drawing-save-status'),label:'Document name and save status',placement:'left'},
        {locator:page.getByTestId('drawing-objects-tray'),label:'Objects, center and undo',placement:'left'}
    ], {strict:true});
});

test('preserves polar data and renders a vertical XYZ polygon with native measurements',async({page},testInfo)=>{
    await start(page);
    const workspace=await action(page,'workspace',{action:'new'}),mapId=workspace.activeId;
    const viewId=await page.evaluate(()=>window.ebDebug.viewSettings.viewIdAt(0));
    await page.evaluate(()=>{
        window.ebDebug.viewSettings.mode2dState.next(0,false);
        window.ebDebug.setCamera(0,JSON.stringify({position:[.02*Math.PI/180,0,30000],orientation:{heading:0,pitch:-Math.PI/6,roll:0}}));
    });
    const points=await page.evaluate(()=>{
        const core=window.ebDebug.coreLib();const plane={origin:[0,0,0],u:[0,1,0],v:[1,0,0]};
        return {points:[[0,0],[5000,0],[5000,5000],[0,5000]].map(position=>JSON.parse(core.drawingPlane(JSON.stringify({action:'global',plane,position}))))};
    });
    let revision=(await action(page,'objects',{mapId})).revision;
    await action(page,'edit',{mapId,revision,operations:[{type:'insert',feature:{type:'Feature',geometry:null,properties:{color:'#c04020'},'erdblick:drawing':{version:2,kind:'polygon',...points,measurements:{area:true,perimeter:true}}}}]});
    let objects=await action(page,'objects',{mapId});const object=JSON.parse((await action(page,'read',{mapId,objectId:objects.rows[0].id})).text);
    // The free XYZ boundary uses geodesic/height interpolation, not the former Cartesian plane.
    expect(Math.abs(object.metrics.areaSquareMeters-25000000)).toBeLessThan(3);
    await action(page,'presentation',{action:'edit',viewId,mapId,objectId:object.id});
    await action(page,'presentation',{action:'dismiss',viewId}); // Keep the 3D drag target exposed.
    await expect.poll(()=>page.evaluate(()=>window.ebDebug.subsetRenderPresentation().labels)).toBeGreaterThanOrEqual(1);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('drawing-vertical-polygon.png'),fullPage:true});
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    const zoom=Math.log2(2*Math.PI*6378137/(512*(2*30000*Math.tan(DECK_MAP_FOV_DEGREES*Math.PI/360)/bounds.height)));
    const viewport=createDeckMapViewport({longitude:.02,latitude:0,zoom,pitch:60,bearing:0},bounds.width,bounds.height,false);
    const handle=viewport.project(points.points[3]);
    await page.mouse.move(bounds.x+handle[0],bounds.y+handle[1]);await page.mouse.down();
    await page.mouse.move(bounds.x+handle[0]+25,bounds.y+handle[1]-15,{steps:5});await page.mouse.up();
    await expect(async()=>{const changed=JSON.parse((await action(page,'read',{mapId,objectId:object.id})).text);expect(changed.feature['erdblick:drawing'].points[3]).not.toEqual(points.points[3]);}).toPass({timeout:10000});
    const moved=JSON.parse((await action(page,'read',{mapId,objectId:object.id})).text);
    expect(moved.metrics.areaSquareMeters).toBeGreaterThan(0);
    await action(page,'history',{mapId,direction:'undo'});
    const restored=JSON.parse((await action(page,'read',{mapId,objectId:object.id})).text);
    expect(restored.metrics.areaSquareMeters).toBeCloseTo(object.metrics.areaSquareMeters,4);
    revision=(await action(page,'objects',{mapId})).revision;
    await action(page,'edit',{mapId,revision,operations:[{type:'insert',feature:{type:'Feature',geometry:null,properties:{},'erdblick:drawing':{version:2,kind:'polyline',points:[[0,89],[90,90]],measurements:{distances:true}}}}]});
    objects=await action(page,'objects',{mapId});const polar=JSON.parse((await action(page,'read',{mapId,objectId:objects.rows[1].id})).text);
    expect(polar.feature['erdblick:drawing'].points[1][1]).toBe(90);expect(polar.metrics.lengthMeters).toBeGreaterThan(100000);
    await expect(page.getByTestId('drawing-objects-tray')).toBeVisible();
});

test('uses drawing actions through real remote MCP and the document WebMCP adapter',async({page,request})=>{
    test.skip(process.env['EB_MAPGET_MCP_LOCAL']!=='1','Requires the local native MCP fixture.');
    await page.addInitScript(()=>{const tools:Record<string,any>={};(window as any).drawingDocumentTools=tools;Object.defineProperty(document,'modelContext',{value:{registerTool:async(tool:any)=>{tools[tool.name]=tool;}}});});
    await start(page);const client=mcpClient(request),label='Drawing integration '+crypto.randomUUID();
    await page.getByTestId('viewer-action-status').click();
    await page.getByLabel('Tab label',{exact:true}).fill(label);await page.getByLabel('Tab label',{exact:true}).press('Tab');
    await expect.poll(async()=>(await client.sessions()).some(session=>session.label===label)).toBe(true);
    const clientId=(await client.sessions()).find(session=>session.label===label)!.clientId;
    await page.getByTestId('viewer-action-status').click();
    const preference=await client.call('viewer_drawing_tool',{clientId,action:'configure',measurementScope:'defaults',measurementFamily:'line',measurements:{enabled:true,angles:true}});
    expect(preference.isError).not.toBe(true);expect(preference.structuredContent.measurementDefaults).toMatchObject({enabled:true,line:{angles:true}});
    await expect.poll(()=>page.evaluate(()=>!!(window as any).drawingDocumentTools.viewer_drawing_tool)).toBe(true);
    const preferenceOff=await page.evaluate(async()=>(window as any).drawingDocumentTools.viewer_drawing_tool.execute({action:'configure',measurementScope:'defaults',measurements:{enabled:false}},{signal:new AbortController().signal}));
    expect(preferenceOff.isError).not.toBe(true);expect(preferenceOff.measurementDefaults.enabled).toBe(false);
    const created=await client.call('viewer_drawing_workspace',{clientId,action:'new',target:(await client.call('viewer_drawing_list',{clientId})).structuredContent.activeTarget});expect(created.isError).not.toBe(true);
    const mapId=created.structuredContent.activeId;
    await expect.poll(()=>page.evaluate(()=>!!(window as any).drawingDocumentTools.viewer_drawing_edit)).toBe(true);
    const objects=await client.call('viewer_drawing_objects',{clientId,mapId});
    const captured=await client.call('viewer_drawing_list',{clientId});
    const result=await page.evaluate(async({mapId,revision})=>(window as any).drawingDocumentTools.viewer_drawing_edit.execute({mapId,revision,operations:[{type:'insert',feature:{type:'Feature',geometry:{type:'Point',coordinates:[0,0]},properties:{name:'Document adapter'}}}]},{signal:new AbortController().signal}),{mapId,revision:objects.structuredContent.revision});
    expect(result.isError).not.toBe(true);
    const beforeStroke=await client.call('viewer_drawing_objects',{clientId,mapId});
    const points=Array.from({length:100},(_,i)=>[i*.00001,Math.sin(i)*.000001]);
    const stroke=await client.call('viewer_drawing_edit',{clientId,mapId,revision:beforeStroke.structuredContent.revision,operations:[{
        type:'insert',strokeToleranceMeters:1,feature:{type:'Feature',geometry:null,properties:{name:'Filtered stroke'},
            'erdblick:drawing':{version:2,kind:'polyline',points}}
    }]});
    expect(stroke.isError).not.toBe(true);
    const strokeRows=await client.call('viewer_drawing_objects',{clientId,mapId});
    const strokeId=strokeRows.structuredContent.rows.find((row:any)=>row.description==='Filtered stroke').id;
    const viewId=await page.evaluate(()=>window.ebDebug!.viewSettings.viewIdAt(0));
    const controlPage=await client.call('viewer_drawing_branch',{clientId,mapId,objectId:strokeId,revision:strokeRows.structuredContent.revision,controls:true,count:1});
    expect(controlPage.isError).not.toBe(true);expect(controlPage.structuredContent.branch.entries).toHaveLength(1);
    const target=controlPage.structuredContent.branch.entries[0].targets[0];
    const selected=await client.call('viewer_drawing_presentation',{clientId,action:'select',viewId,revision:strokeRows.structuredContent.revision,
        targets:[{mapId,objectId:strokeId,kind:target.kind,path:target.path}]});
    expect(selected.isError).not.toBe(true);expect(selected.structuredContent.targets[0]).toMatchObject({path:target.path,open:false});
    const opened=await page.evaluate(async(viewId)=>(window as any).drawingDocumentTools.viewer_drawing_presentation.execute({action:'edit',viewId},{signal:new AbortController().signal}),viewId);
    expect(opened.isError).not.toBe(true);expect(opened.targets[0].open).toBe(true);await expect(page.getByTestId('drawing-helper')).toHaveCount(1);
    const dismissed=await client.call('viewer_drawing_presentation',{clientId,action:'dismiss',viewId});expect(dismissed.isError).not.toBe(true);
    expect(dismissed.structuredContent.total).toBe(1);expect(dismissed.structuredContent.targets[0].open).toBe(false);
    const strokeRead=await client.call('viewer_drawing_read',{clientId,mapId,objectId:strokeId});
    expect(JSON.parse(strokeRead.structuredContent.text).feature['erdblick:drawing'].points.length).toBeLessThan(10);
    const read=await client.call('viewer_drawing_read',{clientId,mapId});expect(read.structuredContent.text).toContain('Document adapter');
    expect(JSON.parse(read.structuredContent.text).features[1].geometry).toBeNull();
    const exported=await client.call('viewer_drawing_read',{clientId,mapId,completeGeometry:true});
    expect(exported.isError).not.toBe(true);expect(exported.structuredContent.nextOffset).toBeNull();
    expect(JSON.parse(exported.structuredContent.text).features[1].geometry.type).toBe('LineString');
    const documentExport=await page.evaluate(async(mapId)=>(window as any).drawingDocumentTools.viewer_drawing_read.execute({mapId,completeGeometry:true},{signal:new AbortController().signal}),mapId);
    expect(documentExport.text).toBe(exported.structuredContent.text);
    expect((await client.call('viewer_drawing_read',{clientId,mapId})).structuredContent.text).toBe(read.structuredContent.text);
    const stale=await client.call('viewer_drawing_workspace',{clientId,action:'save',target:captured.structuredContent.activeTarget,name:'Stale save'});
    expect(stale.isError).toBe(true);
    const current=await client.call('viewer_drawing_list',{clientId});
    expect(current.structuredContent.documents.find((doc:any)=>doc.mapId===mapId).saved).toBe(false);
    const text=JSON.stringify({type:'Feature',id:9007199254740991,geometry:{type:'Point',coordinates:[1,2,0]},properties:{name:'Unicode 🌍\nüber'}});
    const transfer=await client.call('viewer_drawing_transfer',{clientId,action:'begin',name:'Remote Unicode',total:text.length});
    const transferId=transfer.structuredContent.transferId;
    const bad=await client.call('viewer_drawing_transfer',{clientId,action:'append',transferId,offset:1,text});expect(bad.isError).toBe(true);
    await client.call('viewer_drawing_transfer',{clientId,action:'append',transferId,offset:0,text});
    const cancelled=await client.call('viewer_drawing_transfer',{clientId,action:'cancel',transferId});expect(cancelled.structuredContent.outcome).toBe('not_applied');
    expect((await client.call('viewer_drawing_list',{clientId})).structuredContent.total).toBe(current.structuredContent.total);
    const second=await client.call('viewer_drawing_transfer',{clientId,action:'begin',name:'Remote Unicode',total:text.length});
    await client.call('viewer_drawing_transfer',{clientId,action:'append',transferId:second.structuredContent.transferId,offset:0,text});
    const imported=await client.call('viewer_drawing_transfer',{clientId,action:'commit',transferId:second.structuredContent.transferId});
    expect(imported.structuredContent.outcome).toBe('applied');
    expect((await client.call('viewer_drawing_read',{clientId,mapId:imported.structuredContent.mapId})).structuredContent.text).toBe(text);
    expect((await client.call('viewer_drawing_list',{clientId})).structuredContent.activeId).toBe(current.structuredContent.activeId);
});

test('snaps to visible line geometry without requests and updates the per-view scale', async ({page}) => {
    const requests: string[] = [];
    page.on('request', request => {if(/drawing-[0-9a-f]{8}-/.test(request.url()+(request.postData()??'')))requests.push(request.url());});
    await start(page);
    const viewId = await page.evaluate(() => window.ebDebug.viewSettings.viewIdAt(0));
    const target = await action(page,'workspace',{action:'new'}), mapId=target.activeId;
    const revision = (await action(page,'objects',{mapId})).revision;
    await action(page,'edit',{mapId,revision,operations:[{type:'insert',feature:{type:'Feature',geometry:{type:'LineString',coordinates:[[-.2,0,0],[.2,0,0]]},properties:{color:'#ff8400'}}}]});
    await expect.poll(()=>page.evaluate(()=>window.ebDebug.subsetRenderPresentation().highWaterRecords)).toBeGreaterThan(0);
    const created = await action(page,'workspace',{action:'new'});
    await action(page,'tool',{action:'start',mode:'point',viewId,snap:true,snapSegments:true,snapPoints:false,tolerance:12});
    await expect.poll(()=>page.evaluate(()=>{const queue=window.ebDebug.subsetRenderQueue();return queue.queued+queue.inFlight+queue.ready;})).toBe(0);
    await expect.poll(()=>page.evaluate(()=>window.ebDebug.subsetRenderPresentation().activeContributions)).toBeGreaterThanOrEqual(2);
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    await page.mouse.move(bounds.x+bounds.width/2+17,bounds.y+bounds.height/2+5);
    await page.mouse.click(bounds.x+bounds.width/2+17,bounds.y+bounds.height/2+5);
    await expect(page.getByTestId('measurement-points')).toHaveText('1 positions');
    const objects=await action(page,'objects',{mapId:created.activeId});
    const feature=JSON.parse((await action(page,'read',{mapId:created.activeId,objectId:objects.rows[0].id})).text).feature;
    expect(feature.geometry.coordinates[1]).toBeCloseTo(0,7);
    await setMapScalePreference(page,0,true);
    await expect(page.getByTestId('map-scale')).toBeVisible();
    await expect(page.getByTestId('map-scale')).toContainText(/m|km/);
    await action(page,'tool',{action:'configure',unit:'miles'});
    await expect(page.getByTestId('map-scale')).toContainText('mi');
    await setMapScalePreference(page,0,false);
    await expect(page.getByTestId('map-scale')).toBeHidden();expect(requests).toEqual([]);
});

/** Exercise the semantic inspector using controls; action reads only verify the resulting native data. */
test('edits a plain line through Quick, enables measurements and markers, and splits a selected curve',async({page})=>{
    await start(page);
    const toolbar=page.getByTestId('drawing-toolbar');
    await toolbar.getByTestId('drawing-tool-polyline').click();
    await toolbar.getByTestId('drawing-measurements-toggle').click();
    await expect(toolbar.getByTestId('drawing-measurements-toggle')).toHaveAttribute('aria-pressed','false');
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('0 positions');
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    await page.mouse.click(bounds.x+bounds.width*.18,bounds.y+bounds.height*.4);
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('1 positions');
    await page.mouse.click(bounds.x+bounds.width*.25,bounds.y+bounds.height*.43);
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('2 positions');
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    const tray=page.getByTestId('drawing-objects-tray');
    await tray.getByRole('button',{name:'Object properties',exact:true}).click();
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');
    const state=await action(page,'list'),mapId=state.activeId,id=state.selectedObjectId;
    const read=async()=>{let feature:any;await expect(async()=>{feature=JSON.parse((await action(page,'read',{mapId,objectId:id})).text).feature;}).toPass({timeout:10000});return feature;};
    expect((await read())['erdblick:drawing'].measurements).toMatchObject({enabled:false,distances:true});
    await editor.getByRole('textbox',{name:'Name',exact:true}).fill('Curved survey');
    await editor.getByRole('textbox',{name:'Name',exact:true}).press('Tab');
    await expect.poll(async()=>(await read()).properties.name).toBe('Curved survey');
    await editor.getByRole('checkbox',{name:'Show object measurements',exact:true}).check();
    await expect.poll(async()=>(await read())['erdblick:drawing'].measurements.enabled).toBe(true);
    await editor.getByRole('checkbox',{name:'Angles',exact:true}).check();
    await expect.poll(async()=>(await read())['erdblick:drawing'].measurements.angles).toBe(true);
    await editor.getByRole('checkbox',{name:'Interval markers',exact:true}).check();
    await editor.getByRole('combobox',{name:'Object measurement units'}).click();
    await page.getByRole('option',{name:'Miles',exact:true}).click();
    const interval=editor.getByRole('spinbutton',{name:'Interval (mi)',exact:true});
    await interval.fill('0.1');await interval.press('Tab');
    await expect.poll(async()=>(await read())['erdblick:drawing'].measurements.intervalMeters).toBeCloseTo(160.9344,4);
    await editor.getByRole('combobox',{name:'Interval marker style'}).click();await page.getByRole('option',{name:'Ticks',exact:true}).click();
    await expect.poll(async()=>(await read())['erdblick:drawing'].measurements.marker).toBe('tick');
    await editor.getByRole('textbox',{name:'Object color hex'}).fill('#2266cc');
    await editor.getByRole('button',{name:'Apply color',exact:true}).click();
    await expect.poll(async()=>(await read()).properties.color).toBe('#2266cc');
    const firstVertex=editor.locator('[data-control-path="/erdblick:drawing/points/0"]');
    const coordinate=firstVertex.getByRole('textbox',{name:'Longitude (°)',exact:true});await coordinate.focus();
    const accepted=await coordinate.inputValue();await coordinate.fill('invalid temporary input');await coordinate.press('Escape');
    await expect(coordinate).toHaveValue(accepted);await expect(coordinate).toBeFocused();
    await editor.locator('[data-control-path="segment/0"]').getByRole('button',{name:'Bend',exact:true}).click();
    await expect.poll(async()=>Object.keys((await read())['erdblick:drawing'].curves??{}).length).toBe(1);
    await firstVertex.getByRole('button',{name:'Insert after Vertex 1',exact:true}).click();
    await expect.poll(async()=>(await read())['erdblick:drawing'].points.length).toBe(3);
    expect(Object.keys((await read())['erdblick:drawing'].curves)).toHaveLength(2);
    await editor.getByRole('tab',{name:'Advanced',exact:true}).click();
    expect((await editor.locator('.cm-editor').boundingBox())!.height).toBeGreaterThan(150);
    await editor.getByRole('tab',{name:'Quick',exact:true}).click();
    await tray.getByRole('button',{name:'Undo drawing edit',exact:true}).click();
    await expect.poll(async()=>(await read())['erdblick:drawing'].points.length).toBe(2);
});

/** Projection changes keep accepted XYZ and active input; annotation cancellation is local. */
test('keeps free XYZ placement active across projection changes and cancels an empty annotation',async({page})=>{
    await start(page);const toolbar=page.getByTestId('drawing-toolbar');
    await page.getByRole('button',{name:'3D',exact:true}).click();await toolbar.getByTestId('drawing-tool-polygon').click();
    const bounds=(await page.locator('canvas').first().boundingBox())!,a={x:bounds.x+bounds.width*.2,y:bounds.y+bounds.height*.5};
    await page.mouse.click(a.x,a.y);await page.mouse.click(a.x+80,a.y);
    await toolbar.getByTestId('drawing-placement').click();
    const elevation=page.getByTestId('drawing-surface-settings').getByRole('spinbutton',{name:'Next vertex height',exact:true});
    await elevation.fill('2000');await elevation.press('Tab');await elevation.press('Escape');
    await page.mouse.click(a.x+40,a.y-60);await expect(toolbar.getByTestId('measurement-points')).toHaveText('3 positions');
    const docs=await action(page,'list');let before:any;
    await expect(async()=>{const rows=await action(page,'objects',{mapId:docs.activeId});expect(rows.total).toBe(1);before=await action(page,'read',{mapId:docs.activeId});}).toPass();
    await page.getByRole('button',{name:'2D',exact:true}).click();
    await expect(toolbar.getByRole('button',{name:'Finish drawing',exact:true})).toBeVisible();
    expect((await action(page,'read',{mapId:docs.activeId})).text).toBe(before.text);
    await toolbar.getByTestId('drawing-tool-annotation').click();await page.mouse.click(a.x,a.y+100);
    const input=page.getByTestId('drawing-annotation-popover').getByRole('textbox',{name:'Annotation text',exact:true});await expect(input).toBeFocused();
    await input.fill('Uncommitted label');await input.press('Escape');await expect(input).toHaveCount(0);
    expect((await action(page,'objects',{mapId:docs.activeId})).total).toBe(1);
});

/** A large single feature must not be fetched in full merely to inspect a selected branch. */
test('pages a large single geometry with bounded replies and exact integer property edits',async({page},testInfo)=>{
    await page.addInitScript(()=>{
        (window as any).drawingBranchBytes=[];
        const post=Worker.prototype.postMessage;
        Worker.prototype.postMessage=function(message:any,...rest:any[]){
            if(message?.operation?.type==='branch'){
                const worker=this,listener=(event:MessageEvent)=>{
                    if(event.data?.id!==message.id)return;
                    worker.removeEventListener('message',listener);
                    (window as any).drawingBranchBytes.push(new TextEncoder().encode(JSON.stringify(event.data)).length);
                };
                worker.addEventListener('message',listener);
            }
            return (post as any).apply(this,[message,...rest]);
        };
    });
    await page.route(/\/sources(?:\?.*)?$/,async route=>route.fulfill({response:await route.fetch(),json:[]}));
    await navigateToStateSnapshotRoot(page);
    const coordinates=Array.from({length:10001},(_,i)=>[i/1000000,(i%2)/1000000]);
    const text=JSON.stringify({type:'Feature',geometry:{type:'LineString',coordinates},properties:{name:'Dense path',precise:'EXACT_INTEGER'}}).replace('"EXACT_INTEGER"','9007199254740993');
    const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/Import GeoJSON \/ coordinates file$/}).click();
    await page.getByLabel('Choose drawing file').setInputFiles({name:'Dense path.geojson',mimeType:'application/geo+json',buffer:Buffer.from(text)});
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');
    await editor.getByRole('button',{name:/Dense path/}).click();
    const rows=editor.locator('.drawing-control-row');await expect(rows).toHaveCount(50);
    await editor.getByRole('button',{name:'Next controls',exact:true}).click();
    await expect(rows.first().getByRole('button',{name:'Select Vertex 51',exact:true})).toBeVisible();
    await expect(editor.getByRole('button',{name:'Select Vertex 1',exact:true})).toHaveCount(0);
    await expect(rows).toHaveCount(50);
    await editor.getByRole('button',{name:/^Properties/}).click();
    const precise=editor.getByRole('textbox',{name:'precise',exact:true});
    await expect(precise).toHaveValue('9007199254740993');
    await precise.fill('9007199254740995');await precise.press('Tab');
    const docs=await action(page,'list'),mapId=docs.activeId,id=docs.selectedObjectId;
    await expect(async()=>{const objects=await action(page,'objects',{mapId});expect((await action(page,'branch',{mapId,objectId:id,revision:objects.revision,path:'/properties/precise'})).branch.text).toBe('9007199254740995');}).toPass();
    await editor.getByRole('button',{name:'Value options for precise',exact:true}).click();
    await editor.getByRole('combobox',{name:'precise value type',exact:true}).click();await page.getByRole('option',{name:'string',exact:true}).click();
    await editor.getByRole('group',{name:'precise value options',exact:true}).getByRole('button',{name:'Apply type',exact:true}).click();
    await expect(async()=>{const objects=await action(page,'objects',{mapId});expect((await action(page,'branch',{mapId,objectId:id,revision:objects.revision,path:'/properties/precise'})).branch.text).toBe('"9007199254740995"');}).toPass();
    await editor.getByRole('button',{name:'Value options for Properties',exact:true}).click();
    await editor.getByRole('textbox',{name:'New property in Properties',exact:true}).fill('new/key');
    await editor.getByRole('group',{name:'Properties value options',exact:true}).getByRole('button',{name:'Add property',exact:true}).click();
    const property=editor.getByRole('treeitem',{name:'new/key',exact:true});await expect(property).toBeVisible();
    await property.getByRole('button',{name:'Value options for new/key',exact:true}).click();await property.getByRole('button',{name:'Remove value',exact:true}).click();
    await expect(property).toHaveCount(0);
    const replies=await page.evaluate(()=>(window as any).drawingBranchBytes as number[]);
    expect(replies.length).toBeGreaterThan(3);expect(Math.max(...replies)).toBeLessThan(65536+1024); // Native 64 KiB semantic page plus worker envelope.
    await testInfo.attach('large-feature-branch-qualification',{body:JSON.stringify({sourceBytes:Buffer.byteLength(text),maximumReplyBytes:Math.max(...replies),mountedVertices:50}),contentType:'application/json'});
});


test('automatically saves the previous drawing, keeps a flat tray and centers an imported object with Default color',async({page})=>{
    await start(page);const toolbar=page.getByTestId('drawing-toolbar'),tray=page.getByTestId('drawing-objects-tray');
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    await page.mouse.click(bounds.x+120,bounds.y+220);await page.mouse.click(bounds.x+220,bounds.y+250);
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('2 positions');
    await expect.poll(async()=>(await action(page,'list')).activeId).toMatch(/^drawing-/);
    const previous=(await action(page,'list')).activeId;
    const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/Import GeoJSON \/ coordinates file$/}).click();
    await page.getByLabel('Choose drawing file').setInputFiles({name:'Elevated.geojson',mimeType:'application/geo+json',buffer:Buffer.from(JSON.stringify({type:'Feature',properties:{name:'High point'},geometry:{type:'Point',coordinates:[1,2,50000]}}))});
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');await expect(editor).toHaveCount(1);
    await expect(editor.getByTestId('drawing-save').getByRole('button')).toBeDisabled();
    const state=await action(page,'list'),current=state.activeId;
    expect(state.documents).toHaveLength(2);expect(state.documents.find((doc:any)=>doc.mapId===previous)).toMatchObject({saved:true,dirty:false});
    expect(state.documents.find((doc:any)=>doc.mapId===previous).name).toMatch(/^Drawing \d+\.geojson$/);
    await editor.getByRole('button',{name:'Open document in Objects tray',exact:true}).click();await editor.getByTestId('surface-close-button').click();
    await expect(tray.locator('.tray-row')).toHaveCount(1);await expect(toolbar.getByTestId('drawing-status-document')).toHaveText('Elevated.geojson');
    await expect(toolbar.getByTestId('drawing-save-status')).toContainText('Saved');await expect(tray.getByRole('button',{name:'Undo drawing edit',exact:true})).toBeDisabled();
    await page.getByRole('button',{name:'3D',exact:true}).click();const camera=await page.evaluate(()=>window.ebDebug.getCamera(0));const before=await action(page,'read',{mapId:current});
    await tray.getByRole('button',{name:'Center object',exact:true}).click();await expect.poll(()=>page.evaluate(()=>window.ebDebug.getCamera(0))).not.toBe(camera);
    expect((await action(page,'read',{mapId:current})).text).toBe(before.text);
    await page.getByTestId('maps-toggle').click();const tree=page.getByTestId('map-tree-0');
    const node=tree.getByRole('treeitem').filter({has:page.getByRole('button',{name:'Edit Elevated.geojson',exact:true})}).last();
    const fallback=tree.getByTestId(`style-option-0-${current}-Drawing-Drawing-drawingColor`);
    await expect(node).toBeVisible();
    if(await node.getAttribute('aria-expanded')!=='true')await node.getByRole('button').first().click();
    await expect(fallback).toBeVisible();await expect(fallback).toHaveAttribute('aria-label','Default');
    const rows=await action(page,'objects',{mapId:current});await action(page,'edit',{mapId:current,revision:rows.revision,operations:[{type:'set',id:rows.rows[0].id,path:'/properties/color',value:'#2266cc'}]});
    await expect(fallback).toHaveCount(0);
});

test('reads independent ground and physical measurements in two views without changing XYZ source',async({page})=>{
    await start(page);const doc=await action(page,'workspace',{action:'new'}),mapId=doc.activeId;
    const rows=await action(page,'objects',{mapId});
    await action(page,'edit',{mapId,revision:rows.revision,operations:[{type:'insert',feature:{type:'Feature',geometry:null,properties:{color:'#2266cc'},'erdblick:drawing':{version:2,kind:'polyline',points:[[0,0,100],[0,0,300],[.001,0,300]],measurements:{distances:true,angles:true,ticks:true,intervalMeters:50}}}}]});
    await addComparisonView(page);await closeLayerDialog(page);
    const views=await page.evaluate(()=>{window.ebDebug.viewSettings.mode2dState.next(1,false);return [window.ebDebug.viewSettings.viewIdAt(0),window.ebDebug.viewSettings.viewIdAt(1)];});
    const objects=await action(page,'objects',{mapId}),objectId=objects.rows[0].id,before=await action(page,'read',{mapId});
    const ground=JSON.parse((await action(page,'read',{mapId,objectId,viewId:views[0]})).text),physical=JSON.parse((await action(page,'read',{mapId,objectId,viewId:views[1]})).text);
    expect(ground.measurementBasis).toBe('ground');expect(physical.measurementBasis).toBe('physical');expect(physical.metrics.lengthMeters-ground.metrics.lengthMeters).toBeGreaterThan(199.9);
    expect(ground.metrics.anglesDegrees[0]).toBeNull();expect(physical.metrics.anglesDegrees[0]).toBeCloseTo(90,2);expect(ground.feature).toEqual(physical.feature);
    await expect.poll(()=>page.evaluate(()=>window.ebDebug.subsetRenderPresentation().labels)).toBeGreaterThan(0);
    expect(await action(page,'read',{mapId})).toEqual(before);
});
