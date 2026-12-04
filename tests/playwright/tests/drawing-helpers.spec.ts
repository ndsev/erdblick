import {expect,test} from '../fixtures/test';
import {captureDocsScreenshotWithLabels,navigateToStateSnapshotRoot,openMainMenu} from '../utils/ui-helpers';
import type {Page} from '@playwright/test';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:15000});

/** Read or mutate through the declared drawing owner, retaining errors as ordinary test failures. */
async function action(page:Page,name:string,input:Record<string,unknown>={}):Promise<any>{
    let result:any;
    for(let attempt=0;attempt<20;++attempt){
    result=await page.evaluate(async({name,input})=>{
        try{return {value:await window.ebDebug!.executeAction('viewer_drawing_'+name,input)};}
        catch(error){return {error:String(error)};}
    },{name,input});
    if(!['objects','read'].includes(name)||input.revision!==undefined||!result.error?.includes('Document changed during read'))break;
    await page.waitForTimeout(25);
    }
    if(result.error)throw new Error(result.error);return result.value;
}

/** Draw a known on-screen path with real pointer input and finish its placement. */
async function line(page:Page,space='2D'){
    await navigateToStateSnapshotRoot(page);
    if(space==='3D')await page.getByRole('button',{name:'3D',exact:true}).click();
    const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/Measure distance$/}).click();
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    const a={x:bounds.x+bounds.width*.18,y:bounds.y+bounds.height*.62},b={x:a.x+220,y:a.y},c={x:b.x+70,y:b.y-150};
    for(const [i,p] of [a,b,c].entries()){await page.mouse.click(p.x,p.y);await expect(toolbar.getByTestId('measurement-points')).toHaveText(`${i+1} positions`);}
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await expect.poll(async()=>(await action(page,'list')).activeId).not.toBe('');
    const mapId=(await action(page,'list')).activeId;await expect.poll(async()=>{try{return (await action(page,'objects',{mapId})).rows.length;}catch{return 0;}}).toBe(1);
    const rows=await action(page,'objects',{mapId}),objectId=rows.rows[0].id;
    // Finish stops input immediately; wait for its last placed point's queued native commit.
    await expect.poll(async()=>(await feature(page,mapId,objectId))['erdblick:drawing'].points.length).toBe(3);
    const revision=(await action(page,'objects',{mapId})).revision;
    const viewId=await page.evaluate(()=>window.ebDebug!.viewSettings.viewIdAt(0));
    return {toolbar,canvas,a,b,c,mapId,objectId,viewId,revision};
}

/** Read one small native feature for independent accepted-state assertions. */
async function feature(page:Page,mapId:string,objectId:string){
    let value:any;
    await expect(async()=>{
        let part=await action(page,'read',{mapId,objectId}),text=part.text;const revision=part.revision;
        while(part.nextOffset!==null){part=await action(page,'read',{mapId,objectId,revision,offset:part.nextOffset});text+=part.text;}
        value=JSON.parse(text).feature;
    }).toPass({timeout:10000});
    return value;
}

test('selects without mutation, shares Quick fields, and reopens helpers with Enter after Escape',async({page,browserName},testInfo)=>{
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
    const f=await line(page),before=await feature(page,f.mapId,f.objectId);
    await page.mouse.click(f.a.x+35,f.a.y);await expect(page.getByTestId('drawing-objects-tray')).toBeVisible();
    expect((await action(page,'objects',{mapId:f.mapId})).revision).toBe(f.revision);
    await f.canvas.focus();await page.keyboard.press('Enter');
    let helper=page.getByTestId('drawing-helper');await expect(helper).toHaveCount(1);
    const height=helper.getByRole('textbox',{name:'Altitude (m)',exact:true}).first();await expect(height).toHaveValue(/^0(?:\.0)?$/);
    await height.fill('23.5');await height.dispatchEvent('keydown',{key:'Enter',code:'Enter',isComposing:true});
    expect((await action(page,'objects',{mapId:f.mapId})).revision).toBe(f.revision);await height.press('Escape');await expect(helper).toHaveCount(0);
    expect((await action(page,'objects',{mapId:f.mapId})).revision).toBe(f.revision);
    await page.keyboard.press('Enter');await expect(helper).toHaveCount(1);await expect(height).toHaveValue(/^0(?:\.0)?$/);
    await height.fill('23.5');await height.press('Enter');
    await expect.poll(async()=>(await feature(page,f.mapId,f.objectId))['erdblick:drawing'].points[0][2]).toBe(23.5);
    await expect(helper).toHaveCount(1);
    await page.getByTestId('drawing-objects-tray').getByRole('button',{name:'Object properties',exact:true}).click();
    const quick=page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(quick.getByRole('textbox',{name:'Altitude (m)',exact:true}).first()).toHaveValue('23.5');
    await quick.getByTestId('drawing-save').click();
    const save=page.getByRole('dialog',{name:'Save document',exact:true});await expect(save).toBeVisible();
    const savingRevision=(await action(page,'objects',{mapId:f.mapId})).revision;
    await f.canvas.focus();await page.keyboard.press('Enter');await page.keyboard.press('Control+z');
    expect((await action(page,'objects',{mapId:f.mapId})).revision).toBe(savingRevision);
    await save.getByLabel('Name',{exact:true}).fill('Exact helper edits');await save.getByTestId('drawing-save-confirm').click();await expect(save).toBeHidden();
    await quick.getByTestId('surface-close-button').click();await expect(quick).toHaveCount(0);
    await f.canvas.focus();await page.keyboard.press('Enter'); // Closing Editor pauses drawing input.
    await expect(helper.getByRole('textbox',{name:'Longitude (°)',exact:true}).first()).toBeFocused();
    await f.canvas.focus();await page.keyboard.press('Control+z');
    await expect.poll(async()=>await feature(page,f.mapId,f.objectId)).toEqual(before);
    await page.keyboard.press('Control+y');await expect.poll(async()=>(await feature(page,f.mapId,f.objectId))['erdblick:drawing'].points[0][2]).toBe(23.5);
    await f.canvas.focus();await page.keyboard.press('Enter');await expect(helper).toHaveCount(1);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('drawing-object-helper.png')});
    if(browserName==='chromium')await captureDocsScreenshotWithLabels(page,'docs/screenshots/drawing-editing-helpers.png',[
        {locator:helper,label:'Shared vertex and curve fields',at:[740,520]},
        {locator:helper.getByRole('button',{name:'Close helper',exact:true}),label:'Esc closes · Enter reopens',at:[740,620]}
    ],{strict:true});
    expect(errors).toEqual([]);
});

