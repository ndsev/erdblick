import type {Locator} from '@playwright/test';
import {expect, test} from '../fixtures/test';
import {openLayerDialog, openPreferencesDialog, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

/** Measure the painted pointer after PrimeNG's opening scale animation has finished. */
async function expectMenuPointsAt(trigger: Locator, side: 'below' | 'above' | 'left' | 'right') {
    const page = trigger.page();
    await expect(trigger).toHaveAttribute('aria-controls', /\S+/);
    const settings = page.getByTestId((await trigger.getAttribute('aria-controls'))!);
    const menu = page.locator('.map-display-popover:not(.p-anchored-overlay-enter-active)').filter({has: settings});
    await expect(menu).toHaveAttribute('data-placement', side);
    const button = (await trigger.boundingBox())!;
    const panel = (await menu.boundingBox())!;
    const pointer = (await menu.locator('.map-display-pointer').boundingBox())!;
    const vertical = side === 'above' || side === 'below';
    const axis = vertical ? 'x' : 'y';
    const size = vertical ? 'width' : 'height';
    const center = pointer[axis] + pointer[size] / 2;
    expect(Math.abs(center - button[axis] - button[size] / 2)).toBeLessThan(1);
    // Both ends of the pointer base must land on the straight part of the border.
    const corner = await menu.evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius));
    expect(pointer[axis] - panel[axis]).toBeGreaterThan(corner);
    expect(panel[axis] + panel[size] - pointer[axis] - pointer[size]).toBeGreaterThan(corner);
    const gap = {
        below: pointer.y - (button.y + button.height), above: button.y - (pointer.y + pointer.height),
        right: pointer.x - (button.x + button.width), left: button.x - (pointer.x + pointer.width)
    };
    expect(Math.abs(gap[side])).toBeLessThan(2);
}

test('four independent Maps buttons and one dropdown edit the same view settings', async ({page}) => {
    await page.goto('/?v2=1&vid=0&n=1&vx=0&dd=0&tb=1&bg=world-overview~37');
    await waitForAppReady(page);
    await openLayerDialog(page);
    const header = page.getByTestId('map-tab-0').locator('.single-map-header');
    await expect(header.getByText('Maps', {exact: true})).toHaveCSS('font-weight', '700');
    const group = header.getByRole('group', {name: 'Map display controls'});
    const chevron = group.getByRole('button', {name: 'Map display settings'});
    const menu = page.getByRole('dialog', {name: 'Map display settings'});
    const settings = [
        {name: 'Vertices', enabled: false}, {name: 'Digitization direction', enabled: false},
        {name: 'Background', enabled: true}, {name: 'Tile Grid', enabled: true}
    ];
    await expect(header.locator('button[aria-haspopup=dialog]')).toHaveCount(1);
    await expect(group.getByRole('button')).toHaveCount(5);
    await expect(page.getByTestId('map-tab-0').locator('p-accordion-header')).toHaveCount(0);
    const background = await page.locator('.map-filter').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    await expect(header).toHaveCSS('background-color', background);

    for (const {name, enabled} of settings) {
        const button = group.getByRole('button', {name, exact: true});
        await expect(button).toHaveAttribute('aria-pressed', String(enabled));
        await button.press('Space');
        await expect(button).toHaveAttribute('aria-pressed', String(!enabled));
        await expect(menu).toBeHidden();
    }

    await chevron.press('Enter');
    await expect(chevron).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.getByRole('switch', {name: 'Vertices', exact: true})).toBeFocused();
    const bounds = await chevron.boundingBox();
    await expect(header.locator('.p-accordionheader-toggle-icon')).toHaveCount(0);
    for (const {name} of settings) {
        const toggle = await group.getByRole('button', {name, exact: true}).boundingBox();
        expect(bounds!.width).toBe(toggle!.width - 4);
        expect(bounds!.height).toBe(toggle!.height);
    }
    const mark = (await chevron.locator('svg path').boundingBox())!;
    expect(Math.abs(mark.x + mark.width / 2 - bounds!.x - bounds!.width / 2)).toBeLessThan(0.5);
    expect(Math.abs(mark.y + mark.height / 2 - bounds!.y - bounds!.height / 2)).toBeLessThan(0.5);
    await expectMenuPointsAt(chevron, 'below');
    for (const {name, enabled} of settings.filter(option => option.name !== 'Tile Grid')) {
        const toggle = menu.getByRole('switch', {name, exact: true});
        await expect(toggle).toBeChecked({checked: !enabled});
        await toggle.press('Space');
        await expect(toggle).toBeChecked({checked: enabled});
        await expect(group.getByRole('button', {name, exact: true})).toHaveAttribute('aria-pressed', String(enabled));
    }
    await expect(menu).not.toContainText('NASA Blue Marble:');
    await expect(page.getByTestId('map-attribution')).toContainText('NASA Blue Marble:');
    await expect(menu.getByRole('combobox', {name: 'Background layer'})).toContainText('Blue Marble');
    await expect(menu.getByRole('slider', {name: 'Background opacity'})).toHaveAttribute('aria-valuenow', '37');
    const modes = menu.getByRole('group', {name: 'Tile Grid'});
    await expect(modes.getByRole('button', {name: 'Off'})).toHaveAttribute('aria-pressed', 'true');
    await modes.getByRole('button', {name: 'XYZ'}).click();
    await expect(group.getByRole('button', {name: 'Tile Grid'})).toHaveAttribute('aria-pressed', 'true');
    await modes.getByRole('button', {name: 'XYZ'}).press('Escape');
    await expect(menu).toBeHidden();
    await expect(chevron).toBeFocused();
    await expect(page.getByTestId('map-tree-0')).toBeVisible();
    const gridButton = group.getByRole('button', {name: 'Tile Grid'});
    await gridButton.click();
    await gridButton.click();
    await chevron.click();
    await expect(modes.getByRole('button', {name: 'XYZ'})).toHaveAttribute('aria-pressed', 'true');
});

