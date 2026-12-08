import type {Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {expect, test} from '../fixtures/test';
import {clickPrefButton, dismissSurveyIfPresent, openPreferencesDialog, waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot: null});

const emptyView = '/?v2=1&n=1&vid=0&m=1&f=0&sync=&lon=11&lat=48&alt=100000&h=0&p=-1&r=0&px=0&py=0&pz=0&m2d=1&bg=world-overview~0&tb=0&l=';

async function openViewer(page: Page) {
    await page.goto(emptyView);
    await waitForAppReady(page);
    await dismissSurveyIfPresent(page);
}

async function openLogs(page: Page) {
    await page.getByTestId('diagnostics-status').click();
    await page.getByRole('button', {name: 'Open Log', exact: true}).click();
    return page.getByRole('dialog', {name: 'Diagnostics Log', exact: true});
}

for (const outcome of ['editable', 'read-only', 'error'] as const) {
    test(`datasource ${outcome} response replaces the spinner without further input`, async ({page}) => {
        await openViewer(page);
        let release!: () => void;
        const gate = new Promise<void>(resolve => release = resolve);
        let requests = 0;
        await page.route('**/config', async route => {
            requests++;
            await gate;
            await route.fulfill(outcome === 'error'
                ? {status: 503, body: 'temporarily unavailable'}
                : {json: {model: {sources: [], fixture: 'delayed configuration'}, schema: {}, readOnly: outcome === 'read-only'}});
        });
        await clickPrefButton(page, 'Datasources');
        const dialog = page.getByRole('dialog', {name: 'DataSource Configuration Editor', exact: true});
        await expect(dialog.getByTestId('datasources-loading')).toBeVisible();
        release();
        // Assertions only from this point: no click, mouse move, key, or forced render.
        await expect(dialog.getByTestId('datasources-loading')).toHaveCount(0, {timeout: 5000});
        if (outcome === 'error') {
            await expect(dialog.getByTestId('datasources-error')).toContainText('503');
        } else {
            await expect(dialog.locator('.cm-content')).toContainText('delayed configuration');
            if (outcome === 'read-only') await expect(dialog.locator('.cm-content')).toHaveAttribute('aria-readonly', 'true');
            else await expect(dialog.locator('.cm-content')).not.toHaveAttribute('aria-readonly', 'true');
            await expect(dialog.getByRole('button', {name: /Apply$/})).toHaveCount(outcome === 'editable' ? 1 : 0);
        }
        expect(requests).toBe(1);
        if (outcome === 'read-only') {
            // After proving the no-input transition, verify edit protection too.
            const content = dialog.locator('.cm-content');
            const before = await content.textContent();
            await content.click();
            await page.keyboard.insertText('should not be inserted');
            await expect(content).toHaveText(before!);
        }
    });
}

test('a real toast-only error remains in Logs and exported JSON after dismissal', async ({page}) => {
    await openViewer(page);
    const preferences = await openPreferencesDialog(page);
    await preferences.getByTestId('preferences-tab-rendering').click();
    await preferences.getByTestId('max-tiles-to-load').fill('-1');
    await preferences.getByTestId('max-tiles-to-load').press('Enter');
    const message = 'Please enter valid tile limits!';
    const notice = page.getByTestId('info-message').filter({hasText: message});
    await expect(notice).toBeVisible();
    await notice.getByTestId('info-message-close').click();
    await preferences.getByRole('button', {name: /Close$/}).last().click();
    const logs = await openLogs(page);
    await expect(logs.getByRole('cell', {name: message, exact: true})).toHaveCount(1);
    await logs.getByRole('button', {name: 'Export', exact: true}).click();
    const exported = page.waitForEvent('download');
    await page.getByRole('dialog', {name: 'Export Diagnostics Data', exact: true}).getByRole('button', {name: 'Export JSON', exact: true}).click();
    const download = await exported;
    const bundle = JSON.parse(await readFile((await download.path())!, 'utf8'));
    expect(bundle.logs.filter((entry: {message: string}) => entry.message === message)).toHaveLength(1);
});

test('an incompatible source is logged at startup without contaminating hover field inputs', async ({page}) => {
    const message = 'Fixture datasource protocol is incompatible';
    await page.route('**/sources?**', async route => {
        const response = await route.fetch();
        const sources = await response.json();
        await route.fulfill({response, json: [...sources, {mapId: 'Unavailable fixture', sourceId: 'unavailable-fixture',
            configIndex: 900, status: 'failed', statusMessage: message, layers: {}}]});
    });
    await openViewer(page);
    const preferences = await openPreferencesDialog(page);
    await preferences.getByTestId('preferences-tab-hover-labels').click();
    await preferences.getByRole('button', {name: /Add field$/}).click();
    await expect(preferences).not.toContainText(message);
    await expect(preferences).not.toContainText('Schema fields are unavailable');
    await preferences.getByRole('button', {name: /Close$/}).last().click();
    const logs = await openLogs(page);
    await expect(logs.getByRole('cell').filter({hasText: message})).toHaveCount(1);
});

test.describe('missing saved map', () => {
    test.use({stateSnapshot: 'unavailable_selection'});
    test('keeps restored docked and floating inspectors visible without an unhandled error', async ({page}) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto('/');
        await waitForAppReady(page);
        await dismissSurveyIfPresent(page);
        const notices = page.getByTestId('inspection-resolution-error');
        await expect(notices).toHaveCount(2);
        for (const notice of await notices.all()) {
            await expect(notice).toBeVisible();
            await expect(notice).toBeInViewport();
            await expect(notice).toHaveText('Could not open selection: map Missing fixture is currently not available.');
        }
        expect(errors).toEqual([]);
        await page.locator('inspection-panel-dialog').getByTestId('surface-close-button').click();
        await expect(notices).toHaveCount(1);
        await page.locator('inspection-panel').getByTestId('surface-close-button').click();
        await expect(notices).toHaveCount(0);
    });
});
