import {basename} from 'node:path';
import {expect, test} from '../fixtures/test';
import {requireMapSource} from '../utils/backend-helpers';
import {countRenderedColors} from '../utils/rendered-pixels';
import {closeLayerDialog, dismissSurveyIfPresent, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: 'split_selections'});
test.skip(basename(process.env['EB_MAPGET_CONFIG'] ?? '') !== 'mapget-split-grid.yaml',
    'Requires the two native maps in mapget-split-grid.yaml. CI runs this fixture on all three browsers.');

test('equal road IDs from different maps retain their own side and inspector color', async ({page, request, browserName}, testInfo) => {
    await requireMapSource(request, 'TestMap', 'WayLayer');
    await requireMapSource(request, 'TestMapRight', 'WayLayer');
    if (browserName === 'webkit') {
        // WebKit can discard an idle view's drawing buffer before a still screenshot reads it.
        await page.addInitScript(() => {
            const canvas = HTMLCanvasElement.prototype;
            canvas.getContext = new Proxy(canvas.getContext, {
                apply(getContext, element, args) {
                    if (args[0] === 'webgl2') {
                        args[1] = {...args[1], preserveDrawingBuffer: true};
                    }
                    return Reflect.apply(getContext, element, args);
                }
            });
        });
    }
    await page.goto('/');
    await waitForAppReady(page);
    await dismissSurveyIfPresent(page);
    await closeLayerDialog(page);
    const feature = await page.evaluate(async () => {
        const debug = window.ebDebug!;
        const tileId = debug.coreLib().getTileIdFromPosition(11, 48, 13);
        const featureId = `DevSrc-Road.${tileId}.1000`;
        const mapTileKey = debug.mapTileKey('TestMap', 'WayLayer', tileId);
        await debug.executeAction('viewer_inspect', {features: [{mapTileKey, featureId}], newPanel: true, color: '#8f52ff'});
        await debug.executeAction('viewer_navigate', {viewId: '0', target: {features: [{mapTileKey, featureId}]}});
        return {tileId, featureId};
    });
    const palette = [[143,82,255], [255,18,18]];
    const colors = (view: number) => countRenderedColors(page, view, palette);
    await page.mouse.move(0, 0);
    await expect.poll(async () => (await colors(0))[0], {timeout: 30000}).toBeGreaterThan(50);
    expect(await colors(1)).toEqual([0, 0]);
    const first = page.locator('inspection-panel[data-panel-id="0"]');
    await expect(first.locator('p-colorpicker input')).toHaveCSS('background-color', 'rgb(143, 82, 255)');
    await first.locator('.app-surface-header-title').click();
    await expect(first.locator('.app-surface-header-title .material-symbols-outlined')).toHaveText('lock');
    await page.evaluate(async feature => {
        const debug = window.ebDebug!;
        await debug.executeAction('viewer_inspect', {features: [{mapTileKey: debug.mapTileKey('TestMapRight', 'WayLayer', feature.tileId),
            featureId: feature.featureId}], newPanel: true, color: '#ff1212'});
    }, feature);
    await expect(page.locator('inspection-panel')).toHaveCount(2);
    const second = page.locator('inspection-panel[data-panel-id="1"]');
    await expect(second.locator('p-colorpicker input')).toHaveCSS('background-color', 'rgb(255, 18, 18)');
    await page.mouse.move(0, 0);
    await expect(async () => {
        const left = await colors(0);
        const right = await colors(1);
        expect(left[0]).toBeGreaterThan(50);
        expect(left[1]).toBe(0);
        expect(right[0]).toBe(0);
        expect(right[1]).toBeGreaterThan(50);
    }).toPass({timeout: 30000});
    const screenshot = testInfo.outputPath('split-selection-colors.png');
    await page.screenshot({path: screenshot});
    await testInfo.attach('split-selection-colors', {path: screenshot, contentType: 'image/png'});
});
