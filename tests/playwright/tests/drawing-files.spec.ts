import {revealDrawingTools,localMapAction,openLocalDrawings,expectDrawingPoints,chooseDrawingMapAction,drawingMapRow,drawingAction,openDrawingEditor,drawingLabelCount,currentDrawingMetrics,startDrawing} from '../utils/drawing-helpers';
import {expect, test} from '../fixtures/test';
import {openMainMenu, openLocationPreferences, resizeMapsPanel, waitForAppReady} from '../utils/ui-helpers';
import type {Locator, Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';

test.use({stateSnapshot: 'location_navigation', stateSnapshotOnce: true, actionTimeout: 20000});

/** Open either local file choice through the public File menu. */
async function fileMenu(page: Page, name: string): Promise<void> {
    const menu = await openMainMenu(page, 'File');
    await menu.getByRole('menuitem', {name: new RegExp(name + '$')}).click();
}

/** Select a shape and configure measurements through the visible toolbar controls. */
async function selectTool(page:Page, mode:string):Promise<void>{
    const shape=mode==='area'?'polygon':['distance','angle'].includes(mode)?'polyline':mode;
    await (await revealDrawingTools(page)).getByTestId('drawing-tool-'+shape).click();
    await expect(page.getByTestId('drawing-toolbar').getByRole('button',{name:'Finish drawing',exact:true})).toBeVisible();
    if(['distance','angle','area'].includes(mode)){
        const toggle=page.getByTestId('drawing-measurements-toggle');
        if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
        await page.getByTestId('drawing-measurements-settings').click();
        const panel=page.getByTestId('drawing-measurements-panel');
        await expect(panel).toBeVisible();
        if(mode!=='area'){
            await panel.getByRole('checkbox',{name:'Distances',exact:true}).setChecked(mode==='distance');
            await panel.getByRole('checkbox',{name:'Angles',exact:true}).setChecked(mode==='angle');
            // Selecting the last option after clearing the previous one keeps the master off.
            if(await toggle.getAttribute('aria-pressed')!=='true'){await page.keyboard.press('Escape');await toggle.click();return;}
        }
        await page.keyboard.press('Escape');
    }
}

/** Collect any drawing IDs sent to the server so each file workflow can assert local ownership. */
async function localOnly(page: Page): Promise<string[]> {
    const requests: string[] = [];
    page.on('request', request => {
        if (/drawing-[0-9a-f]{8}-/.test(request.url() + (request.postData() ?? ''))) requests.push(request.url());
    });
    page.on('websocket', socket => socket.on('framesent', event => {
        if (typeof event.payload === 'string' && event.payload.includes('drawing-')) requests.push('websocket:' + event.payload);
    }));
    await openLocalDrawings(page);
    return requests;
}

/** Save through the shared name dialog, preserving the document identity. */
async function saveEditor(page: Page, editor: Locator, name: string): Promise<void> {
    const unsaved=await page.evaluate(async()=>{const value=await window.ebDebug.executeAction('viewer_drawing_list',{}) as any;return value.documents.some((doc:any)=>doc.editing&&!doc.saved);});
    if(await editor.getByTestId('drawing-save').getByRole('button').isDisabled())return;
    await editor.getByTestId('drawing-save').click();
    if(unsaved)await saveDialog(page,name);
    else await expect(editor.getByTestId('drawing-save').getByRole('button')).toBeDisabled();
}
async function saveDialog(page: Page, name: string): Promise<void> {
    const dialog = page.getByRole('dialog', {name: 'Save document', exact: true});
    await dialog.getByLabel('Name', {exact: true}).fill(name);
    await dialog.getByTestId('drawing-save-confirm').click();
    await expect(dialog).toBeHidden();
}
async function saveAndCloseToolbar(page: Page, name: string): Promise<void> {
    await page.getByTestId('drawing-objects-tray').getByRole('button',{name:'Save document',exact:true}).click();
    await saveDialog(page, name);
    await page.getByTestId('drawing-exit').click();
    await expect(page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit')).toHaveCount(0);
}
async function storedDocuments(page: Page): Promise<any[]> {
    return page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('drawingDocumentData:'))
        .map(key => JSON.parse(localStorage.getItem(key)!)));
}

test('imports coordinates, renders native subsets, edits and restores source without local network traffic', async ({page}) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const requests = await localOnly(page);
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    await page.getByLabel('Choose drawing file').setInputFiles({name: 'route.txt', mimeType: 'text/plain',
        buffer: Buffer.from('0 0 0 "Start café"\n0.1 0 0 "East"\n0.1 0.1 "North"\n')});
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.locator('.cm-content')).toContainText('Start café');
    await expect(editor.getByRole('table')).toHaveCount(0);

    const layout = await editor.evaluate(element => {
        const content = element.querySelector('.editor-document-content')!.getBoundingClientRect();
        const code = element.querySelector('.cm-editor')!.getBoundingClientRect();
        return {content: content.height, code: code.height};
    });
    expect(layout.code).toBeGreaterThan(layout.content * .6);
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    const source = editor.locator('.cm-content');
    const original = await source.textContent();
    await source.fill(original!.replace('Start café', 'Updated café'));
    await expect(source).toContainText('Updated café');
    await source.press('ControlOrMeta+z');
    await expect(source).toContainText('Start café');
    await source.fill('invalid input');
    await expect(editor.getByRole('alert')).toContainText('last valid revision');
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    await editor.getByTestId('surface-close-button').click();
    await page.getByRole('dialog', {name: 'Unsaved editor changes'}).getByRole('button', {name: 'Discard', exact: true}).click();
    await expect(editor).toHaveCount(0);
    const snapshot = await page.evaluate(() => window.ebDebug!.stateService.exportSnapshot());
    expect(JSON.stringify(snapshot)).not.toContain('drawing-');
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
});

