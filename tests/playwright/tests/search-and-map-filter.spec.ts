import type {Locator} from '@playwright/test';
import {expect, test} from '../fixtures/test';
import {dismissSurveyIfPresent, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

/** Assert the footer remains inside the panel and against its visible bottom edge. */
async function expectFilterAtBottom(panel: Locator, filter: Locator) {
    await expect(filter).toBeInViewport();
    const panelBounds = (await panel.boundingBox())!;
    const filterBounds = (await filter.boundingBox())!;
    expect(filterBounds.y).toBeGreaterThan(panelBounds.y + panelBounds.height / 2);
    expect(Math.abs(panelBounds.y + panelBounds.height - filterBounds.y - filterBounds.height)).toBeLessThan(2);
    expect(filterBounds.x).toBeCloseTo(panelBounds.x, 0);
    const addView = filter.getByRole('button', {name: 'Add View'});
    const right = (await addView.boundingBox())!;
    expect(right.width).toBeLessThan(130);
    expect(right.height).toBeCloseTo(filterBounds.height, 0);
    expect(right.x + right.width).toBeCloseTo(filterBounds.x + filterBounds.width, 0);
    expect(filterBounds.x).toBeGreaterThanOrEqual(panelBounds.x);
    expect(filterBounds.x + filterBounds.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width);
    const input = filter.getByRole('textbox');
    const inputBounds = (await input.boundingBox())!;
    // The coordinate marker HUD used to cover this part of the narrow footer.
    await input.click({trial: true, position: {x: inputBounds.width / 2, y: inputBounds.height - 4}, timeout: 5000});
}

for (const layout of [
    {name: 'desktop dark', viewport: {width: 1280, height: 720}, darkMode: 'on'},
    {name: 'narrow light', viewport: {width: 480, height: 640}, darkMode: 'off'}
] as const) {
    test.describe(layout.name, () => {
        test.use({viewport: layout.viewport, darkMode: layout.darkMode});

        test('Maps filter stays at the bottom and Ctrl+K raises Search above Maps', async ({page}, testInfo) => {
            // A long catalog exercises real scrolling without requesting tile data.
            await page.route('**/sources?**', async route => {
                const response = await route.fetch();
                const sources = await response.json();
                expect(sources.length).toBeGreaterThan(0);
                const extraMaps = Array.from({length: 24}, (_, index) => ({
                    ...sources[0], mapId: `Filter map ${String(index + 1).padStart(2, '0')}`
                }));
                await route.fulfill({response, json: [...sources, ...extraMaps]});
            });
            await page.goto('/?v2=1&n=1&vid=0&f=0&sync=&lon=11&lat=48&alt=100000'
                + '&h=0&p=-1&r=0&px=0&py=0&pz=0&m2d=1&bg=~0&tb=0&l=');
            await waitForAppReady(page);
            await dismissSurveyIfPresent(page);
            const panel = page.getByTestId('map-layer-dialog').locator('.p-dialog-content');
            if (!(await panel.isVisible())) await page.keyboard.press('m');
            await expect(panel).toBeVisible();
            const filter = page.getByTestId('map-filter');
            const input = page.getByTestId('map-filter-input');
            const tree = page.getByTestId('map-tree-0');
            await expect(tree.getByText('Filter map 24', {exact: true})).toHaveCount(1);
            await expectFilterAtBottom(panel, filter);

            const addView = filter.getByTestId('add-view-button');
            const icon = addView.locator('.material-symbols-outlined');
            await input.hover();
            const idleButton = await addView.boundingBox();
            const idleIcon = await icon.boundingBox();
            await addView.hover();
            expect(await addView.boundingBox()).toEqual(idleButton);
            expect(await icon.boundingBox()).toEqual(idleIcon);

            await tree.hover({position: {x: 100, y: 30}});
            await page.mouse.wheel(0, 500);
            await expect.poll(() => panel.getByTestId('map-tabs').evaluate(element => element.scrollTop)).toBeGreaterThan(0);
            await expectFilterAtBottom(panel, filter);

            await input.fill('Filter map 24');
            await expect(tree.getByText('Filter map 24', {exact: true})).toBeVisible();
            await expect(tree.getByText('Filter map 01', {exact: true})).toHaveCount(0);
            await expectFilterAtBottom(panel, filter);
            const clear = page.getByTestId('map-filter-clear');
            const cross = (await clear.locator('i').boundingBox())!;
            const field = (await input.boundingBox())!;
            expect(Math.abs(cross.y + cross.height / 2 - field.y - field.height / 2)).toBeLessThan(1);
            await clear.click();
            await expect(tree.getByText('Filter map 01', {exact: true})).toHaveCount(1);
            await input.fill('no matching map');
            await expect(page.getByTestId('map-filter-empty')).toBeVisible();
            await expectFilterAtBottom(panel, filter);
            await input.press('Escape');
            await expect(input).toHaveValue('');
            await expect(panel).toBeVisible();
            await expect(page.getByTestId('map-filter-empty')).toHaveCount(0);

            // Keep Maps on top before each keyboard activation. A synthetic click
            // does not emit the mousedown that normally updates the dialog stack.
            const search = page.getByTestId('omnibar-input');
            const menu = page.getByTestId('omnibar-menu-panel');
            for (let attempt = 0; attempt < 2; attempt++) {
                await input.click();
                await expect(menu).toBeHidden();
                await page.keyboard.press('Control+k');
                await expect(search).toBeFocused();
                await search.fill('48,11');
                const coordinateAction = menu.locator('[data-action-id="j:wgs84-lat-lon"]');
                await expect(coordinateAction).toBeVisible();
                // Trial clicks prove the menu receives pointer input above Maps;
                // toBeVisible alone also passes for a fully covered element.
                await coordinateAction.click({trial: true, timeout: 5000});
                await page.keyboard.press('Control+k');
                await expect(search).toBeFocused();
                await expect(search).toHaveValue('48,11');
            }
            await page.mouse.move(0, 0);
            const screenshot = testInfo.outputPath('search-above-maps.png');
            await page.screenshot({path: screenshot, fullPage: true});
            await testInfo.attach('Search above Maps with sticky filter', {path: screenshot, contentType: 'image/png'});
            await menu.locator('[data-action-id="j:wgs84-lat-lon"]').click();
            await expect(menu).toBeHidden();
            const closeMaps = panel.locator('.close-maps-button');
            if (await closeMaps.isVisible()) await closeMaps.click();
            else await page.getByTestId('maps-toggle').click();
            await expect(panel).toBeHidden();
            await page.getByTestId('map-marker-toggle').getByRole('button').click({trial: true});
        });
    });
}
