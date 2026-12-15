import {createDeckMapViewport,altitudeToZoom} from '../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter';
import {expect,type Page} from '@playwright/test';
import {navigateToStateSnapshotRoot,openLocationPreferences,openMainMenu} from './ui-helpers';

export function expectDrawingPoints(page: Page, count: number) {
    return expect(page.getByRole('toolbar', {name: 'Drawing tools'})).toHaveAccessibleDescription(
        new RegExp(`\\b${count} positions?\\b`)
    );
}

/** The shared AppDialog handles have a narrow L-shaped hit area along the bottom and side. */
export async function resizeDrawingTray(page: Page, corner: 'sw'|'se', dy: number, dx = 0) {
    const tray = page.getByTestId('drawing-objects-tray');
    const before = (await tray.boundingBox())!;
    const handle = (await tray.locator('[data-resize-corner="' + corner + '"]').boundingBox())!;
    const x = handle.x + handle.width / 2, y = handle.y + handle.height - 3;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, {steps: 4});
    await page.mouse.up();
    await expect.poll(async () => Math.round((await tray.boundingBox())!.height - before.height),
        {timeout: 8000}).toBe(dy);
}

/** Resolve the outgoing document before a UI switch. */
export async function saveOutgoingDrawing(page: Page, name: string) {
    await page.getByRole('dialog', {name: 'Unsaved drawing'}).getByRole('button', {name: 'Save', exact: true}).click();
    await page.locator('#drawing-save-name').fill(name);
    await page.getByTestId('drawing-save-confirm').click();
    await expect(page.locator('#drawing-save-name')).toHaveCount(0);
}

/** Reveal compact controls only when the next operation needs the strip. */
export async function revealDrawingTools(page: Page) {
    const launcher = page.getByTestId('drawing-launcher');
    if (await launcher.isVisible() && await launcher.getAttribute('aria-expanded') === 'false')
        await launcher.click();
    const toolbar = page.getByTestId('drawing-toolbar');
    await expect(toolbar).toBeVisible();
    return toolbar;
}

/** Create an independent document through File, then optionally enable its measurement defaults. */
export async function startDrawing(page:Page,measurements=false, outgoingName?:string):Promise<void>{
    const previous=(await drawingAction(page,'list')).activeId;
    const menu=await openMainMenu(page,'File');
    await menu.getByRole('menuitem',{name:/New drawing \/ measurement$/}).click();
    if (outgoingName) await saveOutgoingDrawing(page, outgoingName);
    await expect.poll(async()=>(await drawingAction(page,'list')).activeId).not.toBe(previous);
    await expect.poll(async () => (await drawingAction(page, 'state')).active).toBe(true);
    if(measurements){
        const toolbar = await revealDrawingTools(page);
        const toggle=toolbar.getByTestId('drawing-measurements-toggle');
        if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
    }
}

export function drawingMapRow(page: Page, name: string) {
    return page.getByTestId('map-tree-0').locator('.map-tree-row').filter({
        has: page.locator('.map-tree-title label').filter({hasText: name})
    });
}

/** Use the presentation available at the current Maps panel width. */
export async function chooseDrawingMapAction(page: Page, name: string, action: 'Edit drawing' | 'Remove local map') {
    const row = drawingMapRow(page, name);
    await row.hover();
    const direct = row.getByRole('button', {name: (action === 'Edit drawing' ? 'Edit ' : 'Delete ') + name, exact: true});
    if (await direct.isVisible()) {
        await direct.click();
    } else {
        await row.getByRole('button', {name: /^Map actions for /}).click();
        await page.getByRole('menuitem', {name: action, exact: true}).click();
    }
}

/** Open the raw editor through the workspace action. */
export async function openDrawingEditor(page:Page):Promise<void>{
    await (await revealDrawingTools(page)).getByTestId('drawing-options-toggle').click();
    await page.getByRole('menuitem',{name:'Edit GeoJson',exact:true}).click();
    await expect(page.locator('editor-surface[data-editor-kind="drawing"] .cm-content')).toBeVisible();
}

/** Reveal a restored file through its public map-tree menu. */
export async function localMapAction(page: Page, name: string, action: 'Edit GeoJson' | 'Remove local map'): Promise<void> {
    if (!(await page.getByTestId('map-tree-0').isVisible())) await page.getByTestId('maps-toggle').click();
    await chooseDrawingMapAction(page, name, action === 'Edit GeoJson' ? 'Edit drawing' : 'Remove local map');
    if (action === 'Remove local map') {
        await page.getByRole('dialog', {name: 'Delete local document?'})
            .getByRole('button', {name: 'Delete document', exact: true}).click();
    }
    if (await page.getByTestId('map-tree-0').isVisible()) await page.getByTestId('maps-toggle').click();
    if (action === 'Edit GeoJson') {
        await expect(page.locator('editor-surface[data-editor-kind="drawing"]')).toHaveCount(0);
        await openDrawingEditor(page);
    }
}

/** Scene counters include every source. Start with an empty catalog so only drawings contribute. */
export async function openLocalDrawings(page: Page): Promise<void> {
    await page.route(/\/sources(?:\?.*)?$/, async route => route.fulfill({response: await route.fetch(), json: []}));
    await navigateToStateSnapshotRoot(page);
}

