import {drawingAction,startDrawing} from '../utils/drawing-helpers';
import {expect, test} from '../fixtures/test';
import {navigateToStateSnapshotRoot, openMainMenu, waitForAppReady} from '../utils/ui-helpers';
import type {Page} from '@playwright/test';

test.use({stateSnapshot: 'location_navigation', stateSnapshotOnce: true, actionTimeout: 20000});

/** Use the public document actions to observe accepted state without driving tool internals. */
async function drawingState(page: Page, mapId?: string): Promise<any> {
    let result: any;
    await expect(async () => {
        const outcome = await page.evaluate(async ({mapId}) => {
            try {
                return {ok: true, value: await window.ebDebug.executeAction(
                    mapId ? 'viewer_drawing_objects' : 'viewer_drawing_list', mapId ? {mapId} : {})};
            } catch (error) {
                // A committed revision may advance during a paged read. Keep Firefox's
                // evaluation wrapper from reporting the retriable rejection as a page error.
                return {ok: false, error: String(error)};
            }
        }, {mapId});
        if (!outcome.ok) throw new Error(outcome.error);
        result = outcome.value;
    }).toPass({timeout: 10000});
    return result;
}

/** This scene uses native local sources and the real bundled drawing style. */
async function openScene(page: Page): Promise<void> {
    await page.route(/\/sources(?:\?.*)?$/, async route => route.fulfill({response: await route.fetch(), json: []}));
    await navigateToStateSnapshotRoot(page);
}

/** Start the same distance preset exposed by the ordinary File menu. */
async function startDistance(page: Page): Promise<void> {
    await startDrawing(page,true);
    await expect(page.getByTestId('drawing-toolbar')).toBeVisible();
}

/** Place a short line away from the floating toolbar and Objects tray. */
async function drawLine(page: Page): Promise<{x: number; y: number}> {
    const bounds = (await page.locator('canvas').first().boundingBox())!;
    const start = {x: bounds.x + bounds.width * .2, y: bounds.y + bounds.height * .4};
    await page.mouse.click(start.x, start.y);
    await expect(page.getByTestId('measurement-points')).toHaveText('1 positions');
    await page.mouse.click(start.x + 100, start.y + 40);
    await expect(page.getByTestId('measurement-points')).toHaveText('2 positions');
    return start;
}

test('hands inspection back on pause and applies tool cursors without the 3D navigation target', async ({page}) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openScene(page);
    await page.getByRole('button', {name: '3D', exact: true}).click();
    const menu = await openMainMenu(page, 'File');
    await menu.getByRole('menuitem', {name: /Import GeoJSON \/ coordinates file$/}).click();
    await page.getByLabel('Choose drawing file').setInputFiles({name: 'inspection.txt', mimeType: 'text/plain',
        buffer: Buffer.from('0 0 "Inspection target"\n')});
    const editor = page.locator('editor-surface[data-editor-kind="drawing"]');
    await expect(editor.getByTestId('drawing-save').getByRole('button')).toBeDisabled();
    await editor.getByTestId('surface-close-button').click();
    await expect(editor).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.ebDebug.subsetRenderPresentation().activeContributions)).toBeGreaterThan(0);
    const canvas = page.locator('canvas').first(), bounds = (await canvas.boundingBox())!;
    const center = {x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2};
    const target = page.getByTestId('navigation-target-overlay');
    await page.mouse.move(center.x, center.y);
    await expect(target).toHaveAttribute('data-navigation-state', 'hover');
    await expect(canvas).toHaveCSS('cursor', 'pointer');

    await startDistance(page);
    await expect(canvas).toHaveCSS('cursor', 'crosshair');
    await page.mouse.move(center.x, center.y);
    await expect(target).toHaveAttribute('data-navigation-state', 'clear');
    await expect(target).toBeHidden();
    const start = await drawLine(page);
    await page.keyboard.press('Escape');
    const toolbar = page.getByTestId('drawing-toolbar');
    await expect(toolbar.getByTestId('drawing-tool-select')).toHaveAttribute('aria-pressed','true');
    await page.mouse.move(center.x, center.y);
    await expect(target).toHaveAttribute('data-navigation-state', 'hover');
    await expect(canvas).toHaveCSS('cursor', 'pointer');
    await page.mouse.click(center.x, center.y);
    await expect(page.getByTestId('inspection-panel')).toHaveCount(0);
    await expect(page.getByTestId('measurement-points')).toHaveText('2 positions');

    await page.evaluate(()=>window.ebDebug!.executeAction('viewer_drawing_tool',{action:'start'}));
    await expect(canvas).toHaveCSS('cursor', 'crosshair');
    await expect(target).toBeHidden();
    await page.mouse.click(start.x - 60, start.y + 100);
    await expect(page.getByTestId('measurement-points')).toHaveText('3 positions');
    await toolbar.getByTestId('drawing-tool-annotation').click();
    await expect(canvas).toHaveCSS('cursor', 'text');
    await page.mouse.move(center.x, center.y);
    await expect(target).toBeHidden();
    expect(errors).toEqual([]);
});

