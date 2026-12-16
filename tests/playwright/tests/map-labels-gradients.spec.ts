import {expect, test} from '../fixtures/test';
import {mcpClient} from '../utils/mcp-client';
import {requireTestMapSource} from '../utils/backend-helpers';
import {closeLayerDialog, enableMapLayer, openLayerDialog, waitForAppReady} from '../utils/ui-helpers';
import {TEST_LAYER_NAMES, TEST_MAP_NAMES} from '../utils/test-params';

test.use({stateSnapshot: null});

test('catalog captions follow a reload and retain canonical map and layer IDs', async ({page, request}) => {
    await requireTestMapSource(request);
    const [mapId] = TEST_MAP_NAMES, [layerId] = TEST_LAYER_NAMES;
    // A profile saved by an earlier release may still have the retired preference.
    await page.addInitScript(id => localStorage.setItem('mapLayerLabelOverrides',
        JSON.stringify([{mapId: id, mapLabel: 'Obsolete personal caption'}])), mapId);
    await page.route(/\/sources(?:\?.*)?$/, async route => {
        const response = await route.fetch();
        const sources = await response.json();
        const source = sources.find((entry: {mapId: string}) => entry.mapId === mapId);
        source.mapLabel = 'Regional catalog';
        source.layers[layerId].layerLabel = 'Readable ways';
        const headers = response.headers();
        delete headers['content-length'];
        delete headers['content-encoding'];
        await route.fulfill({response, headers, json: sources});
    });
    await page.goto('/?v2=1&vid=0&n=1&f=0&lon=11&lat=48&alt=1000&bg=~0&l=');
    await waitForAppReady(page);
    await enableMapLayer(page, 'Regional catalog', 'Readable ways');
    await page.reload();
    await waitForAppReady(page);
    await openLayerDialog(page);
    const tree = page.getByTestId('map-tree-0');
    await expect(tree.getByRole('checkbox', {name: 'Regional catalog', exact: true})).toBeChecked();
    await expect(tree.getByRole('checkbox', {name: 'Readable ways', exact: true})).toBeChecked();
    await expect(tree.getByText('Obsolete personal caption', {exact: true})).toHaveCount(0);
    const url = new URL(page.url());
    expect(url.searchParams.getAll('map')).toContain(mapId);
    expect(url.searchParams.getAll('l').some(value => value.includes(layerId))).toBe(true);
});

/** Full and Present share delivered result channels; changing palettes must retain search progress. */
test('automatic numeric ranges are reversible and retain search results', async ({page, request}) => {
    test.skip(process.env['EB_MAPGET_MCP_LOCAL'] !== '1', 'Uses the real MCP/browser connection');
    await requireTestMapSource(request);
    const filterGenerations = new Set<string>();
    page.on('websocket', socket => {
        if (!new URL(socket.url()).pathname.endsWith('/interactive')) return;
        socket.on('framesent', frame => {
            if (typeof frame.payload !== 'string') return;
            const groups = JSON.parse(frame.payload).requests ?? [];
            for (const {filterId, generation} of groups) {
                if (filterId?.includes('/search/')) filterGenerations.add(JSON.stringify([filterId, generation]));
            }
        });
    });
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
    await expect.poll(() => filterGenerations.size).toBeGreaterThan(0);
    let activeGenerations = new Set(filterGenerations);
    const assertRetainedRun = async () => {
        const current = await read();
        expect(current.status.resultCount).toBe(count);
        expect(current.status.runId).toBe(runId);
        expect(current.searchComplete).toBe(true);
        expect(filterGenerations).toEqual(activeGenerations);
    };
    expect(count).toBeGreaterThan(0);
    expect(state.settings.searchStyleRules[0].color.rangeMode).toBe('full');
    const tabs = page.getByTestId('feature-search-panel');
    const panel = tabs.getByTestId(/^feature-search-style-panel-/).first();
    const color = panel.locator('search-style-color');
    const range = color.getByRole('combobox', {name: 'Gradient value range', exact: true});
    // A rerun can return to Results while the expanded rule remains mounted in a hidden tab.
    const showGradientRange = async (label: string) => {
        await expect(tabs.getByRole('tab', {name: 'Results ' + count, exact: true})).toBeVisible();
        await tabs.getByRole('tab', {name: /^Visualization/}).click();
        const header = panel.locator('.p-accordionheader');
        await expect(header).toBeVisible();
        if (await header.getAttribute('aria-expanded') === 'false') await header.press('Enter');
        await expect(range).toBeVisible();
        await expect(range).toContainText(label);
    };
    await showGradientRange('Full value range');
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
    activeGenerations = new Set(filterGenerations);
    expect(count).toBeGreaterThan(0);
    expect(state.settings.searchStyleRules[0].color.rangeMode).toBe('present');
    await showGradientRange('Present value range');
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('53');
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('54');
    await range.click();
    await page.getByRole('option', {name: 'Full value range', exact: true}).click();
    await expect(color.locator('.search-style-color-gradient-tags')).toContainText('255');
    await color.getByRole('button', {name: /Edit stops$/}).click();
    await expect.poll(async () => (await read()).settings.searchStyleRules[0].color.rangeMode).toBe('custom');
    await expect(color.locator('.search-style-color-value-input').first()).toHaveValue('0');
    await expect(color.locator('.search-style-color-value-input')).toHaveCount(7);
    await assertRetainedRun();
});