/** Use the native owner; retry only revision races on unversioned reads. */
export async function drawingAction(page:Page,name:string,input:Record<string,unknown>={}):Promise<any>{
    let result:any;
    for(let attempt=0;attempt<20;++attempt){
        result=await page.evaluate(async({name,input})=>{
            try{return {value:await window.ebDebug!.executeAction('viewer_drawing_'+name,input)};}
            catch(error){return {error:String(error)};}
        },{name,input});
        if(!['objects','read'].includes(name)||input['revision']!==undefined||!result.error?.includes('Document changed during read'))break;
        await page.waitForTimeout(25);
    }
    if(result.error)throw new Error(result.error);return result.value;
}

/** Retry the complete bounded read if an accepted edit changes its revision. */
export async function readDrawingFeature(page:Page,mapId:string,objectId:string):Promise<any>{
    let value:any;
    await expect(async()=>{
        let part=await drawingAction(page,'read',{mapId,objectId}),text=part.text;const revision=part.revision;
        while(part.nextOffset!==null){part=await drawingAction(page,'read',{mapId,objectId,revision,offset:part.nextOffset});text+=part.text;}
        value=JSON.parse(text).feature;
    }).toPass({timeout:10000});
    return value;
}

/** Measurement presentation stays in Deck, without duplicate HTML readouts. */
export function drawingLabelCount(page:Page):Promise<number>{
    return page.evaluate(()=>window.ebDebug!.subsetRenderPresentation().labels);
}

/** Read the most recently placed object's metrics through the native bounded branch API. */
export async function currentDrawingMetrics(page:Page):Promise<any>{
    const {activeId}=await drawingAction(page,'list');
    const {rows,revision}=await drawingAction(page,'objects',{mapId:activeId});
    const {branch}=await drawingAction(page,'branch',{mapId:activeId,objectId:rows.at(-1).id,revision,count:1});
    return branch.object.metrics;
}

/** Use the persisted per-view preference through its visible control. */
export async function setMapScalePreference(page:Page,viewIndex:number,enabled:boolean):Promise<void>{
    const preferences=await openLocationPreferences(page);
    await preferences.getByRole('tab',{name:'General',exact:true}).click();
    await preferences.getByTestId('map-scale-preference-'+viewIndex).locator('input').setChecked(enabled);
    await preferences.getByRole('button',{name:/Close$/}).last().click();
}

/** Project a known source control using the same camera conversion as the Deck view. */
export async function drawingScreenPosition(page: Page, position: number[]): Promise<{x: number; y: number}> {
    const bounds = (await page.locator('canvas').first().boundingBox())!;
    const state = await page.evaluate(() => ({
        camera: JSON.parse(window.ebDebug!.getCamera(0)!),
        position: window.ebDebug!.viewSettings.cameraViewDataState.getValue(0).position,
        flat: window.ebDebug!.viewSettings.mode2dState.getValue(0)
    }));
    const [lon, lat, alt] = state.camera.position,
        rad = 180 / Math.PI;
    const zoom = altitudeToZoom(alt, lat * rad, bounds.height);
    const view = createDeckMapViewport(
        {
            longitude: lon * rad,
            latitude: lat * rad,
            position: state.position,
            zoom,
            pitch: state.flat ? 0 : state.camera.orientation.pitch * rad + 90,
            bearing: state.flat ? 0 : state.camera.orientation.heading * rad
        },
        bounds.width,
        bounds.height,
        state.flat
    );
    const pixel = view.project(state.flat ? [position[0], position[1], 0] : position);
    return {x: bounds.x + pixel[0], y: bounds.y + pixel[1]};
}

/** Check the red stroke itself against the projection used by the control handles. */
export async function expectDrawingStroke(page: Page, points: number[][], path: string): Promise<void> {
    const canvas = page.locator('canvas').first();
    const bounds = (await canvas.boundingBox())!;
    const projected = await Promise.all(points.map(point => drawingScreenPosition(page, point)));
    const pixels = projected.map(p => [Math.round(p.x - bounds.x), Math.round(p.y - bounds.y)]);
    await expect
        .poll(
            async () => {
                const screenshot = await canvas.screenshot({path, scale: 'css'});
                return page.evaluate(
                    async ({base64, pixels}) => {
                        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
                        const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/png'}));
                        const canvas = document.createElement('canvas');
                        canvas.width = bitmap.width;
                        canvas.height = bitmap.height;
                        const context = canvas.getContext('2d')!;
                        context.drawImage(bitmap, 0, 0);
                        bitmap.close();
                        return pixels.map(([x, y]) => {
                            const data = context.getImageData(x - 5, y - 5, 11, 11).data;
                            for (let i = 0; i < data.length; i += 4) {
                                if (data[i] > 200 && data[i + 1] < 90 && data[i + 2] < 60) return true;
                            }
                            return false;
                        });
                    },
                    {base64: screenshot.toString('base64'), pixels}
                );
            },
            {timeout: 15000}
        )
        .toEqual(points.map(() => true));
}
