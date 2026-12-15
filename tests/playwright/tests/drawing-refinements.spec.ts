import {expect,test} from '../fixtures/test';
import {preserveWebKitDrawingBuffer} from '../utils/rendered-pixels';
import {navigateToStateSnapshotRoot,openMainMenu,waitForAppReady} from '../utils/ui-helpers';
import {expectDrawingPoints,drawingAction as action,openDrawingEditor,readDrawingFeature,startDrawing} from '../utils/drawing-helpers';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:15000});

test('remembers the magnet, resumes incomplete controls through the tool, and formats exact source in one editor',async({page})=>{
    await navigateToStateSnapshotRoot(page);await startDrawing(page);
    const toolbar=page.getByTestId('drawing-toolbar'),canvas=page.locator('canvas').first(),bounds=(await canvas.boundingBox())!;
    await toolbar.getByTestId('drawing-tool-polygon').click();
    const snap=toolbar.getByRole('button',{name:'Snap to geometry',exact:true});
    await expect(snap).toHaveAttribute('aria-pressed','true');
    await snap.click();await expect(snap).toHaveAttribute('aria-pressed','false');
    await page.mouse.click(bounds.x+200,bounds.y+bounds.height*.6);
    await toolbar.getByTestId('drawing-tool-select').click();await expectDrawingPoints(page, 1);
    await page.mouse.click(bounds.x+300,bounds.y+bounds.height*.6);await expectDrawingPoints(page, 1);
    await toolbar.getByTestId('drawing-tool-polygon').click();
    await page.mouse.click(bounds.x+300,bounds.y+bounds.height*.6);
    await expectDrawingPoints(page, 2);
    await page.mouse.click(bounds.x+250,bounds.y+bounds.height*.5);
    await expectDrawingPoints(page, 3);
    await toolbar.getByRole('button',{name:'Finish drawing',exact:true}).click();
    const {activeId: mapId} = await action(page, 'list');
    const objects = () => action(page, 'objects', {mapId});
    // The toolbar accepts the last point before the worker publishes the polygon.
    await expect.poll(async () => (await objects()).rows).toHaveLength(1);
    const [polygon] = (await objects()).rows;
    expect((await readDrawingFeature(page, mapId, polygon.id))['erdblick:drawing'].points).toHaveLength(3);
    await page.reload();await waitForAppReady(page);
    await action(page,'tool',{action:'configure'});
    await openDrawingEditor(page);
    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');await expect(editor.getByRole('tab')).toHaveCount(0);
    const code=editor.locator('.cm-content');
    const raw='{"type":"Feature","id":18446744073709551615,"geometry":{"type":"Point","coordinates":[0,0,0]},"properties":{"value":1.2300e+04}}';
    // CodeMirror observes edits asynchronously. Replace the document through its input handler.
    const replaceSource = async (source: string) => {
        await code.click();
        await code.press('ControlOrMeta+a');
        await page.keyboard.insertText(source);
        await expect(code).toHaveText(source);
    };
    const format = editor.getByRole('button', {name: 'Format GeoJSON'});
    await replaceSource(raw);
    // Format is disabled during validation. Wait for the new point to replace the polygon on the map.
    await expect.poll(async () => (await objects()).rows[0]?.geometryType).toBe('Point');
    await format.click();
    await expect.poll(() => code.locator('.cm-line').count()).toBeGreaterThan(5);
    await expect(code).toContainText('18446744073709551615');await expect(code).toContainText('1.2300e+04');
    await code.focus();await page.keyboard.press('Control+z');await expect(code).toHaveText(raw);
    await replaceSource('{"unfinished":');
    await expect(editor.getByRole('alert')).toContainText('last valid revision');
    await format.click();
    await expect(code).toHaveText('{"unfinished":');
    await expect(snap).toHaveAttribute('aria-pressed','false');
});

test('declutters actual annotation and measurement rendering while retaining values across zoom',async({page, browserName},testInfo)=>{
    await preserveWebKitDrawingBuffer(page, browserName);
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
        // Check rendered dark-blue label rectangles to catch collision filtering that hides every
        // label.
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
