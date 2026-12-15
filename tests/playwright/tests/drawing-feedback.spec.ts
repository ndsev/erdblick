import {expect,test} from '../fixtures/test';
import {addComparisonView,closeLayerDialog,navigateToStateSnapshotRoot,waitForAppReady} from '../utils/ui-helpers';
import {drawingAction as action,readDrawingFeature,setMapScalePreference,startDrawing} from '../utils/drawing-helpers';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:15000});

test('empty Objects tray follows the selected drawing tool', async ({page}) => {
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page);
    const toolbar = page.getByTestId('drawing-toolbar');
    const hint = page.getByTestId('drawing-objects-tray').getByRole('status');
    await toolbar.getByTestId('drawing-tool-pen').click();
    await expect(hint).toHaveText('Drag on the map to draw.');
    await toolbar.getByTestId('drawing-tool-point').click();
    await expect(hint).toHaveText('Click the map to place a point.');
    await toolbar.getByTestId('drawing-tool-polyline').click();
    await expect(hint).toHaveText('Click the map to place the first point.');
    const canvas = (await page.locator('canvas').first().boundingBox())!;
    await page.mouse.click(canvas.x + canvas.width * 0.3, canvas.y + canvas.height * 0.6);
    await expect(hint).toHaveText('Click the map to add the next point.');
});

for(const space of ['2D','3D'])test(`edits point, freehand and ellipse through the same ${space} helper and drag flow`,async({page},testInfo)=>{
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
    await navigateToStateSnapshotRoot(page);
    if(space==='3D')await page.getByRole('button',{name:'3D',exact:true}).click();
    await startDrawing(page);
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    const a={x:bounds.x+bounds.width*.23,y:bounds.y+bounds.height*.57};
    const metrics=toolbar.getByTestId('drawing-measurements-toggle');if(await metrics.getAttribute('aria-pressed')!=='true')await metrics.click();
    for(const [index,mode] of ['point','pen','ellipse'].entries()){
        const x=a.x+index*180,y=a.y-(mode==='ellipse'?100:0);
        await toolbar.getByTestId('drawing-tool-'+mode).click();
        await expect(toolbar.getByTestId('drawing-tool-'+mode)).toHaveAttribute('aria-pressed','true');
        if(mode==='pen'){
            await page.mouse.move(x,y);await page.mouse.down();
            for(let step=1;step<=12;step++)await page.mouse.move(x+step*8,y-Math.sin(step/3)*20);
            await page.mouse.up();
        }else{
            await page.mouse.click(x,y);if(mode==='ellipse')await page.mouse.click(x+90,y+50);
        }
        const mapId=(await action(page,'list')).activeId;
        await expect.poll(async()=>(await action(page,'objects',{mapId})).rows.length).toBe(index+1);
        const objects=await action(page,'objects',{mapId}),objectId=objects.rows.at(-1).id;
        const read=()=>readDrawingFeature(page,mapId,objectId);
        const before=(await read())['erdblick:drawing'].points[0];
        await canvas.focus();await page.keyboard.press('Enter');
        const helpers=page.getByTestId('drawing-helper');await expect(helpers).toHaveCount(1);
        await expect(helpers.getByRole('textbox',{name:'Altitude (m)',exact:true}).first()).toHaveValue(/^0(?:\.0)?$/);
        await canvas.focus();await page.keyboard.press('Escape');await expect(helpers).toHaveCount(0);
        await page.mouse.click(x,y);await expect(helpers).toHaveCount(1);
        const longitude=helpers.getByRole('textbox',{name:'Longitude (°)',exact:true}).first(),old=await longitude.inputValue();
        await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x-35,y-30,{steps:10});
        await expect(longitude).not.toHaveValue(old);
        if(mode==='ellipse')await page.screenshot({path:testInfo.outputPath('ellipse-live-measurements-'+space+'.png')});
        await page.mouse.up();
        // A release may advance the revision between bounded read chunks.
        await expect(async()=>expect((await read())['erdblick:drawing'].points[0]).not.toEqual(before)).toPass({timeout:10000});
        expect((await read())['erdblick:drawing'].points[0][2]).toBe(0);
        await expect(page.getByTestId('inspection-panel')).toHaveCount(0);
        await expect(toolbar.locator('[data-testid="measurement-total"],[data-testid="measurement-area"]')).toHaveCount(0);
    }
    expect(errors).toEqual([]);
});