test('imports GeoJSON with inert foreign members and keeps only the active drawing editor', async ({page}) => {
    const requests = await localOnly(page);
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    await page.getByLabel('Choose drawing file').setInputFiles({name: 'local.geojson', mimeType: 'application/geo+json',
        buffer: Buffer.from('{"type":"FeatureCollection","features":[{"type":"Feature","id":9007199254740993,"geometry":{"type":"Point","coordinates":[0,0]},"properties":{"description":"GeoJSON point","layer":"Other","nested":{"$mapgetRelation":{"mapId":"server"}}}}]}')});
    const first = page.locator('editor-surface[data-editor-kind="drawing"]').first();
    await expect(first.locator('.cm-content')).toContainText('9007199254740993');
    await expect(first.getByRole('table')).toHaveCount(0);
    await startDrawing(page);
    await openDrawingEditor(page);
    await expect(page.locator('editor-surface[data-editor-kind="drawing"]')).toHaveCount(1);
    expect(requests).toEqual([]);
});

test('measures a live tail, undoes to empty, and finishes without committing the cursor', async ({page}) => {
    const requests = await localOnly(page);
    await startDrawing(page,true);
    const widget = page.getByTestId('drawing-toolbar');
    await expect(widget).toBeVisible();
    const canvas = page.locator('canvas').first();
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.15, box.y + box.height * 0.35);
    await expectDrawingPoints(page, 1);
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.35);
    await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
    await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.35);
    await expectDrawingPoints(page, 2);
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.35);
    await page.keyboard.press('Escape');
    await expect(widget.getByTestId('drawing-tool-select')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
    await page.evaluate(()=>window.ebDebug!.executeAction('viewer_drawing_tool',{action:'start'}));
    await canvas.focus();
    await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace');
    await expect.poll(()=>drawingLabelCount(page)).toBe(0);
    await widget.getByTestId('drawing-measurements-settings').click();
    await page.getByRole('combobox',{name:'Drawing measurement units'}).click();
    await page.getByRole('option',{name:'Miles',exact:true}).click();
    await page.getByRole('combobox',{name:'Drawing measurement units'}).press('Escape');
    await expect(page.locator('.p-popover')).toBeHidden();
    await expect(widget.getByRole('button', {name: 'Finish drawing', exact: true})).toBeVisible();
    expect(await page.evaluate(()=>window.ebDebug!.stateService.registeredStates.get('measurementUnit')?.value)).toBe('miles');
    expect(requests).toEqual([]);
});

test('selects local coordinates without inspection while ordinary hover labels are disabled', async ({page}) => {
    const requests = await localOnly(page);
    const preferences = await openLocationPreferences(page);
    await preferences.getByRole('tab', {name: 'Hover Labels', exact: true}).click();
    await preferences.getByLabel('Show hover labels', {exact: true}).uncheck();
    await preferences.getByRole('button', {name: /Close$/}).last().click();
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    await page.getByLabel('Choose drawing file').setInputFiles({name: 'hover.txt', mimeType: 'text/plain',
        buffer: Buffer.from('0 0 "Local hover café"\n')});
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.locator('.cm-content')).toContainText('FeatureCollection');
    await editor.getByRole('button', {name: 'Center', exact: true}).click();
    await saveEditor(page, editor, 'hover.geojson');
    await editor.getByTestId('surface-close-button').click();
    await expect(editor).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    const box = (await page.locator('canvas').first().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByRole('tooltip')).toContainText('Local hover café');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByTestId('inspection-panel')).toHaveCount(0);
    await expect(page.getByTestId('drawing-objects-tray')).toBeVisible();
    await page.locator('canvas').first().focus();await page.keyboard.press('Enter');
    await expect(page.getByTestId('drawing-helper')).toHaveCount(1);
    expect(JSON.stringify(await page.evaluate(() => window.ebDebug!.stateService.exportSnapshot()))).not.toMatch(/drawing-[0-9a-f]{8}-/);
    expect(page.url()).not.toContain('drawing-');
    expect(requests).toEqual([]);
});

