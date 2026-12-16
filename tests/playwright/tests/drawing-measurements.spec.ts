import {expectDrawingPoints,startDrawing} from '../utils/drawing-helpers';
import {expect,test} from '../fixtures/test';
import {navigateToStateSnapshotRoot,waitForAppReady} from '../utils/ui-helpers';
import type {Page} from '@playwright/test';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:20000});

/** Use domain reads for assertions while exercising controls through the normal UI. */
async function action(page:Page,name:string,input:Record<string,unknown>={}):Promise<any>{
    let result:{value?:any;error?:string};
    const execute=async()=>result=await page.evaluate(async({name,input})=>{
        try{return {value:await window.ebDebug.executeAction('viewer_drawing_'+name,input)};}
        catch(error){return {error:String(error)};}
    },{name,input});
    if(['list','objects','read','branch'].includes(name))await expect.poll(async()=>{await execute();return !result.error||!/changed during read/i.test(result.error);}).toBe(true);
    else await execute();
    if(result!.error)throw new Error(result!.error);
    return result!.value;
}

/** Open a fresh drawing through the public menu with no remote datasource dependency. */
async function start(page:Page):Promise<void>{
    await page.route(/\/sources(?:\?.*)?$/,async route=>route.fulfill({response:await route.fetch(),json:[]}));
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page);
    await expect(page.getByTestId('drawing-document-title')).toHaveText('Untitled');
}

test('renames the tray title inline and prefills the first save without publishing the draft', async ({page}) => {
    await start(page);
    const tray = page.getByTestId('drawing-objects-tray');
    const title = tray.getByTestId('drawing-document-title');
    const rename = tray.getByRole('button', {name: 'Rename document'});
    const input = tray.getByRole('textbox', {name: 'Document name'});
    const toolbar = page.getByTestId('drawing-toolbar');
    const id = (await action(page, 'list')).activeId;
    await expect(toolbar).not.toContainText('Untitled');
    await rename.click();
    await expect(title).toHaveCount(0);
    await expect(input).toBeFocused();
    await input.fill('Cancelled');
    await input.press('Escape');
    await expect(title).toHaveText('Untitled');
    await expect(rename).toBeFocused();
    await rename.click();
    await input.fill('  Untitled survey  ');
    await input.press('Enter');
    await expect(title).toHaveText('Untitled survey');
    await expect(rename).toBeFocused();
    const canvas = (await page.locator('canvas').first().boundingBox())!;
    for (const x of [.15, .25]) await page.mouse.click(canvas.x + x * canvas.width, canvas.y + .5 * canvas.height);
    await expectDrawingPoints(page, 2);
    const strip = toolbar.getByRole('toolbar');
    await expect(strip.getByRole('button', {name: /\bundo\b/i})).toHaveCount(0);
    await expect(tray.getByRole('button', {name: 'Undo drawing edit'})).toBeEnabled();
    const actions = ['Undock drawing toolbar', 'Discard current object', 'Finish drawing'];
    for (const [index, label] of actions.entries())
        await expect(strip.locator('button').nth(-index - 1)).toHaveAccessibleName(label);
    await strip.getByRole('button', {name: 'Finish drawing'}).click();
    const current = async () => (await action(page, 'list')).documents.find((doc: any) => doc.mapId === id);
    expect(await current()).toMatchObject({name: 'Untitled survey', saved: false});
    await tray.getByRole('button', {name: 'Save document'}).click();
    const dialog = page.getByRole('dialog', {name: 'Save document'});
    await expect(dialog.getByLabel('Name', {exact: true})).toHaveValue('Untitled survey');
    await dialog.getByTestId('drawing-save-confirm').click();
    await expect(dialog).toBeHidden();
    await tray.getByRole('button', {name: 'Toggle Objects tray'}).click();
    await rename.click();
    await input.fill('Saved survey');
    await input.press('Tab');
    await expect(title).toHaveText('Saved survey');
    await page.reload();
    await waitForAppReady(page);
    await expect.poll(current).toMatchObject({name: 'Saved survey', saved: true});
});

test('groups projections and measurements and preserves marker spacing in kilometers', async ({page}, info) => {
    await start(page);
    const toolbar = page.getByTestId('drawing-toolbar');
    await toolbar.getByTestId('drawing-measurements-settings').click();
    const settings = page.getByTestId('drawing-measurements-panel');
    const projection = settings.getByRole('group', {name: 'Projection', exact: true});
    const quantities = settings.getByRole('group', {name: 'Measurements', exact: true});
    await expect(projection.getByRole('checkbox')).toHaveCount(2);
    await expect(quantities.getByRole('checkbox')).toHaveCount(8);
    await quantities.getByRole('checkbox', {name: 'Interval markers'}).check();
    const interval = settings.getByRole('spinbutton', {name: 'Measurement marker interval'});
    await expect(interval).toHaveValue('100');
    const units = settings.getByRole('combobox', {name: 'Drawing measurement units'});
    const marker = settings.getByRole('combobox', {name: 'Measurement marker style'});
    const order = [units, projection, quantities, interval, marker];
    const tops = await Promise.all(order.map(async control => (await control.boundingBox())!.y));
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    await units.click();
    await page.getByRole('option', {name: 'Kilometers', exact: true}).click();
    await expect(interval).toHaveValue('0.1');
    await interval.fill('0.25');
    await interval.press('Tab');
    await expect.poll(async () => (await action(page, 'tool', {action: 'configure'})).measurementDefaults.intervalMeters).toBe(250);
    await page.mouse.move(0, 0);
    await page.screenshot({path: info.outputPath('measurement-options.png')});
    await units.click();
    await page.getByRole('option', {name: 'Meters', exact: true}).click();
    await expect(interval).toHaveValue('250');
});

