import {startDrawing} from '../utils/drawing-helpers';
import {expect, test} from '../fixtures/test';
import {captureDocsScreenshotWithLabels, navigateToStateSnapshotRoot,  waitForAppReady} from '../utils/ui-helpers';
import type {Page} from '@playwright/test';

test.use({stateSnapshot:'drawing_3d',stateSnapshotOnce:true,actionTimeout:20000});

async function action(page:Page,name:string,input:Record<string,unknown>={}) {
    const outcome=await page.evaluate(async({name,input})=>{
        try{return {ok:true,result:await window.ebDebug!.executeAction('viewer_drawing_'+name,input)};}
        catch(error){return {ok:false,error:String(error)};}
    },{name,input});
    if(!outcome.ok)throw new Error(outcome.error);
    return outcome.result as any;
}
async function start(page:Page) {
    await navigateToStateSnapshotRoot(page);
    await startDrawing(page,true);
    await expect(page.getByTestId('drawing-placement')).toContainText('Fixed height: 0 m');
    const bounds=(await page.locator('canvas').first().boundingBox())!;
    return {x:bounds.x+bounds.width*.25,y:bounds.y+bounds.height*.55};
}
async function height(page:Page,value:number) {
    await page.getByTestId('drawing-placement').click();
    const input=page.getByRole('spinbutton',{name:'Next vertex height',exact:true});
    await input.fill(String(value));await input.press('Tab');await input.press('Escape');
    await expect(page.getByTestId('drawing-placement')).toContainText(`Fixed height: ${value} m`);
}
async function firstObject(page:Page) {
    let object:any;
    // Restoration and accepted point edits can advance the document between
    // the list and bounded read. Retry the captured read, never the mutation.
    await expect(async()=>{
        const list=await action(page,'list');expect(list.documents.length).toBeGreaterThan(0);
        const mapId=list.activeId||list.documents[0].mapId,rows=await action(page,'objects',{mapId});
        expect(rows.rows.length).toBeGreaterThan(0);
        object=JSON.parse((await action(page,'read',{mapId,objectId:rows.rows[0].id})).text);
    }).toPass({timeout:15000});
    return object;
}

test('sketches at independent heights, cancels and applies one vertex edit, then resumes placement',async({page})=>{
    const p=await start(page),toolbar=page.getByTestId('drawing-toolbar');
    await height(page,125);await page.mouse.click(p.x,p.y);
    await height(page,132);await page.mouse.click(p.x+150,p.y);
    await height(page,120);await page.mouse.click(p.x+230,p.y+100);
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('3 positions');
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.map((v:number[])=>v[2])).toEqual([125,132,120]);
    const original=(await firstObject(page)).feature['erdblick:drawing'].points;
    await toolbar.getByTestId('drawing-vertex-height').click();
    const editor=page.getByTestId('drawing-height-editor'),input=editor.getByRole('spinbutton',{name:'Vertex height',exact:true});
    await input.fill('170');await editor.getByRole('button',{name:'Cancel',exact:true}).click();
    expect((await firstObject(page)).feature['erdblick:drawing'].points).toEqual(original);
    await toolbar.getByTestId('drawing-vertex-height').click();await input.fill('145');await input.press('Enter');
    await expect(editor).toHaveCount(0);
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.map((v:number[])=>v[2])).toEqual([125,132,145]);
    await expect(toolbar.getByTestId('drawing-placement')).toContainText('Fixed height: 120 m');
    await page.mouse.click(p.x+300,p.y+150);
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('4 positions');
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.map((v:number[])=>v[2])).toEqual([125,132,145,120]);
    expect((await action(page,'list')).documents).toHaveLength(1);
});

test('creates a warped polygon without plane setup and retains its surface through reload',async({page})=>{
    const p=await start(page),toolbar=page.getByTestId('drawing-toolbar');
    await toolbar.getByTestId('drawing-tool-polygon').click();
    for(const [x,y,z] of [[0,0,125],[180,0,125],[180,140,155],[0,140,125]]){
        await height(page,z);await page.mouse.click(p.x+x,p.y+y);
    }
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('4 positions');
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    await expect.poll(async()=>(await firstObject(page)).metrics.areaSquareMeters).toBeGreaterThan(0);
    const object=await firstObject(page),author=object.feature['erdblick:drawing'];
    expect(author.plane).toBeUndefined();expect(author.points.map((v:number[])=>v[2])).toEqual([125,125,155,125]);
    expect(author.surface).toBeUndefined();expect(object.feature.geometry).toBeNull();
    await page.reload();await waitForAppReady(page);
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing']).toEqual(author);
    expect((await firstObject(page)).metrics.areaSquareMeters).toBe(object.metrics.areaSquareMeters);
});