test('saves converted GeoJSON locally and downloads only through Export', async ({page}) => {
    const requests = await localOnly(page);
    const text = '0\t0\t12.5\t"Dropped café"\r\n';
    const transfer = await page.evaluateHandle(text => {
        const data = new DataTransfer(); data.items.add(new File([text], 'dropped.txt', {type: 'text/plain'})); return data;
    }, text);
    await page.locator('body').dispatchEvent('drop', {dataTransfer: transfer});
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.locator('.cm-content')).toContainText('FeatureCollection');
    const downloads: string[] = [];
    page.on('download', download => downloads.push(download.suggestedFilename()));
    await saveEditor(page, editor, 'dropped.geojson');
    await expect(editor.getByTestId('drawing-save').getByRole('button')).toBeDisabled();
    expect(downloads).toEqual([]);
    const downloadPromise = page.waitForEvent('download');
    await editor.getByTestId('drawing-export').click();
    await page.getByTestId('drawing-export-confirm').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('dropped.geojson');
    const saved = JSON.parse(await readFile((await download.path())!, 'utf8'));
    expect(saved.type).toBe('FeatureCollection');
    expect(saved.features[0].geometry.coordinates).toEqual([0, 0, 0.125]);
    expect(saved.features[0].properties.description).toBe('Dropped café');
    if (await editor.getByTestId('drawing-save').getByRole('button').isEnabled()) await saveEditor(page, editor, 'dropped.geojson');
    await editor.getByTestId('surface-close-button').click();
    await expect(editor).toHaveCount(0);
    expect(requests).toEqual([]);
});

test('restores GeoJSON and invalid drafts after reload, then persistently removes a local map', async ({page}) => {
    const requests = await localOnly(page);
    const original = '\ufeff0\t0\t25\t"Persistent café"\r\n';
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    await page.getByLabel('Choose drawing file').setInputFiles({name: 'persistent.txt', mimeType: 'text/plain', buffer: Buffer.from(original)});
    let editor = page.locator('editor-surface[data-editor-kind="drawing"]');

    await saveEditor(page, editor, 'persistent.geojson');
    const source = editor.locator('.cm-content');
    await expect(source).toContainText('Persistent café');
    await source.fill((await source.textContent())!.replace('Persistent café', 'Accepted edit'));
    await expect.poll(async () => (await storedDocuments(page)).some(record => record.source.includes('Accepted edit'))).toBe(true);
    const accepted=(await storedDocuments(page)).find(record=>record.source.includes('Accepted edit')).source;
    await editor.locator('.cm-content').fill('unfinished coordinate draft');
    await expect(editor.getByRole('alert')).toContainText('last valid revision');
    await expect(editor.getByTestId('drawing-persistence')).toContainText('Draft kept in this browser');
    await page.reload(); await waitForAppReady(page);
    await expect(editor).toHaveCount(0);
    await expect(page.getByTestId('drawing-objects-tray')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThanOrEqual(1);
    await localMapAction(page, 'persistent.geojson', 'Edit GeoJson');
    editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.locator('.cm-content')).toHaveText('unfinished coordinate draft');

    await expect(editor.getByRole('alert')).toContainText('last valid revision');
    await editor.getByTestId('surface-close-button').click();
    await expect(editor).toHaveCount(0); // No edits since opening: Close preserves even an invalid recovery draft.
    await localMapAction(page, 'persistent.geojson', 'Edit GeoJson');
    await expect(editor.locator('.cm-content')).toHaveText('unfinished coordinate draft');
    await editor.locator('.cm-content').fill(accepted);
    await expect(editor.getByTestId('drawing-save').getByRole('button')).toBeEnabled();
    await saveEditor(page,editor,'persistent.geojson');
    const coordinateDownload = page.waitForEvent('download');
    await editor.getByTestId('drawing-export').click();
    await page.getByTestId('drawing-export-confirm').click();
    const coordinates = JSON.parse(await readFile((await (await coordinateDownload).path())!, 'utf8'));
    expect(coordinates.features[0].geometry.coordinates).toEqual([0, 0, 0.25]);
    expect(coordinates.features[0].properties.description).toBe('Accepted edit');
    if (await editor.getByTestId('drawing-save').getByRole('button').isEnabled()) await saveEditor(page, editor, 'persistent.geojson');
    await editor.getByTestId('surface-close-button').click();
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    const geojson = '{"type":"Feature","id":9007199254740993,"geometry":{"type":"Point","coordinates":[0.1,0,0]},"properties":{"name":"Persistent GeoJSON"}}\r\n';
    await page.getByLabel('Choose drawing file').setInputFiles({name:'feature.geojson',mimeType:'application/geo+json',buffer:Buffer.from(geojson)});
    await expect(editor).toHaveCount(1);
    await expect(editor.locator('.cm-content')).toContainText('9007199254740993');
    const geojsonDownload = page.waitForEvent('download');
    await editor.getByTestId('drawing-export').click();
    await page.getByTestId('drawing-export-confirm').click();
    const exported=await readFile((await (await geojsonDownload).path())!, 'utf8');
    expect(exported).toContain('\n');expect(exported).toContain('9007199254740993');
    expect(JSON.parse(exported)).toEqual(JSON.parse(geojson));
    if (await editor.getByTestId('drawing-save').getByRole('button').isEnabled()) await saveEditor(page, editor, 'feature.geojson');
    await editor.getByTestId('surface-close-button').click();
    await localMapAction(page, 'persistent.geojson', 'Remove local map');
    await page.reload(); await waitForAppReady(page);
    await page.getByTestId('maps-toggle').click();
    await expect(drawingMapRow(page, 'feature.geojson')).toBeVisible();
    await expect(drawingMapRow(page, 'persistent.geojson')).toHaveCount(0);
    expect(JSON.stringify(await page.evaluate(() => window.ebDebug!.stateService.exportSnapshot()))).not.toMatch(/drawing-[0-9a-f]{8}-/);
    expect(requests).toEqual([]);
});