test('either split view can open its display menu while the other menu is visible', async ({page}) => {
    await page.setViewportSize({width: 1250, height: 800});
    await page.goto('/?v2=1&n=2&vid=0,1&bg=world-overview~37');
    await waitForAppReady(page);
    await openLayerDialog(page);
    for (const index of [0, 1, 0]) {
        const trigger = page.getByTestId(`map-display-options-button-${index}`);
        await trigger.click();
        await expect(page.getByTestId(`map-display-options-${index}`)).toBeVisible();
        await expect(page.getByTestId(`map-display-options-${1 - index}`)).toBeHidden();
        await expectMenuPointsAt(trigger, index === 0 ? 'right' : 'below');
    }
});

test('the display menu opens above its trigger near the bottom right corner', async ({page}) => {
    await page.setViewportSize({width: 1000, height: 800});
    await page.goto('/?v2=1&vid=0&n=1');
    await waitForAppReady(page);
    await openLayerDialog(page);
    const trigger = page.getByTestId('map-display-options-button-0');
    // Reproduce a Maps window moved to the far corner without depending on its drag handle.
    await trigger.evaluate(el => {
        const button = el.getBoundingClientRect();
        el.closest<HTMLElement>('.p-dialog')!.style.translate =
            `${innerWidth - button.right - 16}px ${innerHeight - button.bottom - 16}px`;
    });
    await trigger.click();
    await expectMenuPointsAt(trigger, 'above');
});