test('remembers measurements, keeps choices when hidden, and names the document in the tray',async({page},testInfo)=>{
    await start(page);
    const toolbar=page.getByTestId('drawing-toolbar'),toggle=toolbar.getByTestId('drawing-measurements-toggle');
    await expect(toggle).toHaveAttribute('aria-pressed','true');
    await toolbar.getByTestId('drawing-measurements-settings').click();
    const settings=page.getByTestId('drawing-measurements-panel');
    await settings.getByRole('checkbox',{name:'Angles',exact:true}).check();
    await settings.getByRole('checkbox',{name:'Interval markers',exact:true}).check();
    const interval=settings.getByRole('spinbutton',{name:'Measurement marker interval'});
    await interval.fill('10000');await interval.press('Tab');await interval.press('Escape');
    await expect(settings).toBeHidden();await expect(toolbar.getByTestId('drawing-measurements-settings')).toBeFocused();
    const canvas=page.locator('canvas').first(),box=(await canvas.boundingBox())!;
    for(const [x,y] of [[.15,.45],[.25,.45],[.25,.65]])await page.mouse.click(box.x+box.width*x,box.y+box.height*y);
    await expectDrawingPoints(page, 3);
    await page.keyboard.press('Escape');
    const documents=await action(page,'list'),mapId=documents.activeId;
    const rows=await action(page,'objects',{mapId}),id=rows.rows[0].id;
    const read=async()=>JSON.parse((await action(page,'read',{mapId,objectId:id})).text).feature;
    const original=await read();
    await toggle.click();await expect(toolbar.getByTestId('measurement-total')).toHaveCount(0);
    await expect.poll(async()=>(await read())['erdblick:drawing'].measurements.enabled).toBe(false);
    const hidden=await read();expect(hidden.geometry).toEqual(original.geometry);
    expect(hidden['erdblick:drawing'].measurements).toEqual({enabled:false});
    expect((await action(page,'tool',{action:'configure'})).measurementDefaults).toMatchObject({angles:true,ticks:true,intervalMeters:10000});
    await toggle.click();await expect(toggle).toHaveAttribute('aria-pressed','true');
    const tray=page.getByTestId('drawing-objects-tray');
    await tray.getByRole('button',{name:'Save document',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:/Save (workspace|document)/});
    await dialog.getByLabel('Name',{exact:true}).fill('Measured survey');await dialog.getByTestId('drawing-save-confirm').click();await expect(dialog).toBeHidden();
    await expect(tray.getByTestId('drawing-document-title')).toHaveText('Measured survey');
    await expect(tray.locator('.tray-target')).toHaveCount(0);
    await toolbar.getByTestId('drawing-options-toggle').click();
    const menu = page.getByTestId('drawing-options');
    await expect(menu.getByRole('menuitem')).toHaveCount(4);
    await page.keyboard.press('Escape');
    await tray.getByRole('button',{name:'Toggle Objects tray',exact:true}).click();
    await expect(tray.getByTestId('drawing-document-title')).toHaveText('Measured survey');
    await expect(tray.getByTestId('drawing-exit')).toBeVisible();
    await expect(toolbar).not.toContainText('Measured survey');
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('measurement-toolbar.png'),fullPage:true});
    await page.reload();await waitForAppReady(page);
    const configuration=await action(page,'tool',{action:'configure'});
    expect(configuration.active).toBe(false);expect(configuration.measurementDefaults).toMatchObject({enabled:true,angles:true,ticks:true,intervalMeters:10000});
    await startDrawing(page);
    await expect(toggle).toHaveAttribute('aria-pressed','true');
    await toolbar.getByTestId('drawing-tool-polygon').click();
    await expect(toggle).toHaveAttribute('aria-pressed','true');
    await toolbar.getByTestId('drawing-measurements-settings').click();
    await expect(settings.getByRole('checkbox',{name:'Area',exact:true})).toBeChecked();
    await expect(settings.getByRole('checkbox',{name:'Perimeter',exact:true})).toBeChecked();
});

test('separates selected object edits from remembered defaults and exposes explicit action scope',async({page})=>{
    await start(page);
    const toolbar=page.getByTestId('drawing-toolbar');
    const box=(await page.locator('canvas').first().boundingBox())!;
    await page.mouse.click(box.width * .15, box.y + box.height * .5);
    await page.mouse.click(box.width * .3, box.y + box.height * .5);
    await expectDrawingPoints(page, 2);
    await page.keyboard.press('Escape');
    const {activeId:mapId}=await action(page,'list');
    const rows=await action(page,'objects',{mapId}),objectId=rows.rows[0].id;
    await action(page,'tool',{action:'configure',measurements:{enabled:false},measurementScope:'defaults'});
    await page.getByTestId('drawing-objects-tray').getByRole('button',{name:'Edit object in map',exact:true}).click();
    await expect(toolbar.getByRole('toolbar')).toHaveAccessibleDescription(/Editing/);
    await expect(toolbar.getByTestId('drawing-measurements-toggle')).toHaveAttribute('aria-pressed','true');
    const current=await action(page,'objects',{mapId});
    const result=await action(page,'tool',{action:'configure',measurements:{enabled:false},measurementScope:'current',measurementTarget:{mapId,objectId,revision:current.revision}});
    expect(result.measurements.enabled).toBe(false);expect(result.measurementDefaults.enabled).toBe(false);
    await expect(toolbar.getByTestId('drawing-measurements-toggle')).toHaveAttribute('aria-pressed','false');
    await toolbar.getByTestId('drawing-tool-select').click();
    await toolbar.getByTestId('drawing-tool-polyline').click();
    await expect(toolbar.getByTestId('drawing-measurements-toggle')).toHaveAttribute('aria-pressed','false');
});
