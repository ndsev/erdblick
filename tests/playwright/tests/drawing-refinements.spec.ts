import {expect,test} from '../fixtures/test';
import {navigateToStateSnapshotRoot,openMainMenu,waitForAppReady} from '../utils/ui-helpers';
import {drawingAction as action,readDrawingFeature,startDrawing} from '../utils/drawing-helpers';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:15000});

test('remembers the magnet, resumes incomplete controls through the tool, and formats exact source in one editor',async({page})=>{
    await navigateToStateSnapshotRoot(page);await startDrawing(page);
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    await toolbar.getByTestId('drawing-tool-polygon').click();
    const snap=toolbar.getByRole('button',{name:'Snap to geometry',exact:true});await snap.click();await expect(snap).toHaveAttribute('aria-pressed','true');
    await page.mouse.click(bounds.x+200,bounds.y+bounds.height*.6);
    await toolbar.getByTestId('drawing-tool-select').click();await expect(toolbar.getByTestId('measurement-points')).toHaveText('1 positions');
    await page.mouse.click(bounds.x+300,bounds.y+bounds.height*.6);await expect(toolbar.getByTestId('measurement-points')).toHaveText('1 positions');
    await toolbar.getByTestId('drawing-tool-polygon').click();
    await page.mouse.click(bounds.x+300,bounds.y+bounds.height*.6);await page.mouse.click(bounds.x+250,bounds.y+bounds.height*.5);
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    const list=await action(page,'list'),mapId=list.activeId,rows=await action(page,'objects',{mapId});
    expect((await readDrawingFeature(page,mapId,rows.rows[0].id))['erdblick:drawing'].points).toHaveLength(3);
    await page.reload();await waitForAppReady(page);
    await action(page,'tool',{action:'configure'});
    await page.getByTestId('drawing-objects-tray').getByRole('button',{name:'Object properties',exact:true}).click();
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');await expect(editor.getByRole('tab')).toHaveCount(0);
    const code=editor.locator('.cm-content');
    const raw='{"type":"Feature","id":18446744073709551615,"geometry":{"type":"Point","coordinates":[0,0,0]},"properties":{"value":1.2300e+04}}';
    await code.fill(raw);await editor.getByTestId('drawing-format').click();
    expect(await code.locator('.cm-line').count()).toBeGreaterThan(5);
    await expect(code).toContainText('18446744073709551615');await expect(code).toContainText('1.2300e+04');
    await code.focus();await page.keyboard.press('Control+z');await expect(code).toHaveText(raw);
    await code.fill('{"unfinished":');await editor.getByTestId('drawing-format').click();await expect(code).toHaveText('{"unfinished":');
    await expect(snap).toHaveAttribute('aria-pressed','true');
});

test('declutters actual annotation and measurement rendering while retaining values across zoom',async({page},testInfo)=>{
    await navigateToStateSnapshotRoot(page);
    const menu=await openMainMenu(page,'File');await menu.getByRole('menuitem',{name:/Import GeoJSON \/ coordinates file$/}).click();
    const features=Array.from({length:12},(_,i)=>({type:'Feature',geometry:null,properties:{color:'#ff8800'},
        'erdblick:drawing':{version:2,kind:'annotation',points:[[(i%3-1)*.001,(Math.floor(i/3)-1.5)*.0007,0]],text:'Survey '+(i+1),fontSize:16}}));
    await page.getByLabel('Choose drawing file').setInputFiles({name:'Labels.geojson',mimeType:'application/geo+json',buffer:Buffer.from(JSON.stringify({type:'FeatureCollection',features}))});
    await page.locator('editor-surface[data-editor-kind="drawing"]').getByTestId('surface-close-button').click();
    await expect.poll(()=>page.evaluate(()=>window.ebDebug!.subsetRenderPresentation().labels)).toBeGreaterThanOrEqual(12);
    const {activeId}=await action(page,'list'),revision=(await action(page,'objects',{mapId:activeId})).revision;
    const camera=async(alt:number)=>{
        await page.evaluate(alt=>window.ebDebug!.setCamera(0,JSON.stringify({position:[0,0,alt],orientation:{heading:0,pitch:-Math.PI/2,roll:0}})),alt);
        await page.waitForTimeout(500);await page.mouse.move(0,0);
        const screenshot=await page.locator('canvas').first().screenshot({path:testInfo.outputPath('labels-'+alt+'.png')});
        expect((await action(page,'objects',{mapId:activeId})).revision).toBe(revision);
        // Check the actual dark-blue label rectangles, not the logical label count:
        // the latter still passes if collision filtering accidentally hides every label.
        return page.evaluate(async base64=>{
            const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
            const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
            const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
            const context=canvas.getContext('2d')!;context.drawImage(bitmap,0,0);bitmap.close();
            const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;
            let count=0;for(let i=0;i<pixels.length;i+=4)
                if(Math.abs(pixels[i]-23)<3&&Math.abs(pixels[i+1]-33)<3&&Math.abs(pixels[i+2]-46)<3)++count;
            return count;
        },screenshot.toString('base64'));
    };
    const distant=await camera(200000),close=await camera(600);
    expect(distant).toBeGreaterThan(50);expect(close).toBeGreaterThan(distant*3);
});
