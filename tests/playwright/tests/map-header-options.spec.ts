import {expect, test} from '../fixtures/test';
import {openLayerDialog, openPreferencesDialog, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

test('four independent Maps buttons and one dropdown edit the same view settings', async ({page}) => {
    await page.goto('/?v2=1&vid=0&n=1&vx=0&dd=0&tb=1&bg=world-overview~37');
    await waitForAppReady(page);
    await openLayerDialog(page);
    const header = page.getByTestId('map-tab-0').locator('p-accordion-header');
    const group = header.getByRole('group', {name: 'Map display controls'});
    const chevron = group.getByRole('button', {name: 'Map display settings'});
    const menu = page.getByRole('dialog', {name: 'Map display settings'});
    const settings = [
        {name: 'Vertices', enabled: false}, {name: 'Digitization direction', enabled: false},
        {name: 'Background', enabled: true}, {name: 'Tile Grid', enabled: true}
    ];
    await expect(header.locator('button[aria-haspopup=dialog]')).toHaveCount(1);
    await expect(group.getByRole('button')).toHaveCount(5);
    const expanded = await header.getAttribute('aria-expanded');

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
    for (const {name, enabled} of settings) {
        const toggle = menu.getByRole('switch', {name, exact: true});
        await expect(toggle).toBeChecked({checked: !enabled});
        await toggle.press('Space');
        await expect(toggle).toBeChecked({checked: enabled});
        await expect(group.getByRole('button', {name, exact: true})).toHaveAttribute('aria-pressed', String(enabled));
    }
    await expect(menu.getByRole('combobox', {name: 'Background layer'})).toContainText('Blue Marble');
    await expect(menu.getByRole('slider', {name: 'Background opacity'})).toHaveAttribute('aria-valuenow', '37');
    await menu.getByRole('switch', {name: 'Tile Grid'}).press('Escape');
    await expect(menu).toBeHidden();
    await expect(chevron).toBeFocused();
    await expect(header).toHaveAttribute('aria-expanded', expanded!);
});

test('the display menu fits a short viewport and keeps its nested settings usable', async ({page}) => {
    await page.setViewportSize({width: 390, height: 480});
    await page.goto('/?v2=1&vid=0&n=1&tb=1&tgc=ff0000&bg=world-overview~37');
    await waitForAppReady(page);
    await page.getByRole('button', {name: 'Navigation'}).click();
    await page.getByRole('menuitem', {name: /Maps$/}).click();
    await page.getByRole('button', {name: 'Map display settings'}).click();
    const menu = page.getByRole('dialog', {name: 'Map display settings'});
    await expect(menu).toBeInViewport({ratio: 0.99});
    const selector = menu.getByRole('combobox', {name: 'Background layer'});
    await selector.click();
    await page.getByRole('option', {name: 'OpenStreetMap', exact: true}).click();
    await expect(selector).toContainText('OpenStreetMap');
    await menu.getByRole('radio', {name: 'XYZ'}).check();
    await expect(menu.getByRole('radio', {name: 'XYZ'})).toBeChecked();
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
    await expect(scale).toHaveValue('250');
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
        const slider = control.querySelector('input')!;
        return {
            outputWidth: output.offsetWidth,
            outputRight: output.offsetLeft + output.offsetWidth,
            outputMiddle: output.offsetTop + output.offsetHeight / 2,
            sliderLeft: slider.offsetLeft,
            sliderTop: slider.offsetTop,
            sliderBottom: slider.offsetTop + slider.offsetHeight
        };
    });
    await scale.press('Home');
    await expect(value).toHaveText('50%');
    const atMin = await readLayout();
    expect(atMin.outputRight).toBeLessThan(atMin.sliderLeft);
    expect(atMin.outputMiddle).toBeGreaterThanOrEqual(atMin.sliderTop);
    expect(atMin.outputMiddle).toBeLessThanOrEqual(atMin.sliderBottom);
    await scale.press('End');
    await expect(value).toHaveText('250%');
    expect(await readLayout()).toEqual(atMin);
    await scale.press('Escape');

    const preferences = await openPreferencesDialog(page);
    await preferences.getByTestId('preferences-tab-general').click();
    const preference = preferences.getByRole('slider', {name: 'Map symbol scale (all views)'});
    await expect(preference).toHaveValue('250');
    await preference.press('ArrowLeft');
    await expect(preference).toHaveAttribute('aria-valuetext', '245%');
    await preferences.getByRole('button', {name: 'Close', exact: true}).click();
    await openLayerDialog(page);
    await chevron.click();
    await expect(scale).toHaveValue('245');
    await page.reload();
    await waitForAppReady(page);
    await openPreferencesDialog(page);
    await expect(preference).toHaveValue('245');
});
