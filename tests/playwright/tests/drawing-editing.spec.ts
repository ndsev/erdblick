import {expectDrawingPoints, openDrawingEditor, resizeDrawingTray, revealDrawingTools, startDrawing} from '../utils/drawing-helpers';
import {expect, test} from '../fixtures/test';
import {navigateToStateSnapshotRoot, openMainMenu, waitForAppReady} from '../utils/ui-helpers';
import type {Page} from '@playwright/test';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:20000});

/** Observe accepted document state through the same bounded actions exposed to MCP. */
async function action(page:Page,name:string,input:Record<string,unknown>={}):Promise<any> {
    let value:any;
    await expect(async()=>{
        const result=await page.evaluate(async({name,input})=>{
            try {
                if(name==='feature') {
                    let part:any=await window.ebDebug.executeAction('viewer_drawing_read',input),text=part.text;
                    const revision=part.revision;
                    while(part.nextOffset!==null){part=await window.ebDebug.executeAction('viewer_drawing_read',{...input,revision,offset:part.nextOffset});text+=part.text;}
                    return {ok:true,value:JSON.parse(text).feature};
                }
                return {ok:true,value:await window.ebDebug.executeAction('viewer_drawing_'+name,input)};
            } catch(error){return {ok:false,error:String(error)};}
        },{name,input});
        if(!result.ok)throw new Error(result.error);
        value=result.value;
    }).toPass({timeout:10000});
    return value;
}