test('undoes and redoes independent polygon heights without a plane constraint',async({page})=>{
    const p=await start(page),toolbar=page.getByTestId('drawing-toolbar');await toolbar.getByTestId('drawing-tool-polygon').click();
    await height(page,100);await page.mouse.click(p.x,p.y);await height(page,125);await page.mouse.click(p.x+180,p.y);
    await height(page,150);await page.mouse.click(p.x,p.y+150);
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.map((v:number[])=>v[2])).toEqual([100,125,150]);
    await page.keyboard.press('Control+z');await expect(toolbar.getByTestId('measurement-points')).toHaveText('2 positions');
    await page.keyboard.press('Control+y');await expect(toolbar.getByTestId('measurement-points')).toHaveText('3 positions');
    await height(page,175);await page.mouse.click(p.x-60,p.y+100);
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.length).toBe(4);
    const author=(await firstObject(page)).feature['erdblick:drawing'];
    expect(author.points.map((v:number[])=>v[2])).toEqual([100,125,150,175]);expect(author.plane).toBeUndefined();expect(author.space).toBeUndefined();
});

test('does not place a zero-height vertex when Map elevation has no target',async({page})=>{
    const p=await start(page),toolbar=page.getByTestId('drawing-toolbar');
    await height(page,125);await page.mouse.click(p.x,p.y);
    await toolbar.getByTestId('drawing-placement').click();await page.getByRole('button',{name:'Map elevation',exact:true}).click();
    await page.keyboard.press('Escape');await page.mouse.move(p.x+200,p.y+100);
    await expect(toolbar.getByTestId('drawing-placement-hint')).toContainText('No geometry at cursor');
    await page.mouse.click(p.x+200,p.y+100);await expect(toolbar.getByTestId('measurement-points')).toHaveText('1 positions');
    const configured=await action(page,'tool',{action:'configure',placement:'height',elevation:132});
    expect(configured.placement).toBe('height');expect(configured.elevation).toBe(132);
    await page.mouse.click(p.x+200,p.y+100);await expect(toolbar.getByTestId('measurement-points')).toHaveText('2 positions');
    await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.map((v:number[])=>v[2])).toEqual([125,132]);
});

test('acquires an interior mesh height and keeps chosen-height placement authoritative over it',async({page})=>{
    const p=await start(page),toolbar=page.getByTestId('drawing-toolbar');
    await toolbar.getByTestId('drawing-tool-polygon').click();
    for(const [x,y,z] of [[0,0,125],[200,0,125],[200,140,165],[0,140,125]]){
        await height(page,z);await page.mouse.click(p.x+x,p.y+y);
    }
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    const authoring=(await firstObject(page)).feature['erdblick:drawing'];
    const surface=await page.evaluate(authoring=>JSON.parse(window.ebDebug!.coreLib().drawingEvaluate(JSON.stringify({authoring}))).surface,authoring);
    await toolbar.getByTestId('drawing-tool-point').click();
    await toolbar.getByTestId('drawing-placement').click();await page.getByRole('button',{name:'Map elevation',exact:true}).click();await page.keyboard.press('Escape');
    await page.mouse.click(p.x+145,p.y+95);
    const readPoint=async(index:number)=>{
        const list=await action(page,'list'),rows=await action(page,'objects',{mapId:list.activeId});
        expect(rows.rows.length).toBeGreaterThan(index);
        return JSON.parse((await action(page,'read',{mapId:list.activeId,objectId:rows.rows[index].id})).text).feature['erdblick:drawing'].points[0] as number[];
    };
    let picked:number[]=[];
    await expect(async()=>{picked=await readPoint(1);expect(picked[2]).toBeGreaterThan(125);expect(picked[2]).toBeLessThan(165);}).toPass({timeout:15000});
    // Independent physical containment check, using the accepted topology rather
    // than a feature-average height or renderer presentation vertices.
    const onSurface=await page.evaluate(({surface,picked})=>{
        const core=window.ebDebug!.coreLib();
        for(let i=0;i<surface.triangles.length;i+=3){
            const vertices=surface.triangles.slice(i,i+3).map((n:number)=>surface.points[n]);
            const plane=JSON.parse(core.drawingPlane(JSON.stringify({action:'through',points:vertices})));
            const local=(position:number[])=>JSON.parse(core.drawingPlane(JSON.stringify({action:'local',plane,position})));
            const [a,b,c]=vertices.map(local),p=local(picked);
            const d=(b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1]);
            const u=((b[1]-c[1])*(p[0]-c[0])+(c[0]-b[0])*(p[1]-c[1]))/d;
            const v=((c[1]-a[1])*(p[0]-c[0])+(a[0]-c[0])*(p[1]-c[1]))/d;
            if(Math.abs(p[2])<.02&&u>=-1e-5&&v>=-1e-5&&u+v<=1.00001)return true;
        }
        return false;
    },{surface,picked});
    expect(onSurface).toBe(true);
    await toolbar.getByRole('button',{name:'New object',exact:true}).click();
    await toolbar.getByTestId('drawing-placement').click();await page.getByRole('button',{name:'Fixed height',exact:true}).click();await page.keyboard.press('Escape');
    await height(page,200);await page.mouse.click(p.x+75,p.y+65);
    await expect(async()=>expect((await readPoint(2))[2]).toBe(200)).toPass({timeout:15000});
});

