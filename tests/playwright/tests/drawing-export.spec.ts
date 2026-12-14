import {readFile} from 'node:fs/promises';
import type {Page} from '@playwright/test';
import {expect, test} from '../fixtures/test';
import {drawingAction as action,localMapAction,openLocalDrawings} from '../utils/drawing-helpers';
import {openMainMenu, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot:'location_navigation',stateSnapshotOnce:true,actionTimeout:20000});

/** Use the public file picker for compact and complete drawings alike. */
async function importDrawing(page:Page,name:string,buffer:Buffer):Promise<void>{
    const menu=await openMainMenu(page,'File');
    await menu.getByRole('menuitem',{name:/Import GeoJSON \/ coordinates file$/}).click();
    await page.getByLabel('Choose drawing file').setInputFiles({name,mimeType:'application/geo+json',buffer});
}

async function activeImport(page: Page, name: string): Promise<string> {
    await expect.poll(async () => {
        const {documents, activeId} = await action(page, 'list');
        return documents.find((doc: {mapId: string}) => doc.mapId === activeId);
    }).toMatchObject({name, saved: true});
    return (await action(page, 'list')).activeId;
}

/** The automation export uses the same revision and UTF-16 chunk boundary contract as ordinary reads. */
async function readDocument(page:Page,mapId:string,completeGeometry=false):Promise<string>{
    let chunk=await action(page,'read',{mapId,completeGeometry,length:256}),text=chunk.text;
    const revision=chunk.revision;
    while(chunk.nextOffset!==null){
        chunk=await action(page,'read',{mapId,completeGeometry,revision,offset:chunk.nextOffset,length:256});
        text+=chunk.text;
    }
    return text;
}

test('exports compact or complete geometry without saving, then reimports and reloads compactly',async({page},testInfo)=>{
    await openLocalDrawings(page);
    const author={version:2,kind:'polyline',points:[[0,0,10],[.01,.01,20],[.02,0,5]],measurements:{distances:true,angles:true}};
    const original={type:'FeatureCollection',features:[{type:'Feature',geometry:null,properties:{name:'Survey 🗺️',color:'#20a6d2'},'erdblick:drawing':author}]};
    await importDrawing(page,'Survey.geojson',Buffer.from(JSON.stringify(original)));
    const mapId=await activeImport(page,'Survey.geojson');
    const {rows,revision}=await action(page,'objects',{mapId});
    expect(rows[0].geometryType).toBe('LineString');expect(rows[0].vertexCount).toBeGreaterThan(3);
    await action(page,'edit',{mapId,revision,operations:[{type:'set',id:rows[0].id,path:'/properties/name',value:'Edited survey 🗺️'}]});
    await localMapAction(page, 'Survey.geojson', 'Edit GeoJson');
    const before=await action(page,'list'), compact=await readDocument(page,mapId);
    expect(before.documents.find((doc:any)=>doc.mapId===mapId).dirty).toBe(true);
    expect(JSON.parse(compact).features[0].geometry).toBeNull();
    const full=await readDocument(page,mapId,true),completeFeature=JSON.parse(full).features[0];
    expect(completeFeature.geometry.coordinates.length).toBeGreaterThan(3);
    expect(completeFeature['erdblick:drawing'].points).toEqual(author.points);
    expect(completeFeature['erdblick:drawing'].surface).toBeUndefined();

    const editor=page.locator('editor-surface[data-editor-kind="drawing"]');
    await editor.getByTestId('drawing-export').click();
    const dialog=page.getByRole('dialog',{name:'Export GeoJSON',exact:true});
    const checkbox=dialog.getByRole('checkbox',{name:'Include complete geodesic shapes',exact:true});
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveAccessibleDescription('Leave unchecked for erdblick; enable for other GeoJSON apps.');
    await checkbox.check();await dialog.getByLabel('Filename',{exact:true}).fill('Shared.geojson');
    await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath('drawing-export-dialog.png'),fullPage:true});
    const downloaded=page.waitForEvent('download');await dialog.getByTestId('drawing-export-confirm').click();
    const download=await downloaded;expect(download.suggestedFilename()).toBe('Shared.geojson');
    const bytes=await readFile((await download.path())!);
    expect(JSON.parse(bytes.toString())).toEqual(JSON.parse(full));
    await expect(dialog).toBeHidden();
    const after=await action(page,'list');
    expect(after.activeTarget).toEqual(before.activeTarget);
    expect(after.documents.find((doc:any)=>doc.mapId===mapId)).toMatchObject({name:'Survey.geojson',dirty:true});
    expect(await readDocument(page,mapId)).toBe(compact);

    await editor.getByTestId('drawing-export').click();await expect(checkbox).not.toBeChecked();
    const compactDownload=page.waitForEvent('download');await dialog.getByTestId('drawing-export-confirm').click();
    expect(await readFile((await (await compactDownload).path())!,'utf8')).toBe(compact);
    await importDrawing(page,'Reopened.geojson',bytes);
    // Export leaves the original dirty. Import cannot switch editors until we resolve it.
    const departure = page.getByRole('dialog', {name: 'Unsaved drawing'});
    await departure.getByRole('button', {name: 'Discard', exact: true}).click();
    const reopened=await activeImport(page,'Reopened.geojson');
    expect(reopened).not.toBe(mapId);
    const restored=JSON.parse(await readDocument(page,reopened));
    expect(restored.features[0].geometry).toBeNull();expect(restored.features[0]['erdblick:drawing'].points).toEqual(author.points);
    const stored=await page.evaluate(id=>JSON.parse(localStorage.getItem('drawingDocumentData:'+id)!),reopened);
    expect(stored.source.length).toBeLessThan(1024);expect(stored.draft).toBeUndefined();expect(stored.baseline).toBeUndefined();
    await page.reload();await waitForAppReady(page);
    await expect.poll(async()=>(await action(page,'list')).documents.map((doc:any)=>doc.mapId)).toContain(reopened);
    expect(JSON.parse(await readDocument(page,reopened))).toEqual(restored);
    await expect.poll(()=>page.evaluate(()=>window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
});
