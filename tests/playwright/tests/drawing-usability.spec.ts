import {expect,test} from '../fixtures/test';
import {navigateToStateSnapshotRoot,openMainMenu,waitForAppReady} from '../utils/ui-helpers';
import {openLocalDrawings,expectDrawingPoints,expectDrawingStroke,drawingAction as action,drawingLabelCount,readDrawingFeature,startDrawing,saveOutgoingDrawing} from '../utils/drawing-helpers';
import type {Locator, Page} from '@playwright/test';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:15000});

/** Use real placement events and wait for accepted controls before inspecting history. */
async function line(page:Page,space='2D',color?:string){
    await openLocalDrawings(page);
    if(space==='3D')await page.getByRole('button',{name:'3D',exact:true}).click();
    await startDrawing(page,true);
    if (color) await action(page,'tool',{action:'configure',color});
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    for(const [index,[x,y]] of [[.23,.57],[.36,.57],[.36,.72]].entries()){
        await page.mouse.click(bounds.x+bounds.width*x,bounds.y+bounds.height*y);
        await expectDrawingPoints(page, index+1);
    }
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    const mapId=(await action(page,'list')).activeId;
    await expect.poll(async()=>(await action(page,'objects',{mapId})).rows.length).toBe(1);
    const objectId=(await action(page,'objects',{mapId})).rows[0].id;
    await expect.poll(async()=>(await readDrawingFeature(page,mapId,objectId))['erdblick:drawing'].points.length).toBe(3);
    return {toolbar,canvas,bounds,mapId,objectId,tray:page.getByTestId('drawing-objects-tray')};
}

test('renders both segments, the angle and total after saving and switching projection', async ({page}, info) => {
    const {toolbar, mapId, objectId} = await line(page, '2D', '#ff2000');
    const points = (await readDrawingFeature(page, mapId, objectId))['erdblick:drawing'].points;
    const expectMeasuredLine = () => expect.poll(() => drawingLabelCount(page), {timeout: 15000}).toBe(4);
    await expectMeasuredLine();
    await action(page, 'workspace', {action: 'save', name: 'Measured line', target: (await action(page, 'list')).activeTarget});
    await page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit').click();
    await page.reload();
    await waitForAppReady(page);
    for (const mode of ['2D', '3D']) {
        await page.getByRole('button', {name: mode, exact: true}).click();
        await expectMeasuredLine();
        await expectDrawingStroke(page, points, info.outputPath('measured-' + mode + '.png'));
    }
});

test('undoes and redoes a finished drawing from its canvas',async({page})=>{
    const {toolbar,canvas,mapId,objectId}=await line(page);
    const points=async()=>(await readDrawingFeature(page,mapId,objectId))['erdblick:drawing'].points.length;
    await expect.poll(points).toBe(3);
    await canvas.focus();await page.keyboard.press('Control+z');await expect.poll(points).toBe(2);
    // Firefox can leave body focused after interacting with drawing controls.
    await canvas.evaluate(element=>(element as HTMLElement).blur());
    await page.keyboard.press('Control+y');await expect.poll(points).toBe(3);
    await canvas.focus();await page.keyboard.press('Control+z');await expect.poll(points).toBe(2);
    await page.keyboard.press('Control+z');await expectDrawingPoints(page, 1);
    await page.keyboard.press('Control+z');await expect(toolbar.getByRole('button',{name:'Discard current object'})).toHaveCount(0);
    await expect.poll(async()=>(await action(page,'objects',{mapId})).rows.length).toBe(0);
    await expect(page.getByText('Error: Object: record no longer exists',{exact:true})).toHaveCount(0);
    for(let i=1;i<=3;i++){
        await page.keyboard.press(i===1?'Control+Shift+z':'Control+y');
        await expectDrawingPoints(page, i);
    }
    await expect.poll(points).toBe(3);
});

