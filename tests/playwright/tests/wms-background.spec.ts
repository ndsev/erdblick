import type {Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {expect, test} from '../fixtures/test';
import {countRenderedColors} from '../utils/rendered-pixels';
import {dismissSurveyIfPresent, openLayerDialog, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

async function greenPixels(page: Page): Promise<number> {
    return (await countRenderedColors(page, 0, [[20, 180, 90]]))[0];
}

test('configured WMS initializes, draws, pans and survives projection changes', async ({page}) => {
    const png = await readFile('tests/playwright/fixtures/wms-green.png');
    const capabilities = await readFile('tests/playwright/fixtures/wms-capabilities.xml', 'utf8');
    const requests: URL[] = [];
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {if (message.type() === 'error') errors.push(message.text());});
    await page.route('**/static-config/config.json', async route => {
        const response = await route.fetch();
        const config = await response.json();
        await route.fulfill({response, json: {...config, backgroundLayers: [...config.backgroundLayers,
            {id: 'wms-fixture', name: 'WMS fixture', type: 'wms', url: '/test-wms', layers: ['BASEMAP'],
                version: '1.1.1', crs: 'EPSG:3857', format: 'image/png', transparent: true,
                defaultOpacity: 100, headers: {'X-WMS-Test': 'fixture'}}]}});
    });
    await page.route('**/test-wms?**', async route => {
        const url = new URL(route.request().url());
        expect(route.request().headers()['x-wms-test']).toBe('fixture');
        requests.push(url);
        await route.fulfill(url.searchParams.get('REQUEST') === 'GetCapabilities'
            ? {contentType: 'text/xml', body: capabilities}
            : {contentType: 'image/png', body: png});
    });
    await page.goto('/?v2=1&n=1&vid=0&m=1&f=0&sync=&lon=11&lat=48&alt=100000&h=0&p=-1&r=0&px=0&py=0&pz=0&m2d=1&bg=world-overview~100&tb=0&l=');
    await waitForAppReady(page);
    await dismissSurveyIfPresent(page);
    await openLayerDialog(page);
    await page.getByRole('button', {name: 'Map display settings', exact: true}).click();
    await page.getByTestId('background-select-0').click();
    await page.getByRole('option', {name: /WMS fixture/}).click();
    await page.keyboard.press('Escape');
    await expect.poll(() => greenPixels(page), {timeout: 20000}).toBeGreaterThan(10000);
    const maps = () => requests.filter(url => url.searchParams.get('REQUEST') === 'GetMap');
    expect(maps().length).toBeGreaterThan(0);
    for (const url of maps()) {
        expect(url.searchParams.get('VERSION')).toBe('1.1.1');
        expect(url.searchParams.get('SRS')).toBe('EPSG:3857');
        expect(url.searchParams.get('LAYERS')).toBe('BASEMAP');
        expect(url.searchParams.get('FORMAT')).toBe('image/png');
    }
    const bounds = new Set(maps().map(url => url.searchParams.get('BBOX')));
    const canvas = page.getByTestId('mapViewContainer-0').locator('canvas').first();
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width * .7, box.y + box.height * .6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * .8, box.y + box.height * .65, {steps: 6});
    await page.mouse.up();
    await expect.poll(() => maps().some(url => !bounds.has(url.searchParams.get('BBOX')))).toBe(true);
    await expect.poll(() => greenPixels(page)).toBeGreaterThan(10000);
    const projection = page.getByTestId('view-ui-container-0');
    await projection.getByRole('button', {name: '3D', exact: true}).click();
    await expect.poll(() => greenPixels(page)).toBeLessThan(100);
    await projection.getByRole('button', {name: '2D', exact: true}).click();
    await expect.poll(() => greenPixels(page)).toBeGreaterThan(10000);
    expect(errors.filter(error => /invalid image source|getImage|WMS/.test(error))).toEqual([]);
});