test('documents the height controls beside a free 3D polygon',async({page,browserName},testInfo)=>{
    const p=await start(page),toolbar=page.getByTestId('drawing-toolbar');
    await toolbar.getByTestId('drawing-tool-polygon').click();
    for(const [x,y,z] of [[0,0,125],[200,0,125],[200,140,165],[0,140,125]]){
        await height(page,z);await page.mouse.click(p.x+x,p.y+y);
    }
    await expect(toolbar.getByTestId('measurement-points')).toHaveText('4 positions');
    await toolbar.getByTestId('drawing-vertex-height').click();
    const editor=page.getByTestId('drawing-height-editor');await expect(editor).toBeInViewport({ratio:1});
    await page.mouse.move(0,0);
    if(browserName==='chromium')await captureDocsScreenshotWithLabels(page,'docs/screenshots/drawing-3d.png',[
        {locator:toolbar.getByTestId('drawing-placement'),through:toolbar.getByTestId('drawing-vertex-height'),label:'Next height and selected vertex',at:[680,100]},
        {locator:editor,label:'Edit one vertex · Apply or Cancel',at:[680,250]}
    ],{strict:true});
    else await page.screenshot({path:testInfo.outputPath('drawing-3d.png'),fullPage:true,animations:'disabled'});
});

for(const darkMode of ['off','on'] as const){
    test.describe(`compact 3D controls, dark mode ${darkMode}`,()=>{
        test.use({darkMode,viewport:{width:800,height:450},deviceScaleFactor:2});
        test('keeps height and map placement controls reachable without dragging',async({page},testInfo)=>{
            await start(page);const toolbar=page.getByTestId('drawing-toolbar');
            await height(page,125);
            const bounds=(await page.locator('canvas').first().boundingBox())!,x=bounds.x+100,y=bounds.y+bounds.height*.6;
            await page.mouse.click(x,y);await page.mouse.click(x+80,y);
            await expect(toolbar.getByTestId('measurement-points')).toHaveText('2 positions');
            await toolbar.getByTestId('drawing-vertex-height').click();
            const editor=page.getByTestId('drawing-height-editor');await expect(editor).toBeInViewport({ratio:1});
            await expect(editor.getByRole('button',{name:'Apply',exact:true})).toBeInViewport({ratio:1});
            await expect(editor.getByRole('button',{name:'Cancel',exact:true})).toBeInViewport({ratio:1});
            await editor.getByRole('button',{name:'Move horizontally by clicking',exact:true}).click();
            await expect(toolbar).toContainText('Click the vertex destination');
            await page.mouse.click(x+110,y+30);
            await expect.poll(async()=>(await firstObject(page)).feature['erdblick:drawing'].points.length).toBe(2);
            expect((await firstObject(page)).feature['erdblick:drawing'].points[1][2]).toBe(125);
            await toolbar.getByTestId('drawing-placement').click();
            await expect(page.getByRole('button',{name:'Map elevation',exact:true})).toBeInViewport({ratio:1});
            await page.keyboard.press('Escape');await toolbar.getByTestId('drawing-vertex-height').click();
            await expect(editor).toBeInViewport({ratio:1});
            await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath(`height-${darkMode}.png`),fullPage:true,animations:'disabled'});
        });
    });
}
