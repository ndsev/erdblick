import {expect, test} from '../fixtures/test';
import {navigateToRoot, openPreferencesDialog} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

test('point-cloud sampling applies one persisted threshold and preserves an explicit opt-out', async ({page}) => {
    await navigateToRoot(page);
    let preferences = await openPreferencesDialog(page);
    await preferences.getByTestId('preferences-tab-rendering').click();
    await expect(preferences.getByTestId('rendering-memory-preferences')).toHaveCount(0);
    const sampling = preferences.getByTestId('point-cloud-downsampling');
    await expect(sampling.getByRole('button', {name: 'On'})).toHaveAttribute('aria-pressed', 'true');
    const threshold = preferences.getByTestId('point-cloud-max-points');
    await expect(threshold).toHaveValue('14000000');
    const slider = preferences.getByTestId('point-cloud-max-points-slider').getByRole('slider');
    await slider.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(threshold).toHaveValue('13900000');
    await threshold.fill('500000');
    expect(await page.evaluate(() => window.ebDebug!.viewSettings.pointCloudPolicy.maxPoints)).toBe(14_000_000);
    await sampling.getByRole('button', {name: 'Off'}).click();
    await expect(threshold).toBeDisabled();
    await expect(preferences.getByTestId('point-cloud-apply').getByRole('button')).toBeDisabled();
    await sampling.getByRole('button', {name: 'On'}).click();
    await expect(threshold).toHaveValue('500000');
    await threshold.press('Enter');
    await expect.poll(() => page.evaluate(() =>
        window.ebDebug!.viewSettings.pointCloudPolicy.maxPoints
    )).toBe(500_000);
    await sampling.getByRole('button', {name: 'Off'}).click();
    await expect(threshold).toBeDisabled();
    await expect.poll(() => page.evaluate(() =>
        localStorage.getItem('pointCloudDownsamplingEnabled')
    )).toBe('0');

    await page.reload();
    preferences = await openPreferencesDialog(page);
    await preferences.getByTestId('preferences-tab-rendering').click();
    await expect(sampling.getByRole('button', {name: 'Off'})).toHaveAttribute('aria-pressed', 'true');
    await expect(preferences.getByTestId('point-cloud-max-points')).toHaveValue('500000');
    await expect(preferences.getByTestId('rendering-memory-preferences')).toHaveCount(0);
    expect(await page.evaluate(() =>
        window.ebDebug!.subsetRenderPresentation().fatalPresentationFailures
    )).toBe(0);
});