test('creates independent documents while New object stays in the current document',async({page})=>{
    const f=await line(page),original=await readDrawingFeature(page,f.mapId,f.objectId);
    await startDrawing(page,false,'First drawing');const next=(await action(page,'list')).activeId;
    expect(next).not.toBe(f.mapId);
    const listing=await action(page,'list');expect(listing.documents).toHaveLength(2);
    expect(listing.documents.find((doc:any)=>doc.mapId===f.mapId)).toMatchObject({saved:true,dirty:false});
    expect(listing.documents.find((doc:any)=>doc.mapId===next)).toMatchObject({saved:false});
    await expect(f.toolbar.getByTestId('drawing-measurements-toggle')).toHaveAttribute('aria-pressed','true');
    for(let object=0;object<2;object++){
        if(object)await f.toolbar.getByRole('button',{name:'New object',exact:true}).click();
        for(const [x,y] of [[.20,.50+object*.15],[.35,.50+object*.15]])await page.mouse.click(f.bounds.x+f.bounds.width*x,f.bounds.y+f.bounds.height*y);
        await f.toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
        await expect.poll(async()=>(await action(page,'objects',{mapId:next})).rows.length).toBe(object+1);
    }
    expect((await action(page,'list')).activeId).toBe(next);
    expect(await readDrawingFeature(page,f.mapId,f.objectId)).toEqual(original);
    await f.toolbar.getByTestId('drawing-options-toggle').click();
    await page.getByRole('menuitem',{name:'New drawing / measurement',exact:true}).click();
    await saveOutgoingDrawing(page, 'Second drawing');
    await expect.poll(async()=>(await action(page,'list')).documents.length).toBe(3);
    await expect.poll(async()=>(await action(page,'list')).activeId).not.toBe(next);
});

test('matches toolbar highlights on tray actions and measurement toggles', async ({page}) => {
    const {toolbar, tray} = await line(page);
    const appearance = (button: Locator) => button.evaluate(element => {
        const {backgroundColor, color, borderRadius, width, height} = getComputedStyle(element);
        return {backgroundColor, color, borderRadius, width, height};
    });
    const tool = toolbar.getByTestId('drawing-tool-point');
    const idle = await appearance(tool);
    await tool.hover();
    const hovered = await appearance(tool);
    expect(hovered.backgroundColor).not.toBe(idle.backgroundColor);
    for (const name of ['Find drawing objects', 'Edit object in map']) {
        const button = tray.getByRole('button', {name, exact: true});
        await button.hover();
        expect(await appearance(button)).toEqual(hovered);
    }
    const ruler = tray.getByRole('button', {name: 'Hide object measurements', exact: true});
    expect(await appearance(ruler)).toEqual(await appearance(toolbar.getByTestId('drawing-measurements-toggle')));
});

test('renames in the tray and toggles only that object’s measurements with keyboard history',async({page},testInfo)=>{
    const f=await line(page);
    await f.toolbar.getByRole('button',{name:'New object',exact:true}).click();
    for(const [x,y] of [[.20,.35],[.35,.35]])await page.mouse.click(f.bounds.x+f.bounds.width*x,f.bounds.y+f.bounds.height*y);
    await f.toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await expect(f.tray.getByRole('row')).toHaveCount(2);
    const rows=f.tray.getByRole('row'),first=rows.nth(0),second=rows.nth(1);
    await first.locator('.row-main').dblclick();const name=first.getByRole('textbox',{name:'Object name',exact:true});
    // The first click also loads a helper. Let it render and run its focus callback before typing.
    await expect(page.getByTestId('drawing-helper').getByRole('textbox').first()).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(name).toBeFocused();
    await name.fill('Survey boundary');await name.press('Enter');
    await expect(first.locator('.row-main')).toHaveAccessibleName('Survey boundary');
    await page.keyboard.press('Control+z');await expect(first.locator('.row-main')).not.toHaveAccessibleName('Survey boundary');
    await page.keyboard.press('Control+y');await expect(first.locator('.row-main')).toHaveAccessibleName('Survey boundary');
    await first.locator('.row-main').focus();await page.keyboard.press('F2');await name.fill('Discard me');await name.press('Escape');
    await expect(first.locator('.row-main')).toHaveAccessibleName('Survey boundary');
    const before=await readDrawingFeature(page,f.mapId,f.objectId),defaults=(await action(page,'tool',{action:'configure'})).measurementDefaults;
    await first.getByRole('button',{name:'Hide object measurements',exact:true}).click();
    await expect(first.getByRole('button',{name:'Show object measurements',exact:true})).toHaveAttribute('aria-pressed','false');
    await expect(second.getByRole('button',{name:'Hide object measurements',exact:true})).toHaveAttribute('aria-pressed','true');
    expect((await readDrawingFeature(page,f.mapId,f.objectId)).geometry).toEqual(before.geometry);
    expect((await action(page,'tool',{action:'configure'})).measurementDefaults).toEqual(defaults);
    await page.keyboard.press('Control+z');await expect(first.getByRole('button',{name:'Hide object measurements',exact:true})).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('Control+y');await expect(first.getByRole('button',{name:'Show object measurements',exact:true})).toHaveAttribute('aria-pressed','false');
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('tray-name-measurements.png'),fullPage:true});
});