test('edits curves, saves the existing document and exits editing without a second naming prompt',async({page},testInfo)=>{
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page,true);
    const toolbar=page.getByTestId('drawing-toolbar'),tray=page.getByTestId('drawing-objects-tray');
    const canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    const a={x:bounds.x+bounds.width*.2,y:bounds.y+bounds.height*.6},b={x:a.x+180,y:a.y},c={x:b.x,y:b.y-160};
    for(const [i,p] of [a,b,c].entries()){await page.mouse.click(p.x,p.y);await expectDrawingPoints(page, i+1);}
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await toolbar.getByTestId('drawing-measurements-settings').click();
    await page.getByRole('checkbox',{name:'Angles',exact:true}).check();await page.keyboard.press('Escape');
    await openDrawingEditor(page);
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');

    await editor.getByTestId('drawing-save').click();
    const nameDialog=page.getByRole('dialog',{name:'Save document',exact:true});
    await nameDialog.getByLabel('Name',{exact:true}).fill('Existing survey');
    await nameDialog.getByTestId('drawing-save-confirm').click();await expect(nameDialog).toBeHidden();
    await editor.getByTestId('surface-close-button').click();await expect(editor).toHaveCount(0);
    const initial=await action(page,'list'),mapId=initial.documents[0].mapId;
    const id=(await action(page,'objects',{mapId})).rows[0].id;
    const feature=()=>action(page,'feature',{mapId,objectId:id});
    await tray.getByRole('button',{name:'Edit object in map',exact:true}).click();
    await expect(toolbar.getByRole('toolbar')).toHaveAccessibleDescription(/Editing/);
    await canvas.focus();await page.keyboard.press('Escape'); // Dismiss the aggregate helper before picking beneath it.
    await tray.getByRole('button',{name:'Toggle Objects tray'}).click();
    await page.mouse.click(a.x+35,a.y); // A line pick keeps the explicit toolbar action available.
    await expect(tray.getByRole('button',{name:'Toggle Objects tray'})).toHaveAttribute('aria-expanded','true');
    await expect(tray.locator(`[id="tray-${mapId}-${id}"]`)).toHaveAttribute('aria-selected','true');
    await canvas.focus();await page.keyboard.press('Enter');await page.keyboard.press('Escape');
    // A stationary central-diamond click starts curve editing; it must not be treated as a drag.
    await expect(async()=>{
        await page.mouse.click(a.x+90,a.y);
        await expect.poll(async()=>Object.keys((await feature())['erdblick:drawing'].curves??{}).length,{timeout:1000}).toBe(1);
    }).toPass({timeout:15000});
    await expect(toolbar.getByRole('button', {name:'Straighten segment', exact:true})).toBeVisible();
    const edgeHelper=page.getByTestId('drawing-helper');await expect(edgeHelper).toHaveCount(1);
    const helperElement=await edgeHelper.elementHandle();
    const before=(await feature())['erdblick:drawing'].curves['0'];
    await page.mouse.move(a.x+60,a.y);await page.mouse.down();
    await expect(canvas).toHaveCSS('cursor','grabbing');
    await page.mouse.move(a.x+60,a.y-50,{steps:6});await page.mouse.up();
    await expect.poll(async()=>(await feature())['erdblick:drawing'].curves['0']).not.toEqual(before);
    await expect(edgeHelper).toHaveCount(1);expect(await helperElement!.evaluate(element=>element.isConnected)).toBe(true);
    const curveAction=toolbar.getByRole('button',{name:'Straighten segment',exact:true});
    expect(await curveAction.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBe(true);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('curve-editing.png')});
    await tray.getByRole('button',{name:'Save document',exact:true}).click();
    await expect.poll(async()=>(await action(page,'list')).documents[0].dirty).toBe(false);
    await expect(page.getByRole('dialog',{name:/Save (document|workspace)/})).toHaveCount(0);
    expect((await action(page,'list')).documents).toMatchObject([{mapId,name:'Existing survey',saved:true,dirty:false}]);
    await toolbar.getByTestId('drawing-tool-select').click();
    await expect(toolbar.getByRole('button',{name:'Done editing',exact:true})).toHaveCount(0);
    await tray.getByRole('button',{name:'Toggle Objects tray',exact:true}).click();
    await expect(tray).toHaveClass(/collapsed/);
    // Pick the visible stroke between the midpoint measurement tag and the corner.
    await page.mouse.click(b.x, b.y - 44);
    await expect(tray).not.toHaveClass(/collapsed/);
    await expect(tray.locator(`[id="tray-${mapId}-${id}"]`)).toHaveAttribute('aria-selected','true');
    await expect(page.getByTestId('inspection-panel')).toHaveCount(0);
    await expect(toolbar.getByRole('button',{name:'Done editing',exact:true})).toHaveCount(0);
    await page.screenshot({path:testInfo.outputPath('angle-inside-corner.png')});
    await tray.getByRole('button',{name:'Edit object in map',exact:true}).click();
    await expect(page.getByTestId('drawing-helper')).toHaveCount(1);
    await canvas.focus();await page.keyboard.press('Escape'); // Keep editing, uncover the first vertex.
    await expect(page.getByTestId('drawing-helper')).toHaveCount(0);
    const revision=(await action(page,'objects',{mapId})).revision;
    await page.mouse.move(a.x,a.y);await page.mouse.down();await page.mouse.move(a.x-20,a.y+20,{steps:5});await page.mouse.up();
    await expect.poll(async()=>(await action(page,'objects',{mapId})).revision).toBeGreaterThan(revision);
    await page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit').click();
    const close=page.getByRole('dialog',{name:'Unsaved drawing',exact:true});await close.getByRole('button',{name:'Save',exact:true}).click();
    await expect(close).toBeHidden();await expect(page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit')).toHaveCount(0);
    await expect(page.getByRole('dialog',{name:/Save (document|workspace)/})).toHaveCount(0);
    await page.reload();await waitForAppReady(page);
    await expect.poll(async()=>(await action(page,'list')).documents).toMatchObject([{mapId,name:'Existing survey',saved:true,dirty:false}]);
    expect(errors).toEqual([]);
});

