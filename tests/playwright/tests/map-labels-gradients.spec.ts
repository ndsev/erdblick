import {expect, test} from '../fixtures/test';
import {mcpClient} from '../utils/mcp-client';
import {requireTestMapSource} from '../utils/backend-helpers';
import {closeLayerDialog, enableMapLayer, openLayerDialog, openPreferencesDialog, waitForAppReady} from '../utils/ui-helpers';
import {TEST_LAYER_NAMES, TEST_MAP_NAMES} from '../utils/test-params';

test.use({stateSnapshot: null});

/** Personal rules exercise the real native matcher and AppState persistence through the UI. */
test('personal map labels preserve IDs and survive reload', async ({page, request}) => {
    await requireTestMapSource(request);
    await page.goto('/?v2=1&vid=0&n=1&f=0&lon=11&lat=48&alt=1000&bg=~0&l=');
    await waitForAppReady(page);
    const preferences = await openPreferencesDialog(page);
    await preferences.getByRole('tab', {name: 'Map & Layer Labels', exact: true}).click();
    const editor = preferences.locator('map-layer-labels-preferences');
    await editor.getByRole('button', {name: /Add mapping$/}).click();
    await editor.getByRole('textbox', {name: 'Map ID or pattern', exact: true}).fill(TEST_MAP_NAMES[0]);
    await editor.getByRole('textbox', {name: 'Display label', exact: true}).fill('Readable test map');
    await expect(editor.locator('.match-count')).toHaveText('1 matches');
    await editor.getByRole('button', {name: /Add mapping$/}).click();
    const layerRow = editor.locator('.label-row').last();
    await layerRow.getByRole('combobox', {name: 'Label target type'}).click();
    await page.getByRole('option', {name: 'Layer', exact: true}).click();
    await layerRow.getByRole('textbox', {name: 'Layer ID or pattern'}).fill('Way*');
    await layerRow.getByRole('textbox', {name: 'Display label'}).fill('Readable ways');
    await expect(editor.locator('.match-count')).toHaveText(['1 matches', '1 matches']);
    await editor.getByRole('button', {name: /Apply$/}).click();
    await preferences.getByRole('button', {name: /Close$/}).last().click();
    await openLayerDialog(page);
    const tree = page.getByTestId('map-layer-dialog');
    await expect(tree.getByText('Readable test map', {exact: true})).toBeVisible();
    const icon = tree.locator('.pi-info-circle').and(page.locator(`[aria-label="${TEST_MAP_NAMES[0]}"]`));
    await expect(icon).toBeVisible();
    await icon.hover();
    await expect(page.locator('.p-tooltip-text').filter({hasText: TEST_MAP_NAMES[0]})).toBeVisible();
    const sources = await (await request.get('/sources')).json();
    expect(sources.some((source: {mapId: string}) => source.mapId === TEST_MAP_NAMES[0])).toBe(true);
    expect(page.url()).not.toContain('Readable');
    await page.reload();
    await waitForAppReady(page);
    await openLayerDialog(page);
    await expect(page.getByTestId('map-layer-dialog').getByText('Readable test map', {exact: true})).toBeVisible();
    await closeLayerDialog(page);
    await enableMapLayer(page, 'Readable test map', 'Readable ways');
    const reopened = await openPreferencesDialog(page);
    await reopened.getByRole('tab', {name: 'Map & Layer Labels', exact: true}).click();
    await reopened.getByRole('button', {name: 'Delete label mapping'}).first().click();
    await reopened.getByRole('button', {name: /Apply$/}).click();
    await reopened.getByRole('button', {name: /Close$/}).last().click();
    await openLayerDialog(page);
    await expect(page.getByTestId('map-layer-dialog').getByRole('checkbox', {name: TEST_MAP_NAMES[0], exact: true})).toBeVisible();
    await expect(page.getByTestId('map-layer-dialog').getByRole('checkbox', {name: 'Readable ways', exact: true})).toBeChecked();
});

