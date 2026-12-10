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

test.use({stateSnapshot: null});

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
    });

    test('map and layer rows keep their presets accessible across expansion, visibility and width', async ({page, request}) => {
        await requireTestMapSource(request);
        const styleId = 'Road row controls';
        const layerId = 'WayLayer';
        await page.route('**/static-config/config.json', async route => {
            const response = await route.fetch();
            await route.fulfill({response, json: {...await response.json(),
                styles: [{id: styleId, url: 'row-controls.yaml'}],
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
        const layerPreset = layerItem.getByRole('combobox', {name: 'Layer preset for WayLayer'});
        await expect(mapPreset).toBeEnabled();
        if ((await layerItem.getAttribute('aria-expanded')) !== 'false') await toggle(layerItem).click();
        await expect(layerRow.getByRole('combobox')).toBeEnabled();
        await expect(layerRow.locator('.level-indicator')).toBeVisible();

        await resizeMapsPanel(page, 400);
        await mapRow.hover();
        await mapRow.getByRole('button', {name: 'Map actions for TestMap'}).click();
        await page.getByRole('menuitem', {name: 'Map configuration for TestMap'}).click();
        await expect(page.getByRole('checkbox', {name: 'Limit data to coverage'})).toBeVisible();
        await page.keyboard.press('Escape');
        await layerRow.hover();
        await layerRow.getByRole('button', {name: 'Layer actions for WayLayer'}).click();
        await expect(page.getByRole('menuitem', {name: 'Increase data level'})).toBeVisible();
        await page.keyboard.press('Escape');

        await toggle(layerItem).click();
        await expect(layerRow.getByRole('combobox')).toHaveCount(0);
        await expect(layerPreset).toBeEnabled();
        await mapSwitch.uncheck();
        await expect(mapItem).toHaveAttribute('aria-expanded', 'true');
        await expect(mapPreset).toBeDisabled();
        await expect(layerPreset).toBeDisabled();

        await resizeMapsPanel(page, 850);
        await layerRow.hover();
        await expect(layerRow.getByRole('spinbutton')).toBeVisible();
        await mapRow.hover();
        await expect(mapRow.getByRole('button', {name: 'Map configuration for TestMap'})).toBeVisible();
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