test('reports unavailable browser storage and restores a drawing after a successful retry', async ({page}) => {
    await localOnly(page);
    const restoreStorage = await page.evaluateHandle(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key: string, value: string) {
            if (key.startsWith('drawingDocumentData:')) throw new DOMException('Storage full', 'QuotaExceededError');
            original.call(this, key, value);
        };
        return () => { Storage.prototype.setItem = original; };
    });
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    await page.getByLabel('Choose drawing file').setInputFiles({name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('0 0 "Recoverable"\n')});
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.locator('.cm-content')).toContainText('FeatureCollection');
    const status = page.getByRole('group').filter({hasText: 'Browser copy not updated'});
    await expect(status).toContainText('Browser copy not updated');
    await expect(editor.getByTestId('drawing-persistence')).toContainText('not updated');
    await restoreStorage.evaluate(restore => restore());
    await status.getByRole('button', {name: 'Retry browser save'}).click();
    await expect(status).toBeHidden();
    await expect(editor.getByTestId('drawing-persistence')).toContainText('Draft kept in this browser');
    await page.reload(); await waitForAppReady(page);
    await localMapAction(page, 'retry.geojson', 'Edit GeoJson');
    await expect(editor.locator('.cm-content')).toContainText('Recoverable');
});

test('keeps a live measurement responsive during a 100,000-row native import', async ({page, browserName}, testInfo) => {
    test.skip(browserName !== 'chromium', 'Capacity qualification uses the Chromium software-rendering project.');
    test.setTimeout(180000);
    const requests = await localOnly(page);
    await startDrawing(page,true);
    const widget = page.getByTestId('drawing-toolbar');
    const box = (await page.locator('canvas').first().boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.7);
    await expectDrawingPoints(page, 1);
    await page.mouse.click(box.x + box.width * 0.15, box.y + box.height * 0.7);
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.7);
    await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThanOrEqual(1);
    const uploads = await page.evaluate(() => window.ebDebug!.subsetRenderPresentation().uploadCount);
    const text = Array.from({length: 100000}, (_, index) => `${index / 1000} 0 "Record ${index}"\n`).join('');
    const transfer = await page.evaluateHandle(text => {
        const data = new DataTransfer(); data.items.add(new File([text], 'capacity.txt', {type: 'text/plain'})); return data;
    }, text);
    const start = Date.now();
    await page.locator('body').dispatchEvent('drop', {dataTransfer: transfer});
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.7);
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().uploadCount), {timeout: 3000}).toBeGreaterThan(uploads);
    const previewMs = Date.now() - start;
    await expect(page.locator('editor-surface[data-editor-kind="drawing"]')).toHaveCount(0);
    const departure = page.getByRole('dialog', {name: 'Unsaved drawing'});
    await departure.getByRole('button', {name: 'Discard', exact: true}).click({timeout: 120000});
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.locator('.cm-content')).toContainText('Record 0', {timeout: 120000});
    // CodeMirror virtualizes the formatted document; inspect its last records without mounting every line.
    await editor.locator('.cm-content').press('ControlOrMeta+End');
    await editor.locator('.cm-content').press('ArrowLeft');
    await expect(editor.locator('.cm-content')).toContainText('Record 99999', {timeout: 10000});
    await expect(editor.locator('.cm-content')).toContainText('FeatureCollection', {timeout: 10000});
    const {activeId}=await drawingAction(page,'list');
    expect((await drawingAction(page,'objects',{mapId:activeId,count:1})).total).toBe(100000);
    // Verify import capacity with the native document row count; GPU records describe the current
    // viewport.
    const timing = {rows: 100000, previewMs, importMs: Date.now() - start};
    console.info('Drawing capacity qualification:', JSON.stringify(timing));
    await testInfo.attach('drawing-capacity-timing.json', {body: JSON.stringify(timing), contentType: 'application/json'});
    expect(requests).toEqual([]);
});