test('anchors toolbar settings and persists the scale beside mirrored projection controls',async({page},testInfo)=>{
    await navigateToStateSnapshotRoot(page);
    const scale=page.getByTestId('map-scale');await expect(scale).toBeVisible();
    await setMapScalePreference(page,0,false);
    await expect(scale).toBeHidden();
    await setMapScalePreference(page,0,true);
    await expect(scale).toBeVisible();
    const control=page.getByTestId('scene-mode-toggle').first();
    const switchHeight = (await control.locator('.p-selectbutton').boundingBox())!.height;
    expect(Math.abs((await scale.boundingBox())!.height - switchHeight)).toBeLessThan(1);
    expect((await scale.boundingBox())!.x+(await scale.boundingBox())!.width).toBeLessThan((await control.boundingBox())!.x);
    await expect(page.getByRole('button',{name:'Map scale',exact:true})).toHaveCount(0);
    await page.reload();await waitForAppReady(page);await expect(scale).toBeVisible();
    await addComparisonView(page);await closeLayerDialog(page);
    const firstScale=page.getByTestId('view-ui-container-0').getByTestId('map-scale');await expect(firstScale).toBeVisible();
    const firstControl=(await page.getByTestId('view-ui-container-0').getByTestId('scene-mode-toggle').boundingBox())!;
    expect((await firstScale.boundingBox())!.x).toBeGreaterThan(firstControl.x+firstControl.width);
    await startDrawing(page);
    for(const id of ['drawing-measurements-settings','drawing-options-toggle']){
        const button=page.getByTestId(id);await button.locator('i').click();
        const panel=page.locator('.p-popover');await expect(panel).toBeInViewport({ratio:1});
        await expect.poll(async()=>{const anchor=(await button.boundingBox())!,popup=(await panel.boundingBox())!;return popup.y-anchor.y-anchor.height;}).toBeGreaterThanOrEqual(6);
        expect((await panel.boundingBox())!.y-(await button.boundingBox())!.y-(await button.boundingBox())!.height).toBeLessThanOrEqual(10);
        await page.keyboard.press('Escape');
    }
    await page.getByRole('button',{name:'Undock drawing toolbar'}).click();
    const grip=(await page.getByTestId('drawing-toolbar-grip').boundingBox())!;
    await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);await page.mouse.down();
    await page.mouse.move(grip.x+grip.width/2,850,{steps:8});await page.mouse.up();
    const settings=page.getByTestId('drawing-measurements-settings');await settings.click();
    const flipped=page.locator('.p-popover');await expect(flipped).toBeInViewport({ratio:1});
    await expect.poll(async()=>{const anchor=(await settings.boundingBox())!,popup=(await flipped.boundingBox())!;return anchor.y-popup.y-popup.height;}).toBeGreaterThanOrEqual(6);
    expect((await settings.boundingBox())!.y-(await flipped.boundingBox())!.y-(await flipped.boundingBox())!.height).toBeLessThanOrEqual(10);
    await flipped.getByRole('checkbox',{name:'Interval markers',exact:true}).check();
    await expect.poll(async()=>{const anchor=(await settings.boundingBox())!,popup=(await flipped.boundingBox())!;return Math.abs(anchor.y-popup.y-popup.height-8);}).toBeLessThan(1);
    await page.screenshot({path:testInfo.outputPath('scale-and-toolbar.png')});
});