for(const space of ['2D','3D'])test(`keeps mixed ${space} helpers live during a drag without control reads or intermediate commits`,async({page},testInfo)=>{
    const f=await line(page,space);
    await page.getByTestId('drawing-objects-tray').getByRole('button',{name:'Edit object in map',exact:true}).click();
    await f.canvas.focus();await page.keyboard.press('Escape');
    await page.keyboard.down('Shift');await page.mouse.click(f.a.x,f.a.y);await page.mouse.click(f.c.x,f.c.y);await page.mouse.click((f.a.x+f.b.x)/2,f.a.y);await page.keyboard.up('Shift');
    await expect(page.getByTestId('drawing-helper')).toHaveCount(0);
    const selected=await action(page,'presentation',{action:'read',viewId:f.viewId});expect(selected.total).toBe(4);
    expect(Object.keys((await feature(page,f.mapId,f.objectId))['erdblick:drawing'].curves??{})).toHaveLength(0);
    await page.keyboard.press('Enter');await expect(page.getByTestId('drawing-helper')).toHaveCount(4);
    await expect(page.getByText('Loading controls…',{exact:true})).toHaveCount(0);
    const vertex=page.getByTestId('drawing-helper').filter({has:page.locator('header strong',{hasText:/^Vertex 1$/})});
    const longitude=vertex.getByRole('textbox',{name:'Longitude (°)',exact:true}),old=await longitude.inputValue();
    await page.evaluate(()=>{
        const stats={controls:0,commits:0,frames:[] as number[],running:true};(window as any).helperProbe=stats;
        const post=Worker.prototype.postMessage;
        Worker.prototype.postMessage=function(message:any,...rest:any[]){if(message?.operation?.type==='branch'&&message.operation.request?.controls)++stats.controls;if(message?.operation?.type==='commit')++stats.commits;return (post as any).call(this,message,...rest);};
        let last=performance.now();const tick=(now:number)=>{stats.frames.push(now-last);last=now;if(stats.running)requestAnimationFrame(tick);};requestAnimationFrame(tick);
    });
    await page.mouse.move(f.a.x,f.a.y);await page.mouse.down();
    for(let i=1;i<=35;i++){await page.mouse.move(f.a.x-i*2,f.a.y-i);await page.waitForTimeout(15);}
    await expect(longitude).not.toHaveValue(old);
    const probe=await page.evaluate(()=>{const p=(window as any).helperProbe;p.running=false;return p;});
    expect(probe.controls).toBe(0);expect(probe.commits).toBe(0);
    await testInfo.attach('helper-drag-performance.json',{body:JSON.stringify(probe),contentType:'application/json'});
    await page.mouse.up();await expect.poll(async()=>(await action(page,'objects',{mapId:f.mapId})).revision).toBe(f.revision+1);
    expect(await page.evaluate(()=>(window as any).helperProbe.commits)).toBe(1);
    await expect(page.getByTestId('drawing-helper')).toHaveCount(4);
    await f.canvas.focus();await page.keyboard.press('Escape');await expect(page.getByTestId('drawing-helper')).toHaveCount(0);
    await page.keyboard.press('Enter');await expect(page.getByTestId('drawing-helper')).toHaveCount(4);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath(`mixed-${space}-helpers.png`)});
});