test('groups local and remote maps, hides the Drawing node and retains an editable measurement after closing', async ({page}, testInfo) => {
    const requests = await localOnly(page);
    // Include one ready remote entry to verify presentation grouping without introducing data requests.
    await page.route(/\/sources(?:\?.*)?$/, async route => route.fulfill({response:await route.fetch(),json: [{mapId: 'Remote fixture', sourceId: 'remote-fixture',
        stringPoolId: 'remote-fixture', layers: {}, maxParallelJobs: 0, addOn: false, extraJsonAttachment: {},
        protocolVersion: {major: 1, minor: 0, patch: 0}}]}));
    await page.reload(); await waitForAppReady(page);
    await startDrawing(page,true);
    const widget = page.getByTestId('drawing-toolbar'), canvas = page.locator('canvas').first();
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.15, box.y + box.height * 0.35);
    await expectDrawingPoints(page, 1);
    // Wait for the live tail before the next click, including first-use shader setup in WebKit.
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.35);
    await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThanOrEqual(1);
    await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.35);
    await expectDrawingPoints(page, 2);
    await saveAndCloseToolbar(page, 'Measurement.geojson');
    await expect(page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit')).toHaveCount(0);
    await page.getByTestId('maps-toggle').click();
    const tree = page.getByTestId('map-tree-0');
    await expect(tree.getByTestId('origin:local')).toBeVisible();
    await expect(tree.getByTestId('origin:remote')).toBeVisible();
    await expect(tree.locator('p-tag').filter({hasText: 'local'})).toHaveCount(1);
    await expect(tree.getByText('Drawing', {exact: true})).toHaveCount(0);
    await resizeMapsPanel(page, 400);
    await page.getByTestId('map-filter-input').hover();
    const row = drawingMapRow(page, 'Measurement.geojson');
    await expect(row.locator('xpath=ancestor::*[@role="treeitem"][1]')).toHaveAttribute('aria-expanded', 'false');
    const trigger = row.getByRole('button', {name: /^Map actions for /});
    await trigger.click();
    const actions = page.locator('.map-row-menu:visible');
    await expect(actions.getByRole('menuitem', {name: 'Edit drawing'})).toBeVisible();
    await expect(actions.getByRole('menuitem', {name: 'Edit GeoJson'})).toBeVisible();
    await expect(actions.getByText(/coverage|service metadata/i)).toHaveCount(0);
    await actions.getByRole('menuitem', {name: 'Export GeoJSON'}).click();
    await expect(page.locator('#drawing-export-name')).toHaveValue('Measurement.geojson');
    await expect(page.locator('editor-surface[data-editor-kind="drawing"]')).toHaveCount(0);
    const fromMap = page.waitForEvent('download');
    await page.getByTestId('drawing-export-confirm').click();
    const mapDownload = await fromMap;
    expect(mapDownload.suggestedFilename()).toBe('Measurement.geojson');
    const exported = JSON.parse(await readFile((await mapDownload.path())!, 'utf8'));
    expect(exported.type).toBe('FeatureCollection');
    expect(exported.features).toHaveLength(1);
    await trigger.click();
    const before = await page.evaluate(() => window.ebDebug!.getCamera(0));
    await actions.getByRole('menuitem', {name: 'Focus on map'}).click();
    await expect.poll(() => page.evaluate(() => window.ebDebug!.getCamera(0))).not.toBe(before);
    await resizeMapsPanel(page, 720);
    await expect(trigger).toBeHidden();
    await expect(row.getByRole('button', {name: /^Focus on /})).toBeEnabled();
    await expect(row.getByRole('button', {name: 'Edit GeoJson'})).toBeVisible();
    await expect(row.getByRole('button', {name: 'Export GeoJSON'})).toBeEnabled();
    await expect(row.locator('.coverage-flags, [aria-label^="Service metadata"]')).toHaveCount(0);
    for (const control of await row.locator('.row-controls button:visible').all()) {
        const box = (await control.boundingBox())!;
        expect(box.width).toBeCloseTo(box.height, 0);
        const icon = control.locator('.pi');
        if (await icon.count()) {
            expect(await icon.evaluate(element => parseFloat(getComputedStyle(element).fontSize)))
                .toBeLessThan(box.height * 0.65);
        }
    }
    await tree.screenshot({path: testInfo.outputPath('drawing-controls.png')});
    await page.screenshot({path: testInfo.outputPath('local-datasources.png')});
    await tree.getByTestId('origin:local').getByRole('checkbox').uncheck();
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBe(0);
    await tree.getByTestId('origin:local').getByRole('checkbox').check();
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    await page.getByTestId('source-grouping-0').press('Enter');
    await expect(page.getByTestId('source-grouping-0')).toHaveAttribute('aria-pressed', 'false');
    await expect(tree.getByTestId('origin:local')).toHaveCount(0);
    await expect(drawingMapRow(page, 'Measurement.geojson')).toBeVisible();
    await page.reload(); await waitForAppReady(page);
    if (!(await tree.isVisible())) await page.getByTestId('maps-toggle').click();
    await expect(tree.getByTestId('origin:local')).toHaveCount(0); // Preference survives reload.
    await page.getByTestId('source-grouping-0').click();
    await expect(tree.getByTestId('origin:local')).toBeVisible();
    await chooseDrawingMapAction(page, 'Measurement.geojson', 'Edit drawing');
    if(await tree.isVisible())await page.getByTestId('maps-toggle').click();
    await (await revealDrawingTools(page)).getByTestId('drawing-options-toggle').click();
    await page.getByTestId('drawing-options').getByRole('menuitem', {name: 'Export GeoJSON'}).click();
    await expect(page.locator('#drawing-export-name')).toHaveValue('Measurement.geojson');
    await page.getByTestId('drawing-export-form').getByRole('button', {name: 'Cancel'}).click();
    await openDrawingEditor(page);
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.getByRole('table')).toHaveCount(0);
    await expect(editor.locator('.cm-content')).toContainText('erdblick:drawing');
    const stored = await storedDocuments(page);
    expect(stored).toHaveLength(1); expect(stored[0].schemaVersion).toBe(3); expect(stored[0].kind).toBeUndefined();
    expect(JSON.parse(stored[0].source).type).toBe('FeatureCollection');
    const downloadPromise = page.waitForEvent('download');
    await editor.getByTestId('drawing-export').click();
    await page.getByTestId('drawing-export-confirm').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('Measurement.geojson');
    expect(JSON.parse(await readFile((await download.path())!, 'utf8')).features).toHaveLength(1);
    if (await editor.getByTestId('drawing-save').getByRole('button').isEnabled()) await saveEditor(page, editor, 'Measurement.geojson');
    await editor.getByTestId('surface-close-button').click();
    await expect(editor).toHaveCount(0);
    if(!await tree.isVisible())await page.getByTestId('maps-toggle').click();
    await chooseDrawingMapAction(page, 'Measurement.geojson', 'Remove local map');
    await page.getByRole('dialog',{name:'Delete local document?'}).getByRole('button',{name:'Delete document',exact:true}).click();
    await expect(editor).toHaveCount(0);
    await expect(drawingMapRow(page, 'Measurement.geojson')).toHaveCount(0);
    expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('drawingDocumentData:')))).toBe(false);
    expect(requests).toEqual([]);
});