for(const space of ['2D','3D'])test(`moves ${space} helper headers without editing geometry and cancels a move with Escape`,async({page},testInfo)=>{
    const f=await line(page,space);
    await f.toolbar.getByTestId('drawing-measurements-settings').click();
    await page.getByTestId('drawing-measurements-panel').getByRole('checkbox',{name:'Angles',exact:true}).check();
    await page.keyboard.press('Escape');
    await f.tray.getByRole('button',{name:'Edit object in map',exact:true}).click();
    const helper=page.getByTestId('drawing-helper'),header=helper.getByLabel('Move editing helper', {exact:true});
    await expect(helper.getByRole('textbox',{name:'Altitude (m)',exact:true}).first()).toHaveValue(/^0(?:\.0)?$/);
    const original=await readDrawingFeature(page,f.mapId,f.objectId);
    // Hover waits for the grip to settle after the card lays out the new fields.
    const startMove = async () => {
        await header.hover({position: {x: 65, y: 12}});
        const grip = (await header.boundingBox())!;
        await page.mouse.down();
        return grip;
    };
    const grip=await startMove(),before=(await helper.boundingBox())!;
    await page.mouse.move(grip.x+150,grip.y-35,{steps:10});await page.mouse.up();
    await expect.poll(async()=>(await helper.boundingBox())!.x).toBeGreaterThan(before.x+30);
    const moved=(await helper.boundingBox())!,nextGrip=await startMove();
    await page.mouse.move(nextGrip.x+110,nextGrip.y+45,{steps:5});
    await page.keyboard.press('Escape');await page.mouse.up();await expect(helper).toBeVisible();
    await expect.poll(async()=>Math.abs((await helper.boundingBox())!.x-moved.x)).toBeLessThan(2);
    await header.focus();await page.keyboard.press('Alt+ArrowLeft');
    await expect.poll(async()=>(await helper.boundingBox())!.x).toBeLessThan(moved.x-5);
    expect(await readDrawingFeature(page,f.mapId,f.objectId)).toEqual(original);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('movable-helpers-'+space+'.png'),fullPage:true});
    const leader=page.locator('.helper-leaders polyline').first(),anchor=await leader.getAttribute('points'),placed=(await helper.boundingBox())!;
    await f.canvas.focus();await page.keyboard.press('d');await expect(leader).not.toHaveAttribute('points',anchor!);
    await expect.poll(async()=>{
        const x=Number((await leader.getAttribute('points'))!.split(' ')[0]),oldX=Number(anchor!.split(' ')[0]);
        return Math.abs((await helper.boundingBox())!.x-placed.x-(x-oldX));
    }).toBeLessThan(2);
    await helper.getByRole('button',{name:'Close helper',exact:true}).click();await expect(helper).toHaveCount(0);
    await page.mouse.move(0,0);
    await expect.poll(()=>drawingLabelCount(page)).toBe(4); // two sectors, total and the accepted angle; no placement tail in Select
    expect(await readDrawingFeature(page,f.mapId,f.objectId)).toEqual(original);
    await page.screenshot({path:testInfo.outputPath('angle-labels-'+space+'.png'),fullPage:true});
});

test('imports both file formats through one chooser and stores GeoJSON',async({page})=>{
    await navigateToStateSnapshotRoot(page);
    const menu=await openMainMenu(page,'File');
    await menu.getByRole('menuitem',{name:/Import GeoJSON \/ coordinates file$/}).click();
    await expect(page.getByRole('button',{name:'Create empty',exact:true})).toHaveCount(0);
    await page.getByLabel('Choose drawing file').setInputFiles([
        {name:'point.geojson',mimeType:'application/geo+json',buffer:Buffer.from(JSON.stringify({type:'Feature',properties:{name:'Imported point'},geometry:{type:'Point',coordinates:[1,2]}}))},
        {name:'survey.txt',mimeType:'text/plain',buffer:Buffer.from('3 4 500 Coordinate point\n')}
    ]);
    await expect.poll(async()=>(await action(page,'list')).documents.filter((doc:any)=>doc.saved).length).toBe(2);
    const docs=(await action(page,'list')).documents;
    for(const doc of docs){
        const row=(await action(page,'objects',{mapId:doc.mapId})).rows[0],feature=await readDrawingFeature(page,doc.mapId,row.id);
        expect(feature.geometry.type).toBe('Point');expect(feature.geometry.coordinates).toEqual(doc.name==='survey.geojson'?[3,4,5]:[1,2,0]);
    }
});
