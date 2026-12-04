import {expect, test} from '../fixtures/test';
import {openLayerDialog, openPreferencesDialog, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

test('Maps header icons toggle the setting and their dropdowns edit the same value', async ({page}) => {
    await page.goto('/?v2=1&vid=0&n=1&vx=0&tb=1&bg=world-overview~37');
    await waitForAppReady(page);
    await openLayerDialog(page);
    const header = page.getByTestId('map-tab-0').locator('p-accordion-header');
    await expect(header.locator('button[aria-haspopup=dialog]')).toHaveCount(3);
    const expanded = await header.getAttribute('aria-expanded');

    for (const key of ['vertices', 'tile-grid', 'background']) {
        const button = header.getByTestId(key + '-button-0');
        const chevron = header.getByTestId(key + '-menu-button-0');
        const menu = page.getByTestId(key + '-popover-0');
        const initial = await button.getAttribute('aria-pressed') === 'true';
        await button.focus();
        await button.press('Space');
        await expect(button).toHaveAttribute('aria-pressed', String(!initial));
        await expect(chevron).toHaveAttribute('aria-expanded', 'false');
        await expect(menu).toBeHidden();

        await chevron.press('Enter');
        await expect(chevron).toHaveAttribute('aria-expanded', 'true');
        await expect(button).toHaveAttribute('aria-pressed', String(!initial));
        const toggle = menu.getByRole('switch').first();
        await expect(toggle).toBeChecked({checked: !initial});
        await expect(toggle).toBeFocused();
        await toggle.press('Space');
        await expect(button).toHaveAttribute('aria-pressed', String(initial));
        await expect(toggle).toBeChecked({checked: initial});
        if (key === 'background') {
            await expect(menu.getByTestId('background-select-0')).toContainText('Blue Marble');
            await expect(menu.getByTestId('background-opacity-slider-0').getByRole('slider'))
                .toHaveAttribute('aria-valuenow', '37');
        }
        await toggle.press('Escape');
        await expect(menu).toBeHidden();
        await expect(chevron).toBeFocused();
        await expect(header).toHaveAttribute('aria-expanded', expanded!);
    }
});

test('General Preferences and the geometry dropdown share one fixed-width scale readout', async ({page}) => {
    await page.goto('/?v2=1&vid=0&n=1');
    await waitForAppReady(page);
    await openLayerDialog(page);
    const chevron = page.getByTestId('vertices-menu-button-0');
    await chevron.click();
    const menu = page.getByTestId('vertices-popover-0');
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
