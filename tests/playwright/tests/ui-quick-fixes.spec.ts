import type {Page} from '@playwright/test';
import {expect, test} from '../fixtures/test';
import {requireTestMapSource} from '../utils/backend-helpers';
import {
    navigateToRoot,
    openLayerDialog,
    closeLayerDialog,
    resizeMapsPanel,
    openPreferencesDialog,
    openOmnibar
} from '../utils/ui-helpers';

test.use({stateSnapshot: null, darkMode: 'auto'});

/** Labels may ellipsize. Scroll containers and controls must fit the panel. */
async function expectNoHorizontalScroll(page: Page) {
    await expect.poll(() => page.getByTestId('map-layer-dialog').evaluate(panel =>
        Array.from(panel.querySelectorAll('.p-dialog, .p-dialog-content, .p-tree, .p-tree-root, .p-tree-node-content'))
            .filter(element => element.scrollWidth > element.clientWidth + 1)
            .map(element => [element.className, element.clientWidth, element.scrollWidth])
    ), {timeout: 3000}).toEqual([]);
}

test.describe('UI quick-fix regressions', () => {
    test('3D feature zoom clearance is explained and persists locally', async ({page}) => {
        await navigateToRoot(page);
        let preferences = await openPreferencesDialog(page);
        const input = preferences.getByTestId('feature-zoom-clearance-input');
        await expect(input).toHaveValue('20');

        const infoIcon = preferences.getByText('3D Feature Zoom Clearance (m)')
            .locator('i.pi-info-circle');
        await infoIcon.hover();
        await expect(page.locator('.p-tooltip-text')).toHaveText(
            'Minimum camera distance from a picked 3D feature while zooming. ' +
            'Increase it to stop farther away; set it to 0 to disable the limit.'
        );

        await input.fill('37');
        const apply = preferences.getByTestId('apply-feature-zoom-clearance');
        await expect(apply).toBeEnabled();
        await apply.click();
        await preferences.getByRole('button', {name: 'Close', exact: true}).click();

        await page.reload();
        preferences = await openPreferencesDialog(page);
        await expect(preferences.getByTestId('feature-zoom-clearance-input')).toHaveValue('37');
    });

    test('the map panel grows for wide content and reopens after a horizontal resize', async ({page, request}) => {
        await requireTestMapSource(request);
        await navigateToRoot(page);
        await openLayerDialog(page);

        const dialog = page.getByTestId('map-layer-dialog').locator('.p-dialog').first();
        const content = dialog.locator('.p-dialog-content');
        expect(await dialog.locator('[data-resize-corner]').evaluateAll(handles =>
            handles.map(handle => handle.getAttribute('data-resize-corner')).sort()
        )).toEqual(['e', 'se', 'sw']);

        await content.evaluate(element => {
            const probe = document.createElement('div');
            probe.style.cssText = 'width:44rem;height:1px;flex:0 0 auto';
            element.appendChild(probe);
        });
        await expect.poll(async () => (await dialog.boundingBox())!.width).toBeGreaterThan(700);
        const overflow = await content.evaluate(element => element.scrollWidth - element.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);

        await resizeMapsPanel(page, 850, 48);
        for (let index = 0; index < 2; ++index) {
            await closeLayerDialog(page);
            await openLayerDialog(page);
            await expect(dialog).toBeVisible();
            expect((await dialog.boundingBox())!.width).toBeCloseTo(850, 0);
        }
        for (const size of [{width: 1100, height: 600}, {width: 700, height: 500}]) {
            await page.setViewportSize(size);
            await closeLayerDialog(page);
            await openLayerDialog(page);
            const bar = await page.locator('.main-bar').first().boundingBox();
            await expect.poll(async () => (await dialog.boundingBox())!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height - 1);
        }
    });

    test('map and layer rows keep their presets accessible across expansion, visibility and width', async ({page, request}, testInfo) => {
        await requireTestMapSource(request);
        const styleId = 'Road row controls';
        const layerId = 'WayLayer';
        await page.route('**/static-config/config.json', async route => {
            const response = await route.fetch();
            await route.fulfill({response, json: {...await response.json(),
                styles: [{id: styleId, url: 'row-controls.yaml'}, {id: 'Names', url: 'row-names.yaml'}],
                mapPresets: [{id: 'overview', name: 'Overview', enabled: true,
                    layerPresets: [{layerId, styleId, presetId: 'lines'}]}]
            }});
        });
        await page.route('**/row-controls.yaml', route => route.fulfill({contentType: 'text/yaml', body: [
            'version: 2', 'name: Road row controls', 'layer: WayLayer', 'options:',
            '  - {id: lines, label: Draw lines, type: bool, default: true}', 'presets:',
            '  - {id: lines, name: Lines, values: [{optionId: lines, value: true}]}',
            '  - {id: hidden, name: Hidden, values: [{optionId: lines, value: false}]}',
            'rules:', '  - {geometry: [line], filter: lines, color: "#bcdfef"}'
        ].join('\n')}));
        await page.route('**/row-names.yaml', route => route.fulfill({contentType: 'text/yaml', body: [
            'version: 2', 'name: Names', 'layer: WayLayer', 'options:',
            '  - {id: names, label: Draw names, type: bool, default: false}', 'presets:',
            '  - {id: names, name: Show names, values: [{optionId: names, value: true}]}',
            'rules:', '  - {geometry: [line], filter: names, color: "#bcdfef"}'
        ].join('\n')}));
        await navigateToRoot(page);
        await openLayerDialog(page);
        const tree = page.getByTestId('map-tree-0');
        const mapRow = tree.locator('.map-tree-row').filter({has: page.getByRole('checkbox', {name: 'TestMap', exact: true})});
        const layerRow = tree.locator('.map-layer-row').filter({has: page.getByRole('checkbox', {name: layerId, exact: true})});
        const mapSwitch = mapRow.getByRole('checkbox');
        if (!(await mapSwitch.isChecked())) await mapSwitch.check();
        const mapItem = mapRow.locator('xpath=ancestor::*[@role="treeitem"][1]');
        const layerItem = layerRow.locator('xpath=ancestor::*[@role="treeitem"][1]');
        const toggle = (item: typeof mapItem) => item.locator(':scope > .p-tree-node-content .p-tree-node-toggle-button');
        if ((await mapItem.getAttribute('aria-expanded')) !== 'true') await toggle(mapItem).click();
        const mapPreset = mapRow.getByRole('combobox', {name: 'Map preset for TestMap'});
        const layerPreset = layerItem.getByRole('combobox', {name: 'Layer preset for WayLayer / ' + styleId});
        await expect(mapPreset).toBeEnabled();
        await expect(layerItem).toHaveAttribute('aria-expanded', 'false');
        await expect(layerRow.getByRole('combobox')).toBeEnabled();
        await expect(layerRow.locator('.level-indicator')).toBeVisible();

        await resizeMapsPanel(page, 400);
        const mapActions = mapRow.getByRole('button', {name: 'Map actions for TestMap'});
        const layerActions = layerRow.getByRole('button', {name: 'Layer actions for WayLayer'});
        const bounds = async (control: typeof mapRow) => (await control.boundingBox())!;
        async function expectAlignedPresets() {
            const map = await bounds(mapRow.locator('.row-preset'));
            const actions = await bounds(mapActions);
            expect(actions.width).toBeCloseTo(actions.height, 0);
            expect(actions.x - map.x - map.width).toBeGreaterThan(0);
            expect(actions.x - map.x - map.width).toBeLessThan(8);
            for (const control of await layerItem.locator('.row-preset').all()) {
                const layer = await bounds(control);
                expect(layer.width).toBeCloseTo(map.width, 0);
                expect(layer.x).toBeCloseTo(map.x, 0);
            }
            for (const control of await layerItem.locator('.row-actions-trigger, .style-preset-row .style-option-edit-button').all()) {
                const box = await bounds(control);
                expect(box.x).toBeCloseTo(actions.x, 0);
                expect(box.width).toBeCloseTo(box.height, 0);
            }
        }
        await expectAlignedPresets();
        const badge = await bounds(layerRow.locator('.level-indicator'));
        const preset = await bounds(layerRow.locator('.row-preset'));
        expect(preset.x - badge.x - badge.width).toBeLessThan(8);
        await mapRow.hover();
        await mapActions.click();
        const limit = page.getByRole('menuitemcheckbox', {name: 'Limit data to coverage'});
        const show = page.getByRole('menuitemcheckbox', {name: 'Show coverage'});
        await expect(limit).toBeChecked();
        await page.locator('.map-row-menu:visible').screenshot({path: testInfo.outputPath('compact-map-menu.png')});
        await expect(show).not.toBeChecked();
        await expect(page.getByRole('menuitem', {name: 'Toggle All Off', exact: true})).toHaveCount(0);
        await limit.click();
        await mapRow.hover();
        await mapActions.click();
        await expect(limit).not.toBeChecked();
        const bulk = mapRow.getByRole('button', {name: 'Visibility and search for TestMap'});
        await bulk.click();
        await expect.poll(async () => Math.abs((await bounds(page.locator('.map-row-menu:visible'))).x - (await bounds(bulk)).x)).toBeLessThan(3);
        await expect(page.getByRole('menuitem', {name: 'Toggle All Off', exact: true}).locator('.pi-eye-slash')).toBeVisible();
        await expect(limit).toHaveCount(0);
        await page.keyboard.press('Escape');

        await layerRow.hover();
        await expect(layerRow.locator('.row-quick-actions')).toHaveCSS('opacity', '1');
        await expect(layerRow.getByRole('spinbutton')).toBeVisible();
        await expect(layerRow.locator('.level-indicator')).toBeHidden();
        await tree.screenshot({path: testInfo.outputPath('compact-level.png')});
        await layerActions.click();
        const menu = page.locator('.map-row-menu:visible');
        const menuAuto = menu.getByRole('button', {name: 'Automatic data level for WayLayer'});
        const oldAuto = await menuAuto.getAttribute('aria-pressed');
        await expect(menu.getByRole('spinbutton')).toBeVisible();
        await menuAuto.click();
        await expect(menuAuto).toHaveAttribute('aria-pressed', String(oldAuto !== 'true'));
        await page.keyboard.press('Escape');

        await toggle(layerItem).click();
        await expect(layerRow.getByRole('combobox')).toHaveCount(0);
        await expect(layerPreset).toBeEnabled();
        const styleRow = layerItem.locator('.style-preset-row').filter({hasText: styleId});
        await expect(styleRow.locator('.style-preset-name')).toHaveText(styleId + ' style');
        await expect(styleRow.locator('.style-preset-name')).toHaveCSS('font-style', 'italic');
        const option = layerItem.getByText('Draw lines', {exact: true});
        await expect(option).toBeVisible();
        await option.hover();
        await expect(layerItem.locator('.map-option-row .style-option-edit-button')).toHaveCount(0);
        await tree.screenshot({path: testInfo.outputPath('open-styles.png')});
        await expect(styleRow.getByRole('button', {name: 'Edit style sheet ' + styleId})).toBeVisible();
        const names = layerItem.getByRole('button', {name: 'Options for Names'});
        await expect(layerItem.getByText('Draw names', {exact: true})).toBeVisible();
        await names.click();
        await expect(layerItem.getByText('Draw names', {exact: true})).toHaveCount(0);
        const expandOptions = styleRow.getByRole('button', {name: 'Options for ' + styleId});
        await expect(expandOptions).toHaveAttribute('aria-expanded', 'true');
        await expect(layerItem.getByText('Draw names', {exact: true})).toHaveCount(0);
        await expandOptions.click();
        await expect(layerItem.getByText('Draw lines', {exact: true})).toHaveCount(0);
        await expectAlignedPresets();
        await mapSwitch.uncheck();
        await expect(mapItem).toHaveAttribute('aria-expanded', 'true');
        await expect(mapPreset).toBeDisabled();
        await expect(layerPreset).toBeDisabled();
        await page.getByTestId('map-filter-input').hover();
        await expect(mapActions).toBeVisible();
        await expect(layerActions).toBeVisible();
        const expandedBadge = await bounds(layerRow.locator('.level-indicator'));
        expect((await bounds(layerActions)).x - expandedBadge.x - expandedBadge.width).toBeLessThan(8);
        for (const scheme of ['dark', 'light'] as const) {
            await page.emulateMedia({colorScheme: scheme});
            await expect.poll(() => page.locator('html').evaluate(el => el.classList.contains('erdblick-dark'))).toBe(scheme === 'dark');
            await expect(mapRow.locator('.row-preset')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
            await tree.screenshot({path: testInfo.outputPath(`disabled-${scheme}.png`)});
        }

        await resizeMapsPanel(page, 850);
        await expectAlignedPresets();
        await layerRow.hover();
        await expect(layerActions).toBeVisible();
        const levelEditor = await bounds(layerRow.locator('.layer-level-controls'));
        expect((await bounds(layerActions)).x - levelEditor.x - levelEditor.width).toBeLessThan(8);
        await tree.screenshot({path: testInfo.outputPath('expanded-level.png')});
        const levelInput = layerRow.getByRole('spinbutton');
        await expect(levelInput).toBeVisible();
        await levelInput.click();
        await page.getByTestId('map-filter-input').hover();
        await expect(layerRow.locator('.row-quick-actions')).toHaveCSS('opacity', '0');
        await page.keyboard.press('Tab');
        await expect(layerRow.locator('.row-quick-actions')).toHaveCSS('opacity', '1');
        await mapRow.hover();
        await expect(layerRow.locator('.row-quick-actions')).toHaveCSS('opacity', '0');
        await layerRow.hover();
        await expect(layerRow.getByRole('button', {name: 'Automatic data level for WayLayer'}))
            .toHaveAttribute('aria-pressed', String(oldAuto !== 'true'));
        await mapSwitch.hover();
        await expect(mapActions).toBeVisible();
        const flags = mapRow.getByRole('group', {name: 'Coverage'});
        const wideLimit = flags.getByRole('button', {name: 'Limit data to coverage'});
        await expect(wideLimit).toHaveAttribute('aria-pressed', 'false');
        await tree.screenshot({path: testInfo.outputPath('wide-map-controls.png')});
        await wideLimit.click();
        await expect(wideLimit).toHaveAttribute('aria-pressed', 'true');
        expect((await bounds(wideLimit)).height).toBeCloseTo((await bounds(mapRow.locator('.row-preset'))).height, 0);
        await page.getByTestId('map-filter-input').hover();
        await expect(mapRow.locator('.row-quick-actions')).toHaveCSS('opacity', '0');
        await mapActions.click();
        await expect(limit).toBeChecked();
        await page.keyboard.press('Escape');
        await page.getByTestId('map-filter-input').hover();
        await tree.screenshot({path: testInfo.outputPath('idle-wide.png')});
        const checkbox = await bounds(layerRow.locator('.p-checkbox'));
        const expand = await bounds(expandOptions);
        const offset = (expand.x + expand.width / 2) - (checkbox.x + checkbox.width / 2);
        expect(Math.abs(offset)).toBeLessThan(2);
        for (const width of [635, 500, 400]) {
            await resizeMapsPanel(page, width);
            await expectAlignedPresets();
            await expectNoHorizontalScroll(page);
        }
        await mapSwitch.check();
        const namesPreset = layerItem.getByRole('combobox', {name: 'Layer preset for WayLayer / Names'});
        await namesPreset.click();
        await expect(page.getByRole('option', {name: 'Lines', exact: true})).toHaveCount(0);
        await page.getByRole('option', {name: 'Show names', exact: true}).click();
        await expect(namesPreset).toContainText('Show names');
        await expect(layerPreset).toContainText('Custom options');
        await toggle(layerItem).click();
        await expect(layerRow.getByRole('combobox')).toContainText('Show names');
        await expectNoHorizontalScroll(page);
    });

    test('a POI sheet with no presets or options can still be inspected and edited', async ({page}, testInfo) => {
        await page.route(/\/sources(?:\?.*)?$/, route => route.fulfill({json: [{
            mapId: 'Places', sourceId: 'Places', stringPoolId: 'Places',
            maxParallelJobs: 1, addOn: false, extraJsonAttachment: {},
            layers: {POI: {layerId: 'POI', type: 'Features', defaultVisible: true,
                featureTypes: [], zoomLevels: [13], version: {major: 1, minor: 0, patch: 0}}}
        }]}));
        await page.route('**/static-config/config.json', async route => {
            const response = await route.fetch();
            await route.fulfill({response, json: {...await response.json(),
                styles: [{id: 'Places', url: 'poi.yaml'}]
            }});
        });
        await page.route('**/poi.yaml', route => route.fulfill({contentType: 'text/yaml', body: [
            'version: 2', 'name: Places', 'layer: POI', 'rules:', '  - {geometry: [point], color: "#bcdfef"}'
        ].join('\n')}));
        await navigateToRoot(page);
        await openLayerDialog(page);
        const tree = page.getByTestId('map-tree-0');
        await resizeMapsPanel(page, 400);
        const layer = tree.locator('.map-layer-row');
        const item = layer.locator('xpath=ancestor::*[@role="treeitem"][1]');
        await expect(layer.getByRole('combobox')).toHaveText('Standard Options');
        await layer.getByRole('combobox').click();
        await expect(page.getByRole('option')).toHaveText(['Standard Options']);
        await page.keyboard.press('Escape');
        await item.locator(':scope > .p-tree-node-content .p-tree-node-toggle-button').click();
        await expect(item.getByText('Places style', {exact: true})).toBeVisible();
        await expect(item.getByRole('button', {name: 'Edit style sheet Places'})).toBeVisible();
        await expect(item.getByText('No style options.')).toHaveCSS('font-style', 'italic');
        await expect(item.getByRole('combobox')).toHaveText('Standard Options');
        await expect.poll(() => item.locator('.p-select-label').evaluate(label => label.scrollWidth - label.clientWidth))
            .toBeLessThanOrEqual(1);
        await tree.screenshot({path: testInfo.outputPath('poi-style.png')});
    });

    test('long labels take back the space for idle shortcuts beside standard options', async ({page}, testInfo) => {
        const name = 'Long label — ' + 'name of a detailed map and layer '.repeat(5);
        await page.route(/\/sources(?:\?.*)?$/, async route => {
            const response = await route.fetch();
            const headers = response.headers();
            delete headers['content-length'];
            delete headers['content-encoding'];
            await route.fulfill({response, headers, json: [{
                mapId: 'Names', mapLabel: name, sourceId: 'Names', stringPoolId: 'Names',
                maxParallelJobs: 1, addOn: false, extraJsonAttachment: {},
                layers: {A: {layerId: 'A', layerLabel: name, type: 'Features', defaultVisible: false,
                    featureTypes: [], zoomLevels: [13], version: {major: 1, minor: 0, patch: 0}}}
            }]});
        });
        await navigateToRoot(page);
        await openLayerDialog(page);
        await resizeMapsPanel(page, 850);
        const tree = page.getByTestId('map-tree-0');
        const map = tree.locator('.map-tree-row');
        const item = map.locator('xpath=ancestor::*[@role="treeitem"][1]');
        if ((await item.getAttribute('aria-expanded')) !== 'true') {
            await item.locator(':scope > .p-tree-node-content .p-tree-node-toggle-button').click();
        }
        const layer = tree.locator('.map-layer-row');
        await expect(layer).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expect(map.locator('.row-preset')).toHaveCount(0);
        await expect(layer.getByRole('combobox')).toHaveText('Standard Options');
        const filter = page.getByTestId('map-filter-input');
        for (const row of [map, layer]) {
            await filter.hover();
            const label = row.locator('label');
            await expect(label).toContainText('Long label');
            const button = row.locator('.row-actions-trigger');
            const idle = (await label.boundingBox())!;
            const anchor = (await button.boundingBox())!;
            const selectWidth = row === layer ? (await layer.locator('.row-preset').boundingBox())!.width : 0;
            expect(anchor.x - idle.x - idle.width - selectWidth).toBeLessThan(72);
            await row.hover();
            expect((await label.boundingBox())!.width).toBeLessThan(idle.width - 45);
            expect((await button.boundingBox())!.x).toBeCloseTo(anchor.x, 0);
            await filter.hover();
            expect((await label.boundingBox())!.width).toBeCloseTo(idle.width, 0);
        }
        await tree.screenshot({path: testInfo.outputPath('idle-long-labels.png')});
        for (const width of [850, 620, 480, 390, 350]) {
            await page.setViewportSize({width, height: 520});
            await expectNoHorizontalScroll(page);
        }
        await tree.screenshot({path: testInfo.outputPath('mobile-long-labels.png')});
    });

    test('the search actions pane uses a width-only custom resize handle', async ({page}) => {
        await navigateToRoot(page);
        const searchPane = await openOmnibar(page, '42.5 11.615');
        const handle = searchPane.getByTestId('omnibar-resize-handle');
        await expect(handle).toBeVisible();
        expect(await searchPane.evaluate(element => getComputedStyle(element).resize)).toBe('none');

        const before = await searchPane.boundingBox();
        const handleBox = await handle.boundingBox();
        if (!before || !handleBox) {
            throw new Error('Expected the search pane and its resize handle to be measurable');
        }
        const startX = handleBox.x + handleBox.width - 3;
        const startY = handleBox.y + handleBox.height - 3;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        await page.mouse.move(startX + 80, startY);
        await page.mouse.up();

        await expect.poll(async () => (await searchPane.boundingBox())?.width ?? 0)
            .toBeGreaterThan(before.width + 60);
        expect(await searchPane.evaluate(element => element.style.height)).toBe('');

        await page.setViewportSize({width: 800, height: 900});
        await expect(handle).toBeHidden();
    });

    test('the Cache Reset dialog uses compact erdblick shell spacing', async ({page}) => {
        await navigateToRoot(page);
        const toolsItem = page.locator('.main-bar').first().getByRole('menuitem', {name: /Tools$/}).first();
        await expect(toolsItem).toBeVisible();
        await toolsItem.hover();
        const submenu = page.locator('.p-menubar-submenu:visible').last();
        if (!(await submenu.isVisible().catch(() => false))) {
            await toolsItem.click();
        }
        await expect(submenu).toBeVisible();
        await submenu.getByRole('menuitem', {name: /Cache Reset$/}).click();

        const dialog = page.locator('.p-dialog.app-dialog-compact.cache-reset-dialog').first();
        await expect(dialog).toBeVisible();
        const spacing = await dialog.evaluate(element => {
            const header = element.querySelector(':scope > .p-dialog-header');
            const content = element.querySelector(':scope > .p-dialog-content');
            if (!(header instanceof HTMLElement) || !(content instanceof HTMLElement)) {
                throw new Error('Expected direct PrimeNG dialog header and content children');
            }
            const headerStyle = getComputedStyle(header);
            const contentStyle = getComputedStyle(content);
            return {
                headerPaddingTop: Number.parseFloat(headerStyle.paddingTop),
                headerFontSize: Number.parseFloat(headerStyle.fontSize),
                contentPaddingTop: Number.parseFloat(contentStyle.paddingTop),
                contentFontSize: Number.parseFloat(contentStyle.fontSize)
            };
        });
        expect(spacing.headerPaddingTop / spacing.headerFontSize).toBeCloseTo(0.75, 2);
        expect(spacing.contentPaddingTop / spacing.contentFontSize).toBeCloseTo(0.5, 2);
    });

    test('coordinate visibility does not remove marker controls', async ({page}) => {
        await page.addInitScript(() => {
            window.localStorage.setItem('marker', '1');
            window.localStorage.setItem('markedPosition', JSON.stringify([42.5, 11.615, 0]));
        });
        await navigateToRoot(page);

        await expect(page.getByTestId('coordinates-display')).toBeVisible();
        await expect(page.getByTestId('map-marker-toggle')).toBeVisible();
        await expect(page.getByTestId('map-marker-focus')).toBeVisible();

        const preferences = await openPreferencesDialog(page);
        const coordinateSetting = preferences.getByTestId('coordinates-enabled-setting');
        await expect(coordinateSetting.locator('input')).toBeChecked();
        await coordinateSetting.click();
        await expect(coordinateSetting.locator('input')).not.toBeChecked();
        await preferences.getByRole('button', {name: 'Close', exact: true}).click();

        await expect(page.getByTestId('coordinates-display')).toBeHidden();
        await expect(page.getByTestId('map-marker-toggle')).toBeVisible();
        await expect(page.getByTestId('map-marker-focus')).toBeVisible();
    });
});