test('moves the compact toolbar, snaps measurements, and creates colored area, angle, pen, point, polygon and ellipse results', async ({page}, testInfo) => {
    const renderErrors: string[] = [];
    page.on('console', message => { if (message.type() === 'error') renderErrors.push(message.text()); });
    page.on('pageerror', error => renderErrors.push(error.message));
    const requests = await localOnly(page);
    await startDrawing(page,true);
    const toolbar = page.getByTestId('drawing-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(page.getByRole('dialog').filter({has: toolbar})).toHaveCount(0);
    // The later right angle reuses the same pixels as the Shift-constrained line.
    // Keep angular snapping, but don't pull those clicks onto the previous geometry.
    const geometrySnap = toolbar.getByRole('button', {name: 'Snap to geometry', exact: true});
    await expect(geometrySnap).toHaveAttribute('aria-pressed', 'true');
    await geometrySnap.click();
    await expect(geometrySnap).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button',{name:'Toggle Objects tray',exact:true}).click();
    await toolbar.getByRole('button',{name:'Undock drawing toolbar'}).click();
    await expect(toolbar.getByTestId('drawing-toolbar-grip')).toBeVisible();
    const before = (await toolbar.boundingBox())!;
    expect(before.height).toBeLessThan(160);
    // Put the toolbar at the right edge, leaving all drawing gestures unobstructed.
    const handle = (await toolbar.getByTestId('drawing-toolbar-grip').boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down(); await page.mouse.move(handle.x + handle.width / 2 - 480, handle.y + handle.height / 2 + 40, {steps: 12}); await page.mouse.up();
    await expect.poll(async () => (await toolbar.boundingBox())!.x).toBeLessThan(before.x - 100);
    const colorPicker = toolbar.getByRole('button', {name: 'New object color', exact: true});
    await expect(colorPicker).toBeEnabled();
    const initialColor = await colorPicker.evaluate(element => getComputedStyle(element.querySelector('.color-swatch')!).backgroundColor);
    await colorPicker.press('Space');
    await expect(page.locator('.p-colorpicker-panel')).toBeInViewport({ratio: 1});
    await page.locator('.p-colorpicker-color-selector').click({position: {x: 75, y: 75}});
    await expect(colorPicker.locator('.color-swatch')).not.toHaveCSS('background-color', initialColor);
    const pickedColor = await colorPicker.evaluate(element => {
        const rgb = getComputedStyle(element.querySelector('.color-swatch')!).backgroundColor.match(/\d+/g)!;
        return '#' + rgb.slice(0, 3).map(value => Number(value).toString(16).padStart(2, '0')).join('');
    });
    await page.keyboard.press('Escape');
    await expect(page.locator('.p-colorpicker-panel')).toBeHidden();
    await expect(toolbar.getByRole('button', {name: 'Finish drawing', exact: true})).toBeVisible();
    const box = (await page.locator('canvas').first().boundingBox())!;
    // The floating palette's measured placement differs across browser engines.
    // Keep gestures in the unobstructed strip to its left, including live tails.
    const drawingWidth = Math.min(box.width * .3, (await toolbar.boundingBox())!.x - box.x - 24);
    expect(drawingWidth).toBeGreaterThan(200);
    const a = {x: box.x + drawingWidth * .35, y: box.y + box.height * .4};
    const b = {x: box.x + drawingWidth * .85, y: box.y + box.height * .4};
    const c = {x: b.x, y: box.y + box.height * .25};
    const click = async (point: {x: number; y: number}, count: number) => {
        await page.mouse.move(point.x, point.y);
        await page.mouse.click(point.x, point.y);
        await expectDrawingPoints(page, count);
        await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    };
    await click(a, 1);
    await page.mouse.move(b.x, b.y - 25);
    await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
    await page.keyboard.down('Shift');
    await expect(toolbar.getByRole('toolbar')).toHaveAccessibleDescription(/45°/);
    await click({x: b.x, y: b.y - 25}, 2);
    await page.keyboard.up('Shift');
    await expect(toolbar.getByRole('toolbar')).not.toHaveAccessibleDescription(/45°/);
    await toolbar.getByRole('button', {name: 'Finish drawing', exact: true}).click();
    // A single segment carries its distance. A path total appears after a second segment.
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().labels)).toBe(1);
    await expect.poll(() => page.evaluate(() => {
        const queue = window.ebDebug!.subsetRenderQueue();
        return queue.queued + queue.inFlight + queue.ready;
    })).toBe(0);
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => window.ebDebug!.subsetRenderPresentation().fatalPresentationFailures)).toBe(0);
    // Capture the rendered Deck labels in this artifact.
    await page.mouse.move(0, 0);
    await page.screenshot({path: testInfo.outputPath('drawing-toolbar-distance-labels.png')});
    await selectTool(page,'area');
    await click(a, 1); await click(b, 2); await page.mouse.move(c.x, c.y);
    await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
    await click(c, 3); await toolbar.getByRole('button', {name: 'Finish drawing', exact: true}).click();
    await selectTool(page,'angle');
    await click(a, 1); await click(b, 2); await click(c, 3);
    await expect.poll(async () => (await currentDrawingMetrics(page)).anglesDegrees.at(-1)).toBeCloseTo(90, 1);
    for (const mode of ['polygon', 'ellipse', 'point']) {
        await toolbar.getByTestId('drawing-tool-' + mode).click();
        await expect(toolbar.getByTestId('drawing-tool-' + mode)).toHaveAttribute('aria-pressed','true');
        await expectDrawingPoints(page, 0);
        await click(a, 1);
        if (mode !== 'point') await click(c, 2);
        if (mode === 'polygon') await click(b, 3);
    }
    await toolbar.getByTestId('drawing-tool-pen').click();
    await expect(toolbar.getByTestId('drawing-tool-pen')).toHaveAttribute('aria-pressed','true');
    const cameraBeforePen = await page.evaluate(() => window.ebDebug!.getCamera(0));
    await page.mouse.move(a.x, a.y); await page.mouse.down();
    await page.mouse.move(b.x, b.y, {steps: 20}); await page.mouse.move(c.x, c.y, {steps: 20}); await page.mouse.up();
    await expect(toolbar.getByTestId('drawing-tool-select')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => window.ebDebug!.getCamera(0))).toBe(cameraBeforePen);
    await saveAndCloseToolbar(page, 'All tools.geojson');
    await expect(page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit')).toHaveCount(0);
    const results = await storedDocuments(page);
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0].source).features).toHaveLength(7);
    for (const record of results) {
        const collection = JSON.parse(record.source);
        expect(collection.type).toBe('FeatureCollection');
        expect(collection.features.length).toBeGreaterThan(0);
        expect(collection.features.every((feature: {properties: {color: string}}) => feature.properties.color === pickedColor)).toBe(true);
    }
    const features = JSON.parse(results[0].source).features;
    expect(features.every((f: any) => f.geometry === null)).toBe(true);
    expect(features.filter((f: any) => ['polygon','ellipse'].includes(f['erdblick:drawing'].kind))).toHaveLength(3);
    expect(features.some((f: any) => f['erdblick:drawing'].kind === 'polyline')).toBe(true);
    expect(renderErrors).toEqual([]);
    await page.reload(); await waitForAppReady(page);
    await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().activeContributions)).toBeGreaterThanOrEqual(1);
    expect(requests).toEqual([]);
});