/** Full and Present share delivered result channels; changing palettes must retain search progress. */
test('automatic numeric ranges are reversible and retain search results', async ({page, request}) => {
    test.skip(process.env['EB_MAPGET_MCP_LOCAL'] !== '1', 'Uses the real MCP/browser connection');
    await requireTestMapSource(request);
    await page.goto('/?v2=1&vid=0&n=1&f=0&lon=11&lat=48&alt=1000&bg=~0&l=');
    await waitForAppReady(page);
    await enableMapLayer(page, TEST_MAP_NAMES[0], TEST_LAYER_NAMES[0]);
    const mcp = mcpClient(request);
    await expect.poll(async () => (await mcp.sessions()).length).toBe(1);
    const clientId = (await mcp.sessions())[0].clientId;
    const started = await mcp.call('viewer_start_search', {clientId, query: 'attributeValue.speed >= 0', scope: 'attribute',
        mapLayers: [{mapId: TEST_MAP_NAMES[0], layerId: TEST_LAYER_NAMES[0]}], viewIds: ['0'], tileLevels: [13]});
    expect(started.isError, JSON.stringify(started)).not.toBe(true);
    const searchId = started.structuredContent.searchId;
    const read = async () => {
        const response = await mcp.call('viewer_get_search', {clientId, searchId});
        expect(response.isError, JSON.stringify(response)).not.toBe(true);
        return response.structuredContent;
    };
    await expect.poll(async () => (await read()).preparation.status).not.toBe('preparing');
    let state = await read();
    if (state.preparation.status === 'needs-choice') {
        const interpretation = state.preparation.interpretations.find((item: {kind: string}) => item.kind === 'attribute');
        expect(interpretation).toBeDefined();
        const selected = await mcp.call('viewer_choose_search_interpretations', {clientId, searchId, interpretationIds: [interpretation.id]});
        expect(selected.isError, JSON.stringify(selected)).not.toBe(true);
    }
    await expect.poll(async () => (await read()).searchComplete).toBe(true);
    state = await read();
    let count = state.status.resultCount;
    let runId = state.status.runId;
    const assertRetainedRun = async () => {
        const current = await read();
        expect(current.status.resultCount).toBe(count);
        expect(current.status.runId).toBe(runId);
        expect(current.searchComplete).toBe(true);
    };
    expect(count).toBeGreaterThan(0);
    expect(state.settings.searchStyleRules[0].color.rangeMode).toBe('full');
    await page.getByRole('tab', {name: /^Visualization/}).click();
    const panel = page.getByTestId(/^feature-search-style-panel-/).first();
    await panel.locator('.p-accordionheader').press('Enter');
    const color = panel.locator('search-style-color');
    const range = color.getByRole('combobox', {name: 'Gradient value range', exact: true});
    await expect(range).toContainText('Full value range');
    await range.click();
    await page.getByRole('option', {name: 'Present value range', exact: true}).click();
    await expect.poll(async () => (await read()).settings.searchStyleRules[0].color.rangeMode).toBe('present');
    await expect(color.getByText('Waiting for a completed', {exact: false})).toHaveCount(0);
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('50');
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('54');
    await assertRetainedRun();
    await color.getByRole('combobox', {name: 'Color palette', exact: true}).click();
    await page.getByRole('option', {name: 'viridis', exact: true}).click();
    await expect.poll(async () => (await read()).settings.searchStyleRules[0].color.paletteId).toBe('viridis');
    await assertRetainedRun();
    // A changed scope must replace its extrema and keep the selected automatic mode.
    const rerun = await mcp.call('viewer_control_search', {clientId, searchId, operation: 'rerun', query: 'attributeValue.speed >= 53'});
    expect(rerun.isError, JSON.stringify(rerun)).not.toBe(true);
    await expect.poll(async () => (await read()).status.runId).not.toBe(runId);
    await expect.poll(async () => (await read()).searchComplete).toBe(true);
    state = await read();
    runId = state.status.runId;
    count = state.status.resultCount;
    expect(count).toBeGreaterThan(0);
    expect(state.settings.searchStyleRules[0].color.rangeMode).toBe('present');
    if (!(await color.isVisible())) await panel.locator('.p-accordionheader').press('Enter');
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('53');
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('54');
    await range.click();
    await page.getByRole('option', {name: 'Full value range', exact: true}).click();
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('255');
    await color.getByRole('button', {name: /Edit stops$/}).click();
    await expect.poll(async () => (await read()).settings.searchStyleRules[0].color.rangeMode).toBe('custom');
    await expect(color.locator('.search-style-color-value-input').first()).toHaveValue('0');
    await assertRetainedRun();
});