test('the display menu fits a short viewport and keeps its nested settings usable', async ({page}) => {
    await page.setViewportSize({width: 390, height: 480});
    await page.goto('/?v2=1&vid=0&n=1&vx=0&tb=1&tgc=ff0000&bg=world-overview~37');
    await waitForAppReady(page);
    await page.getByRole('button', {name: 'Navigation'}).click();
    await page.getByRole('menuitem', {name: /Maps$/}).click();
    const trigger = page.getByRole('button', {name: 'Map display settings'});
    await trigger.click();
    const menu = page.getByRole('dialog', {name: 'Map display settings'});
    await expect(menu).toBeInViewport({ratio: 0.99});
    const toolbar = (await page.locator('main-bar .p-menubar').boundingBox())!;
    expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(toolbar.y + toolbar.height);
    const vertices = menu.getByRole('switch', {name: 'Vertices', exact: true});
    await vertices.click();
    await expect(vertices).toBeChecked();
    const selector = menu.getByRole('combobox', {name: 'Background layer'});
    await selector.click();
    await page.getByRole('option', {name: 'OpenStreetMap', exact: true}).click();
    await expect(selector).toContainText('OpenStreetMap');
    await menu.getByRole('button', {name: 'XYZ'}).click();
    await expect(menu.getByRole('button', {name: 'XYZ'})).toHaveAttribute('aria-pressed', 'true');
    const label = menu.getByText('Tile Grid', {exact: true});
    expect(await label.evaluate(el => {
        const text = document.createRange();
        text.selectNodeContents(el);
        return text.getClientRects().length;
    })).toBe(1);
    const colorInput = menu.getByTestId('tile-grid-color-0').locator('input');
    await colorInput.click();
    const palette = menu.locator('.p-colorpicker-color-selector');
    await palette.click({position: {x: 40, y: 40}});
    await expect.poll(() => new URL(page.url()).searchParams.get('tgc')).not.toBe('ff0000');
    await colorInput.press('Tab');
    await expect(palette).toBeHidden();
    const scale = menu.getByRole('slider', {name: 'Map symbol scale (all views)'});
    await scale.scrollIntoViewIfNeeded();
    await expect(scale).toBeInViewport({ratio: 1});
    await scale.press('End');
    await expect(scale).toHaveAttribute('aria-valuenow', '250');
    const thumb = (await scale.boundingBox())!;
    const popup = (await menu.boundingBox())!;
    expect(thumb.x + thumb.width).toBeLessThanOrEqual(popup.x + popup.width);
    await expectMenuPointsAt(trigger, 'left');
});

test('General Preferences and the display dropdown share one fixed-width scale readout', async ({page}) => {
    await page.goto('/?v2=1&vid=0&n=1');
    await waitForAppReady(page);
    await openLayerDialog(page);
    const chevron = page.getByRole('button', {name: 'Map display settings'});
    await chevron.click();
    const menu = page.getByRole('dialog', {name: 'Map display settings'});
    const scale = menu.getByRole('slider', {name: 'Map symbol scale (all views)'});
    const value = menu.locator('output');
    // Measure CSS layout before the popover's opening transform scales its painted bounds.
    const readLayout = () => menu.locator('map-symbol-scale').evaluate(control => {
        const output = control.querySelector('output')!;
        const slider = control.querySelector<HTMLElement>('p-slider')!;
        return {
            outputWidth: output.offsetWidth,
            outputRight: output.offsetLeft + output.offsetWidth,
            outputMiddle: output.offsetTop + output.offsetHeight / 2,
            sliderLeft: slider.offsetLeft,
            sliderTop: slider.offsetTop,
            sliderBottom: slider.offsetTop + slider.offsetHeight
        };
    });
    await menu.getByText('Map symbol scale (all views)', {exact: true}).click();
    await expect(scale).toBeFocused();
    await scale.press('Home');
    await expect(value).toHaveText('50%');
    const atMin = await readLayout();
    expect(atMin.outputRight).toBeLessThan(atMin.sliderLeft);
    expect(atMin.outputMiddle).toBeGreaterThanOrEqual(atMin.sliderTop);
    expect(atMin.outputMiddle).toBeLessThanOrEqual(atMin.sliderBottom);
    const track = menu.locator('map-symbol-scale p-slider');
    const bounds = (await track.boundingBox())!;
    // Cross the midpoint by one pixel so pointer rounding reaches the 150% step.
    await track.click({position: {x: bounds.width / 2 + 1, y: bounds.height / 2}});
    await expect(scale).toHaveAttribute('aria-valuetext', '150%');
    await scale.press('End');
    await expect(value).toHaveText('250%');
    expect(await readLayout()).toEqual(atMin);
    await menu.getByRole('button', {name: 'More settings'}).click();
    const preferences = page.getByRole('dialog', {name: 'Preferences', exact: true});
    await expect(menu).toBeHidden();
    await expect(preferences.getByTestId('preferences-tab-general')).toHaveAttribute('aria-selected', 'true');
    const preference = preferences.getByRole('slider', {name: 'Map symbol scale (all views)'});
    await expect(preference).toHaveAttribute('aria-valuenow', '250');
    await preference.press('ArrowLeft');
    await expect(preference).toHaveAttribute('aria-valuetext', '245%');
    await expect(preferences.getByTestId('max-tiles-to-load')).toBeVisible();
    await preferences.getByTestId('preferences-tab-rendering').click();
    await expect(preferences.getByTestId('max-tiles-to-load')).toBeHidden();
    await preferences.getByRole('button', {name: 'Close', exact: true}).click();
    await openLayerDialog(page);
    await chevron.click();
    await expect(scale).toHaveAttribute('aria-valuenow', '245');
    await menu.getByRole('button', {name: 'More settings'}).click();
    await expect(preference).toBeVisible();
    await page.reload();
    await waitForAppReady(page);
    await openPreferencesDialog(page);
    await expect(preference).toHaveAttribute('aria-valuenow', '245');
});