test('bends the closing polygon edge after Finish and edits both control coordinates atomically',async({page},testInfo)=>{
    await navigateToStateSnapshotRoot(page);
    const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/Drawing tools$/}).click();
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    await toolbar.getByTestId('drawing-tool-polygon').click();
    for(const [x,y] of [[.2,.7],[.45,.7],[.35,.35]])await page.mouse.click(bounds.x+bounds.width*x,bounds.y+bounds.height*y);
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await page.getByTestId('drawing-objects-tray').getByRole('button',{name:'Edit object in map',exact:true}).click();
    const helper=page.getByTestId('drawing-helper'),edge=helper.locator('[data-control-path="segment/2"]');
    await expect(edge).toBeVisible();await edge.getByRole('button',{name:'Bend',exact:true}).click();
    await expect(edge.getByRole('button',{name:'Straighten',exact:true})).toBeVisible();
    const mapId=(await action(page,'list')).activeId,objectId=(await action(page,'objects',{mapId})).rows[0].id;
    const before=(await feature(page,mapId,objectId))['erdblick:drawing'];expect(before.curves['2']).toHaveLength(2);
    const heights=edge.getByRole('textbox',{name:'Altitude (m)',exact:true});await heights.nth(0).fill('12');await heights.nth(1).fill('24');
    const revision=(await action(page,'objects',{mapId})).revision;await heights.nth(1).press('Enter');
    await expect.poll(async()=>(await action(page,'objects',{mapId})).revision).toBe(revision+1);
    expect((await feature(page,mapId,objectId))['erdblick:drawing'].curves['2'].map((point:number[])=>point[2])).toEqual([12,24]);
    await canvas.focus();await page.keyboard.press('Control+z');await expect.poll(async()=>(await feature(page,mapId,objectId))['erdblick:drawing'].curves['2']).toEqual(before.curves['2']);
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('polygon-closing-edge.png')});
});

test.describe('small light view',()=>{
    test.use({darkMode:'off',viewport:{width:720,height:540}});
    test('keeps every overlapping helper expanded and reachable after resize and camera movement',async({page},testInfo)=>{
        await navigateToStateSnapshotRoot(page);
        const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/New GeoJSON$/}).click();
        const features=Array.from({length:12},(_,i)=>({type:'Feature',geometry:{type:'Point',coordinates:[0,0,i]},properties:{name:'Point '+(i+1)}}));
        await page.getByLabel('Choose drawing file').setInputFiles({name:'Crowded.geojson',mimeType:'application/geo+json',buffer:Buffer.from(JSON.stringify({type:'FeatureCollection',features}))});
        const editor=page.locator('editor-surface[data-editor-kind="drawing"]');await expect(editor.getByTestId('drawing-save')).toBeVisible();await editor.getByTestId('surface-close-button').click();
        const list=await action(page,'list'),mapId=list.activeId,objects=await action(page,'objects',{mapId}),viewId=await page.evaluate(()=>window.ebDebug!.viewSettings.viewIdAt(0));
        await action(page,'presentation',{action:'fit',viewId,mapId,objectId:objects.rows[0].id});
        await action(page,'presentation',{action:'edit',viewId,revision:objects.revision,targets:objects.rows.map((row:any)=>({mapId,objectId:row.id,kind:'object',path:''}))});
        const helpers=page.getByTestId('drawing-helper');await expect(helpers).toHaveCount(12);await expect(page.getByText('Loading controls…',{exact:true})).toHaveCount(0);
        const nav=page.getByRole('navigation',{name:'Drawing helper navigation'});await expect(nav).toContainText('12 helpers');
        for(let i=0;i<12;i++){await nav.getByRole('button',{name:'Next helper',exact:true}).click();await expect(page.locator('.drawing-helper.focused input').first()).toBeFocused();}
        const leader=page.locator('.helper-leaders polyline').first(),before=await leader.getAttribute('points');
        await page.locator('canvas').first().focus();await page.keyboard.press('w');
        await expect(leader).not.toHaveAttribute('points',before!);
        await page.setViewportSize({width:640,height:480});
        await page.evaluate(()=>{const root=document.documentElement;root.style.fontSize=`${parseFloat(getComputedStyle(root).fontSize)*2}px`;});
        await expect.poll(()=>helpers.evaluateAll(elements=>{
            const nav=document.querySelector('.helper-navigation')!.getBoundingClientRect(),bar=document.querySelector('.main-bar')!.getBoundingClientRect(),footer=document.querySelector('.coordinates-container')!.getBoundingClientRect();
            return nav.top>=bar.bottom&&elements.every(element=>{const r=element.getBoundingClientRect();return r.left>=0&&r.top>=nav.bottom+4&&r.right<=innerWidth+1&&r.bottom<=Math.min(innerHeight,footer.top);});
        })).toBe(true);
        for(let i=0;i<12;i++){
            await nav.getByRole('button',{name:'Next helper',exact:true}).click();
            const input=page.locator('.drawing-helper.focused input').first();await expect(input).toBeFocused();
            await expect.poll(()=>input.evaluate(element=>{
                const r=element.getBoundingClientRect(),content=element.closest('.helper-content')!.getBoundingClientRect();
                return r.top>=content.top&&r.bottom<=content.bottom&&document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===element;
            })).toBe(true);
        }
        await expect(helpers).toHaveCount(12);
        await page.mouse.move(638,478);await page.screenshot({path:testInfo.outputPath('crowded-helpers-light.png')});
        expect((await action(page,'objects',{mapId})).revision).toBe(objects.revision);
    });
});