test('keeps the compact toolbar reachable after dragging, reload and a narrow viewport', async ({page}, testInfo) => {
    await localOnly(page);
    await startDrawing(page,true);
    const toolbar = page.getByTestId('drawing-toolbar'), grip = toolbar.getByTestId('drawing-toolbar-grip');
    await page.getByRole('button',{name:'Toggle Objects tray',exact:true}).click();
    await toolbar.getByRole('button',{name:'Undock drawing toolbar'}).click();
    await expect(toolbar.getByTestId('drawing-toolbar-grip')).toBeVisible();
    const before = (await toolbar.boundingBox())!;
    expect(before.height).toBeLessThan(160);
    const camera = await page.evaluate(() => window.ebDebug!.getCamera(0));
    await grip.focus();
    await grip.press('Alt+ArrowLeft');
    await expect.poll(async () => Math.round((await toolbar.boundingBox())!.x)).toBe(Math.round(before.x - 10));
    const handle = (await grip.boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down(); await page.mouse.move(500, 120, {steps: 8}); await page.mouse.up();
    const moved = (await toolbar.boundingBox())!;
    expect(moved.x).toBeLessThan(before.x - 100);
    expect(moved.x + moved.width).toBeLessThanOrEqual(1592);
    await expectDrawingPoints(page, 0);
    expect(await page.evaluate(() => window.ebDebug!.getCamera(0))).toBe(camera);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('drawingToolbarPosition'))).not.toBeNull();
    expect(JSON.stringify(await page.evaluate(() => window.ebDebug!.stateService.exportSnapshot()))).not.toContain('drawingToolbarPosition');
    await expect.poll(async()=>(await storedDocuments(page)).length).toBe(1);
    await page.reload(); await waitForAppReady(page);
    await expect(toolbar).toBeVisible();
    await expect(page.getByTestId('drawing-objects-tray')).toHaveClass(/collapsed/);
    await expect.poll(async () => Math.round((await toolbar.boundingBox())!.x)).toBe(Math.round(moved.x));
    await expect.poll(async () => Math.round((await toolbar.boundingBox())!.y)).toBe(Math.round(moved.y));
    await page.setViewportSize({width: 360, height: 640});
    await expect.poll(async () => {
        const box = (await toolbar.boundingBox())!;
        return box.x >= 8 && box.y >= 8 && box.x + box.width <= 352 && box.y + box.height <= 632;
    }).toBe(true);
    expect((await toolbar.boundingBox())!.height).toBeLessThan(240);
    // Exercise the bottom corner too, where the map compass, attribution and coordinates live.
    const narrowGrip = (await grip.boundingBox())!;
    await page.mouse.move(narrowGrip.x + narrowGrip.width / 2, narrowGrip.y + narrowGrip.height / 2);
    await page.mouse.down(); await page.mouse.move(355, 635, {steps: 8}); await page.mouse.up();
    const controls = toolbar.locator('button, input');
    expect(await controls.evaluateAll(elements => elements.every(element => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }))).toBe(true);
    await selectTool(page,'area');
    await expect(toolbar.getByTestId('drawing-measurements-toggle')).toHaveAttribute('aria-pressed','true');
    const colorPicker = toolbar.getByRole('button', {name: 'New object color', exact: true});
    await colorPicker.click();
    await expect(page.locator('.p-colorpicker-panel')).toBeInViewport({ratio: 1});
    await page.keyboard.press('Escape');
    await expect(page.locator('.p-colorpicker-panel')).toBeHidden();
    await toolbar.getByTestId('drawing-measurements-settings').click();
    await expect(page.getByRole('combobox',{name:'Drawing measurement units'})).toBeInViewport();
    await page.getByRole('combobox',{name:'Drawing measurement units'}).press('Escape');
    await expect(page.locator('.p-popover')).toBeHidden();
    await expect(toolbar.getByRole('button', {name: 'Finish drawing', exact: true})).toBeVisible();
    await page.mouse.move(0, 0);
    await page.screenshot({path: testInfo.outputPath('drawing-toolbar-narrow.png')});
    await page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit').click();
    await expect(page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit')).toHaveCount(0);
    await expect(page.getByRole('dialog', {name: 'Unsaved drawing'})).toHaveCount(0);
});