test('opens a collapsed tray and scrolls to a picked object beyond the first virtual window',async({page})=>{
    await navigateToStateSnapshotRoot(page);
    const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/Import GeoJSON \/ coordinates file$/}).click();
    const features=Array.from({length:250},(_,i)=>({type:'Feature',properties:{name:`Object ${i}`},geometry:{type:'Point',coordinates:i===249?[0,0]:[120,50]}}));
    await page.getByLabel('Choose drawing file').setInputFiles({name:'Many objects.geojson',mimeType:'application/geo+json',buffer:Buffer.from(JSON.stringify({type:'FeatureCollection',features}))});
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');await expect(editor.getByTestId('drawing-save')).toBeVisible();
    await expect(editor.getByTestId('drawing-save').getByRole('button')).toBeDisabled();
    await expect(page.getByRole('dialog',{name:'Save document',exact:true})).toHaveCount(0);
    await editor.getByRole('button',{name:'Open document in Objects tray',exact:true}).click();
    await editor.getByTestId('surface-close-button').click();
    await expect(editor).toHaveCount(0);
    const tray = page.getByTestId('drawing-objects-tray');
    const visible = tray.getByRole('row');
    await expect(visible.first()).toBeVisible();
    const initialRows = await visible.count();
    await resizeDrawingTray(page, 'sw', 260);
    await expect.poll(() => visible.count()).toBeGreaterThan(initialRows);
    await tray.getByRole('button',{name:'Toggle Objects tray'}).click();
    const mapId=(await action(page,'list')).documents[0].mapId;
    const id=(await action(page,'objects',{mapId,offset:249,count:1})).rows[0].id;
    const canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    await expect.poll(()=>page.evaluate(()=>window.ebDebug.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    await page.mouse.click(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
    const row=tray.locator(`[id="tray-${mapId}-${id}"]`);
    await expect(row).toBeVisible();await expect(row).toHaveAttribute('aria-selected','true');
    expect(await tray.getByRole('grid',{name:'Drawing objects'}).evaluate(element=>element.scrollTop)).toBeGreaterThan(8000);
    expect(await tray.getByRole('row').count()).toBeLessThan(30);
});

test('edits a segment diamond while placing and continues the same measured line with its explicit action',async({page},testInfo)=>{
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page,true);
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    const a={x:bounds.x+bounds.width*.2,y:bounds.y+bounds.height*.65},b={x:a.x+180,y:a.y};
    await page.mouse.click(a.x,a.y);await page.mouse.click(b.x,b.y);
    await expectDrawingPoints(page, 2);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('segment-diamond.png')});
    await page.mouse.click(a.x+90,a.y);
    await expect(toolbar.getByRole('button',{name:'Straighten segment',exact:true})).toBeVisible();
    await expect(toolbar.getByRole('button',{name:'Continue line',exact:true})).toBeEnabled();
    const mapId=(await action(page,'list')).activeId,id=(await action(page,'objects',{mapId})).rows[0].id;
    const feature=()=>action(page,'feature',{mapId,objectId:id});
    expect((await feature())['erdblick:drawing'].points).toHaveLength(2);
    const before=(await feature())['erdblick:drawing'].curves['0'];
    await page.mouse.move(a.x+60,a.y);await page.mouse.down();await page.mouse.move(a.x+60,a.y-55,{steps:6});await page.mouse.up();
    await expect.poll(async()=>(await feature())['erdblick:drawing'].curves['0']).not.toEqual(before);
    const controls=(await feature())['erdblick:drawing'].curves['0'];
    await toolbar.getByRole('button',{name:'Continue line',exact:true}).click();
    await expectDrawingPoints(page, 2);
    await expect(toolbar.getByRole('button',{name:'Finish drawing',exact:true})).toBeVisible();
    await page.mouse.click(b.x+120,b.y-80);
    await expect.poll(async()=>(await feature())['erdblick:drawing'].points.length).toBe(3);
    const author=(await feature())['erdblick:drawing'];expect(author.curves['0']).toEqual(controls);expect(author.measurements).toEqual({enabled:true});
    expect((await action(page,'objects',{mapId})).rows.map((row:any)=>row.id)).toEqual([id]);
    await page.keyboard.press('Escape');
});

