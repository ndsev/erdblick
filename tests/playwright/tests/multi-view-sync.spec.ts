import { expect, test } from '../fixtures/test';
import {
    TEST_LAYER_NAMES,
    TEST_MAP_NAMES,
    TEST_VIEW_POSITIONS
} from '../utils/test-params';
import {
    navigateToArea,
    setupTwoViewsWithPositionSync
} from '../utils/ui-helpers';

/**
 * End-to-end tests for multi-view synchronisation.
 *
 * These specs focus on adding a comparison view, synchronising position and
 * projection between views, and verifying that layer visibility and background
 * toggles stay in sync.
 */

test.describe('Multi-view synchronisation', () => {
    test('view headers stay reachable at both edges and only their chevrons collapse', async ({page, request}) => {
        await setupTwoViewsWithPositionSync(page, request);
        const views = page.getByTestId('map-tabs');
        const left = views.getByTestId('map-tab-0');
        const right = views.getByTestId('map-tab-1');
        // Ensure both trees are taller than the pane, regardless of the test catalog.
        await views.locator('.map-view-content').evaluateAll(nodes => nodes.forEach(node => {
            (node as HTMLElement).style.minHeight = '130vh';
        }));
        await views.evaluate(el => el.scrollTop = 0);
        const first = left.locator('.maps-header');
        const second = right.locator('.maps-header');
        const pane = (await views.boundingBox())!;
        const h = (await first.boundingBox())!.height;
        expect((await page.getByTestId('map-filter').boundingBox())!.height).toBeCloseTo(h, 0);
        await expect.poll(async () => (await second.boundingBox())!.y).toBeCloseTo(pane.y + pane.height - h, 0);
        for (const header of [first, second]) {
            const title = header.locator('.maps-view-title');
            await expect(title.getByText('Maps', {exact: true})).toHaveCSS('font-weight', '700');
            await expect(title.getByText(/^(Left|Right)$/)).toHaveCSS('font-weight', '700');
        }
        await right.locator('.maps-view-title').click();
        await expect.poll(async () => (await right.locator('.map-view-content').boundingBox())!.y)
            .toBeCloseTo(pane.y + 2 * h, 0);
        await views.evaluate(el => el.scrollTop = el.scrollHeight);
        expect((await first.boundingBox())!.y).toBeCloseTo(pane.y, 0);
        expect((await second.boundingBox())!.y).toBeCloseTo(pane.y + h, 0);
        await left.locator('.maps-view-title').click();
        await expect.poll(() => views.evaluate(el => el.scrollTop)).toBe(0);
        for (const section of [left, right]) {
            await expect(section.locator('.maps-view-toggle')).toHaveAttribute('aria-expanded', 'true');
        }
        await right.locator('.maps-view-toggle').click();
        await expect(right.locator('.maps-view-toggle')).toHaveAttribute('aria-expanded', 'false');
        await expect(left.locator('.maps-view-toggle')).toHaveAttribute('aria-expanded', 'true');
    });

    test('second view can be added and synchronised', async ({ page, request }) => {
        await setupTwoViewsWithPositionSync(page, request);
        // Both views should be represented as tabs in the layer dialog.
        const dialog = page.getByTestId('map-layer-dialog').locator('.p-dialog-content');
        const leftTab = dialog.getByTestId('map-tab-0');
        const rightTab = dialog.getByTestId('map-tab-1');
        const testMapLayerId = `${TEST_MAP_NAMES[0]}/${TEST_LAYER_NAMES[0]}`;
        const leftLayerNode = leftTab.locator(`[data-id="${testMapLayerId}"]`).first();
        const rightLayerNode = rightTab.locator(`[data-id="${testMapLayerId}"]`).first();
        await expect(leftLayerNode).toBeVisible();
        await expect(rightLayerNode).toBeVisible();

        const leftSettingsButton = leftTab.getByTestId('map-display-options-button-0');
        await expect(leftSettingsButton).toBeVisible();
        await leftSettingsButton.click();
        const leftTileGridPopover = page.getByTestId('map-display-options-0').getByRole('region', {name: 'Tile Grid'});
        await expect(leftTileGridPopover).toBeVisible();
        const xyz = leftTileGridPopover.getByRole('button', {name: 'XYZ'});
        await xyz.click();
        await expect(xyz).toHaveAttribute('aria-pressed', 'true');
        const off = leftTileGridPopover.getByRole('button', {name: 'Off'});
        await off.click();
        await expect(off).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.press('Escape');

        const rightSettingsButton = rightTab.getByTestId('map-display-options-button-1');
        await expect(leftSettingsButton).toBeVisible();
        await expect(rightSettingsButton).toBeVisible();
        await leftSettingsButton.click();
        const leftBackgroundSelect = page.getByTestId('background-select-0');
        const leftBackgroundEnabled = page.getByTestId('background-enabled-0').locator('input');
        // navigateToRoot() disables backgrounds through the legacy OSM URL state
        // so map-focused tests keep deterministic rendering.
        await expect(leftBackgroundEnabled).not.toBeChecked();
        await expect(leftBackgroundSelect).toBeVisible();
        await page.keyboard.press('Escape');
        await rightSettingsButton.click();
        const rightBackgroundSelect = page.getByTestId('background-select-1');
        const rightBackgroundEnabled = page.getByTestId('background-enabled-1').locator('input');
        await expect(rightBackgroundEnabled).not.toBeChecked();
        await expect(rightBackgroundSelect).toBeVisible();
        await page.keyboard.press('Escape');

        const secondViewCanvas = page.getByTestId('mapViewContainer-1').locator('canvas').first();
        await expect(secondViewCanvas).toBeVisible();

        await navigateToArea(page, ...TEST_VIEW_POSITIONS[0]);

        const rightUiControls = page.getByTestId('view-ui-container-1');
        await expect(rightUiControls).toBeVisible();

        // Use the UI controls to change zoom / pitch on the right view.
        await rightUiControls.getByTestId('zoom-in-button').click();
        await rightUiControls.getByTestId('move-up-button').click();

        const syncGroup = page.getByTestId('viewsync-select');
        await expect(syncGroup).toHaveCount(1);
        await expect(syncGroup).toBeVisible();
        const buttons = syncGroup.getByRole('button');
        await expect(buttons).toHaveCount(4);
        const first = (await buttons.first().boundingBox())!;
        const last = (await buttons.last().boundingBox())!;
        expect(last.x).toBeCloseTo(first.x, 0);
        expect(last.y).toBeGreaterThan(first.y + first.height);
        const projectionToggle = syncGroup.locator('.material-symbols-outlined', {
            hasText: '3d_rotation'
        }).first();
        await expect(projectionToggle).toBeVisible();
        await projectionToggle.click();

        const projectionSelect = rightUiControls.locator('.p-selectbutton').first();
        await projectionSelect.getByText('2D').first().click();

        // Both UIs should now show the same projection mode.
        for (const viewTestId of ['view-ui-container-0', 'view-ui-container-1']) {
            const ui = page.getByTestId(viewTestId);
            const activeButton = ui.locator('.p-togglebutton-checked').first();
            await expect(activeButton).toHaveText('2D');
        }

        const layersToggle = syncGroup.locator('.material-symbols-outlined', {
            hasText: 'layers'
        }).first();
        await expect(layersToggle).toBeVisible();
        await layersToggle.click();

        const leftLayerCheckbox = leftLayerNode.locator('input.p-checkbox-input[type="checkbox"]').first();
        await expect(leftLayerCheckbox).toBeChecked();
        // Turning off the left map layer should also disable it on the right.
        await leftLayerCheckbox.click();

        const leftMapNode = leftTab.locator(`[data-id="${TEST_MAP_NAMES[0]}"]`).first();
        const rightMapNode = rightTab.locator(`[data-id="${TEST_MAP_NAMES[0]}"]`).first();
        await expect.poll(async () => {
            const left = await leftMapNode.isChecked();
            const right = await rightMapNode.isChecked();
            return !left && !right;
        }, { timeout: 3000 }).toBe(true);

        await leftSettingsButton.click();
        await expect(leftBackgroundEnabled).not.toBeChecked();
        await leftBackgroundEnabled.click();
        await expect(leftBackgroundEnabled).toBeChecked();
        await expect(leftBackgroundSelect).toContainText('OpenStreetMap');
        const leftMenu = page.getByTestId('map-display-options-0');
        const picker = leftMenu.getByLabel('Background color', {exact: true});
        await picker.click();
        await leftMenu.locator('.p-colorpicker-color-selector').click({position: {x: 40, y: 45}});
        await picker.press('Tab');
        const leftCanvas = page.getByTestId('mapViewContainer-0').locator('canvas').first();
        await expect(leftCanvas).not.toHaveCSS('background-color', 'rgb(5, 5, 5)');
        const syncedColor = await leftCanvas.evaluate(el => getComputedStyle(el).backgroundColor);
        await expect(secondViewCanvas).toHaveCSS('background-color', syncedColor);
        await page.keyboard.press('Escape');

        // The synced right view should track the same enabled background state.
        await rightSettingsButton.click();
        await expect(rightBackgroundEnabled).toBeChecked();
        await expect(rightBackgroundSelect).toContainText('OpenStreetMap');
        await page.keyboard.press('Escape');

        await leftSettingsButton.click();
        await expect(leftBackgroundEnabled).toBeChecked();
        await leftBackgroundEnabled.click();
        await expect(leftBackgroundEnabled).not.toBeChecked();

        // The synced right view should track the same disabled background state.
        await page.keyboard.press('Escape');
        await rightSettingsButton.click();
        await expect(rightBackgroundEnabled).not.toBeChecked();
    });
});