test('keeps an implicit draft out of Maps through recovery and promotes it only after Save', async ({page}) => {
    await openScene(page);
    await startDistance(page);
    const bounds = (await page.locator('canvas').first().boundingBox())!;
    const start = {x: bounds.x + bounds.width * .2, y: bounds.y + bounds.height * .4};
    await page.mouse.click(start.x, start.y);
    await expect(page.getByTestId('measurement-points')).toHaveText('1 positions');
    await page.getByRole('button', {name: 'Finish drawing', exact: true}).click();
    await expect.poll(async () => (await drawingState(page)).documents.length).toBe(1);
    const draft = (await drawingState(page)).documents[0];
    expect(draft.saved).toBe(false);
    await page.getByTestId('maps-toggle').click();
    await expect(page.getByRole('button', {name: 'Edit ' + draft.name, exact: true})).toHaveCount(0);
    await page.getByTestId('maps-toggle').click();

    await page.reload();
    await waitForAppReady(page);
    await expect.poll(async () => (await drawingState(page)).documents.length).toBe(1);
    await page.getByTestId('maps-toggle').click();
    await expect(page.getByRole('button', {name: 'Edit ' + draft.name, exact: true})).toHaveCount(0);
    await page.getByTestId('maps-toggle').click();
    await drawingAction(page,'tool',{action:'configure',mode:'select'});
    await page.getByTestId('drawing-tool-polyline').click(); // Resume the recovered draft; File > New is independent.
    await expect(page.getByTestId('measurement-points')).toHaveText('1 positions');
    await page.mouse.click(start.x + 100, start.y + 40);
    await expect(page.getByTestId('measurement-points')).toHaveText('2 positions');
    await expect.poll(async () => (await drawingState(page, draft.mapId)).total).toBe(1);
    await page.getByRole('button', {name: 'Save document', exact: true}).click();
    const dialog = page.getByRole('dialog', {name: 'Save document', exact: true});
    await dialog.getByLabel('Name', {exact: true}).fill('Saved measurement');
    await dialog.getByTestId('drawing-save-confirm').click();
    await expect(dialog).toBeHidden();
    const saved = (await drawingState(page)).documents;
    expect(saved).toHaveLength(1);
    expect(saved[0].mapId).toBe(draft.mapId);
    expect(saved[0].saved).toBe(true);
    await page.getByTestId('maps-toggle').click();
    await expect(page.getByRole('button', {name: 'Edit Saved measurement', exact: true})).toBeVisible();
});

test('edits on the first selection, cancels captured drags and resumes the same object', async ({page}) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openScene(page);
    await startDistance(page);
    const start = await drawLine(page), canvas = page.locator('canvas').first();
    const toolbar = page.getByTestId('drawing-toolbar');
    await toolbar.getByRole('button', {name: 'Finish drawing', exact: true}).click();
    await page.getByTestId('drawing-objects-tray').getByRole('button', {name: 'Edit object in map', exact: true}).click();
    await expect(canvas).toHaveCSS('cursor', 'default');
    const mapId = (await drawingState(page)).documents[0].mapId;
    const before = await drawingState(page, mapId);
    await toolbar.getByTestId('drawing-tool-select').click();
    await page.mouse.move(start.x, start.y);
    await expect(canvas).toHaveCSS('cursor', 'pointer');
    await page.mouse.click(start.x, start.y);
    await expect(page.getByTestId('inspection-panel')).toHaveCount(0);
    await expect(page.getByTestId('drawing-helper')).toHaveCount(1);
    expect((await drawingAction(page,'state')).active).toBe(true);
    expect((await drawingState(page, mapId)).revision).toBe(before.revision);

    await canvas.focus();await page.keyboard.press('Escape');
    await expect(page.getByTestId('drawing-helper')).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('drawing-helper')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await expect(canvas).toHaveCSS('cursor', 'grabbing');
    await page.mouse.move(start.x + 30, start.y + 20);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    expect((await drawingState(page, mapId)).revision).toBe(before.revision);
    // Escape first cancels the gesture; a second Escape dismisses its helper.
    if(await page.getByTestId('drawing-helper').count())await page.keyboard.press('Escape');
    await expect(page.getByTestId('drawing-helper')).toHaveCount(0);

    await page.getByTestId('drawing-objects-tray').getByRole('button', {name: 'Edit object in map', exact: true}).click();
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await expect(canvas).toHaveCSS('cursor', 'grabbing');
    await page.mouse.move(start.x + 45, start.y + 30, {steps: 8});
    await page.mouse.up();
    await expect.poll(async () => (await drawingState(page, mapId)).revision).toBeGreaterThan(before.revision);
    await expect(canvas).not.toHaveCSS('cursor', 'grabbing');
    expect(errors).toEqual([]);
});