test('adds or deletes labels from a map-anchored popover with buttons and Enter or Escape',async({page},testInfo)=>{
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page);
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    const anchor={x:bounds.x+bounds.width*.2,y:bounds.y+bounds.height*.8};
    let count=0;
    for(const choice of ['Enter','Add','Delete','Escape']){
        await toolbar.getByTestId('drawing-tool-annotation').click();await page.mouse.click(anchor.x,anchor.y);
        const popover=page.getByTestId('drawing-annotation-popover'),input=popover.getByRole('textbox',{name:'Annotation text',exact:true});
        await expect(input).toBeFocused();await expect(popover.getByRole('button',{name:'Add annotation',exact:true})).toBeDisabled();
        await expect(toolbar.getByRole('textbox',{name:'Annotation text',exact:true})).toHaveCount(0);
        const box=(await popover.boundingBox())!;expect(Math.abs(box.x-anchor.x)).toBeLessThan(320);expect(Math.abs(box.y-anchor.y)).toBeLessThan(240);
        await input.fill('Über <b>plain text</b> '+choice);
        if(choice==='Enter')await page.screenshot({path:testInfo.outputPath('annotation-popover.png')});
        if(choice==='Enter'||choice==='Escape')await input.press(choice);
        else await popover.getByRole('button',{name:choice+' annotation',exact:true}).click();
        if(choice==='Enter'||choice==='Add')++count;
        await expect(popover).toBeHidden();await expect(canvas).toBeFocused();
        const mapId=(await action(page,'list')).activeId;
        await expect.poll(async()=>(await action(page,'objects',{mapId})).total).toBe(count);
    }
    await page.setViewportSize({width:800,height:450});
    await expect(page.getByTestId('drawing-launcher')).toBeVisible();
    await revealDrawingTools(page);
    await toolbar.getByTestId('drawing-tool-annotation').click();await page.mouse.click(24,410);
    const popover=page.getByTestId('drawing-annotation-popover'),input=popover.getByRole('textbox',{name:'Annotation text',exact:true});
    await expect(input).toBeFocused();await input.fill('Keep through resize');
    await expect(popover).toBeInViewport({ratio:1});
    await page.setViewportSize({width:900,height:600});
    await expect(input).toHaveValue('Keep through resize');await expect(popover).toBeInViewport({ratio:1});
    await input.press('Escape');await expect(popover).toBeHidden();
});

test('filters a freehand stroke before storing its controls and keeps its endpoints',async({page})=>{
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page);
    const toolbar=page.getByTestId('drawing-toolbar');await toolbar.getByTestId('drawing-tool-pen').click();
    const bounds=(await page.locator('canvas').first().boundingBox())!,x=bounds.x+bounds.width*.15,y=bounds.y+bounds.height*.6;
    await page.mouse.move(x,y);await page.mouse.down();
    for(let i=1;i<=90;i++)await page.mouse.move(x+i*3,y+Math.sin(i*1.3)*.4);
    await page.mouse.move(x+273,y);await page.mouse.up();
    await expect(toolbar.getByRole('button',{name:'Finish drawing',exact:true})).toHaveCount(0);
    const mapId=(await action(page,'list')).activeId;
    await expect.poll(async()=>(await action(page,'objects',{mapId})).total).toBe(1);
    const id=(await action(page,'objects',{mapId})).rows[0].id;
    const feature=await action(page,'feature',{mapId,objectId:id}),points=feature['erdblick:drawing'].points;
    expect(points.length).toBeLessThan(12);expect(points.at(-1)[0]).toBeGreaterThan(points[0][0]);
    expect(points.at(-1)[1]).toBeCloseTo(points[0][1],6);
});