test('each map paints its own background color with imagery off and restores it from the link', async ({page}) => {
    await page.goto('/?v2=1&n=2&vid=0,1&f=0&sync=&bg=~0~123456,~0~654321&tb=0,0&m=0');
    await waitForAppReady(page);
    const canvases = [0, 1].map(index => page.getByTestId(`mapViewContainer-${index}`).locator('canvas').first());
    const colors = [[18, 52, 86], [101, 67, 33]];
    for (const [index, canvas] of canvases.entries()) {
        await expect(canvas).toHaveCSS('background-color', `rgb(${colors[index].join(', ')})`);
        const bounds = (await canvas.boundingBox())!;
        const pixel = await page.screenshot({clip: {
            x: Math.floor(bounds.x + bounds.width * 0.6), y: Math.floor(bounds.y + bounds.height * 0.68),
            width: 1, height: 1
        }});
        const painted = await page.evaluate(async png => {
            const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
            const ctx = document.createElement('canvas').getContext('2d')!;
            ctx.drawImage(image, 0, 0);
            image.close();
            return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
        }, pixel.toString('base64'));
        expect(painted).toEqual(colors[index]);
    }
    await openLayerDialog(page);
    await page.getByTestId('map-display-options-button-0').click();
    const menu = page.getByTestId('map-display-options-0');
    await expect(menu.getByRole('switch', {name: 'Background', exact: true})).not.toBeChecked();
    const picker = menu.getByLabel('Background color', {exact: true});
    await picker.click();
    await menu.locator('.p-colorpicker-color-selector').click({position: {x: 40, y: 45}});
    await expect.poll(() => new URL(page.url()).searchParams.get('bg')).toMatch(/^~0~(?!123456)[a-f0-9]{6},~0~654321$/);
    // Saving to the link and painting the canvas happen on separate updates.
    const [leftBackground] = new URL(page.url()).searchParams.get('bg')!.split(',');
    const hex = leftBackground.split('~')[2];
    const channels = [0, 2, 4].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
    const color = `rgb(${channels.join(', ')})`;
    await expect(canvases[0]).toHaveCSS('background-color', color);
    await expect(canvases[1]).toHaveCSS('background-color', 'rgb(101, 67, 33)');
    await page.reload();
    await waitForAppReady(page);
    await expect(canvases[0]).toHaveCSS('background-color', color);
    await expect(canvases[1]).toHaveCSS('background-color', 'rgb(101, 67, 33)');
});