test('renders original local vertices independently of polygon outline and fill', async ({page}) => {
    const requests = await localOnly(page);
    await fileMenu(page, 'Import GeoJSON / coordinates file');
    const feature = {type: 'Feature', properties: {color: '#ef2391'}, geometry: {
        type: 'Polygon', coordinates: [[[0,0],[0.5,0],[0,0.5],[0,0]]]
    }};
    await page.getByLabel('Choose drawing file').setInputFiles({
        name: 'Triangle.geojson', mimeType: 'application/geo+json', buffer: Buffer.from(JSON.stringify(feature))
    });
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await editor.getByTestId('surface-close-button').click();
    const scene = () => page.evaluate(() => window.ebDebug!.subsetRenderPresentation());
    await expect.poll(async () => (await scene()).materials).toBeGreaterThan(0);
    if (!await page.getByTestId('map-tree-0').isVisible()) await page.getByTestId('maps-toggle').click();
    const item = drawingMapRow(page, 'Triangle.geojson').locator('xpath=ancestor::*[@role="treeitem"][1]');
    await expect(item).toHaveAttribute('aria-expanded', 'false');
    await expect(item.locator('.style-preset-row')).toBeHidden();
    await item.locator(':scope > .p-tree-node-content .p-tree-node-toggle-button').click();
    const sheet = item.locator('.style-preset-row').filter({hasText: 'Drawing style'});
    const toggle = sheet.getByRole('button', {name: 'Options for Drawing', exact: true});
    const color = item.getByRole('textbox', {name: 'Default', exact: true});
    await expect(color).toBeVisible();
    await expect(sheet.getByRole('button', {name: 'Edit style sheet Drawing', exact: true})).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(color).toHaveCount(0);
    await toggle.click();
    await expect(color).toBeVisible();
    const option = (name: string) => item.locator('[data-testid$="-' + name + '"] input');
    const outline = option('drawingPolygonOutlines'), fill = option('drawingPolygonFill');
    await expect(outline).toBeChecked();
    await expect(fill).toBeChecked();
    await outline.uncheck();
    // An empty local subset can still be registered. Count painted materials.
    await expect.poll(async () => (await scene()).materials).toBe(1);
    await fill.uncheck();
    await expect.poll(async () => (await scene()).materials, {timeout: 10000}).toBe(0);
    await page.getByTestId('map-display-options-button-0').click();
    const vertices = page.getByRole('switch', {name: 'Vertices', exact: true});
    await vertices.click();
    await expect.poll(async () => (await scene()).materials, {timeout: 10000}).toBeGreaterThan(0);
    await vertices.click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await scene()).materials, {timeout: 10000}).toBe(0);
    await outline.check();
    await expect.poll(async () => (await scene()).materials, {timeout: 10000}).toBeGreaterThan(0);
    expect((await scene()).fatalPresentationFailures).toBe(0);
    expect(requests).toEqual([]);
});
