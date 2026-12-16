import type {APIRequestContext, BrowserContext, Page} from '@playwright/test';
import {expect, test} from '../fixtures/test';
import {waitForAppReady} from '../utils/ui-helpers';
import {viewerActions} from '../utils/viewer-contract';

test.skip(({browserName}) => browserName !== 'chromium' || process.env.EB_VIEWPORT_ADMISSION_REPLAY !== '1',
    'Uses the native grid fixture and Chromium network throttling on a dedicated server.');
const viewport = {width: 1905, height: 2053};
const layer = {mapId: 'TestMap', layerId: 'WayLayer'};
const poll = {timeout: 60_000, intervals: [75, 125, 250]};

interface Offer {
    requestId: number;
    timeMs: number;
    entries: number;
    indexed: boolean;
    searchOutputs: number;
    retained: number;
    newOutputs: number;
}

interface WireGroup {
    filterId?: string;
    generation?: number;
    partitions?: {kind: string; id: number | string}[];
}

/** Observe actual outgoing offers. Each output is identified within its owning filter generation. */
async function openViewer(context: BrowserContext, origin: string, small = false) {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const sockets = new Set<string>();
    const offers: Offer[] = [];
    let previous = new Set<string>();
    cdp.on('Network.webSocketCreated', ({requestId, url}) => {
        if (['/interactive', '/tiles'].includes(new URL(url).pathname)) sockets.add(requestId);
    });
    cdp.on('Network.webSocketFrameSent', ({requestId, response}) => {
        if (!sockets.has(requestId) || response.opcode !== 1) return;
        const body = JSON.parse(response.payloadData);
        if (!Array.isArray(body.requests)) return;
        const groups = body.requests as WireGroup[];
        const keys = new Set(groups.filter(g => g.filterId?.includes('/search/')).flatMap(g =>
            (g.partitions ?? []).map(p => JSON.stringify([g.filterId, g.generation, p.kind, p.id]))));
        if (!keys.size && (!offers.length || groups.length)) return;
        const entries = groups.reduce((count, g) => count + Math.max(1, g.partitions?.length ?? 0), 0);
        const retained = [...keys].filter(key => previous.has(key)).length;
        offers.push({requestId: body.requestId, timeMs: Date.now(), entries, indexed: Object.hasOwn(body, 'chunk'), searchOutputs: keys.size,
            retained, newOutputs: keys.size - retained});
        previous = keys;
    });
    await cdp.send('Network.enable');
    const camera = small ? 'lon=11&lat=40&alt=350' : 'lon=10&lat=40&alt=10800';
    await page.goto(origin + '/?' + camera + '&h=0&p=-1.57079633&r=0&tll=1&bg=none');
    await waitForAppReady(page);
    await expect.poll(async () => {
        const result = await page.evaluate(() => window.ebDebug?.executeAction('viewer_list_layers', {}));
        return result && viewerActions.viewer_list_layers.outputSchema.parse(result).items.some(item =>
            item.mapId === layer.mapId && item.id === layer.layerId && item.schemaStatus === 'ready');
    }, poll).toBe(true);
    return {page, offers, slow: () => cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000, connectionType: 'cellular3g'
    })};
}

/** Run the same viewer actions served by MCP; polling stays local to the tab being observed. */
async function start(page: Page, query: string, autoUpdate = false) {
    const input = {query, scope: 'feature', mapLayers: [layer], tileLevels: [15], viewIds: ['0'], autoUpdate};
    const started = await page.evaluate(args => window.ebDebug!.executeAction('viewer_start_search', args), input);
    const {searchId} = viewerActions.viewer_start_search.outputSchema.parse(started);
    return async () => {
        const result = await page.evaluate(id => window.ebDebug!.executeAction('viewer_get_search', {searchId: id}), searchId);
        const {status, searchComplete} = viewerActions.viewer_get_search.outputSchema.parse(result);
        return {complete: searchComplete, done: status.progressDone, total: status.progressTotal,
            matches: status.resultCount, errors: status.errors};
    };
}

async function accounting(request: APIRequestContext) {
    const response = await request.get('/status-data');
    expect(response.ok()).toBe(true);
    const ws = (await response.json()).tilesWebsocket;
    return {sessions: ws['active-sessions'], credits: ws['request-window']['reserved-credits'],
        indexBytes: ws['request-index-allocated-bytes'], queued: ws['pending-controller-frames']};
}

test('one slow installation keeps its window while independent large and small viewers finish', async ({
    browser, baseURL, request
}, testInfo) => {
    test.setTimeout(150_000);
    const healthyContexts = await Promise.all([browser.newContext({viewport}), browser.newContext({viewport})]);
    const slowContext = await browser.newContext({viewport});
    try {
        const [large, small] = await Promise.all(healthyContexts.map((ctx, i) => openViewer(ctx, baseURL!, i === 1)));
        await expect.poll(() => accounting(request), poll).toMatchObject({sessions: 2, credits: 0, queued: 0});
        const idlePair = await accounting(request);
        const slow = await openViewer(slowContext, baseURL!);
        await slow.slow();
        const readSlow = await start(slow.page, 'true');
        await expect.poll(() => slow.offers[0]?.searchOutputs, poll).toBe(128);
        const [readLarge, readSmall] = await Promise.all([start(large.page, 'tileId % 64 == 0'), start(small.page, 'true')]);
        const [slowAtSmallCompletion, , sample] = await Promise.all([
            (async () => {
                await expect.poll(readSmall, poll).toMatchObject({done: 1, total: 1, matches: 60, complete: true, errors: []});
                return readSlow();
            })(),
            expect.poll(readLarge, poll).toMatchObject({done: 238, total: 238, matches: 182, complete: true, errors: []}),
            (async () => {
                await expect.poll(async () => (await readSlow()).done, poll).toBeGreaterThan(0);
                // Observe beyond both the quiet timer (100 ms) and its maximum wait (500 ms).
                await slow.page.waitForTimeout(650);
                const progress = await readSlow();
                return {progress, offers: [...slow.offers], observedAtMs: Date.now()};
            })()
        ]);
        expect(slowAtSmallCompletion.complete).toBe(false);
        expect(sample.progress).toMatchObject({total: 238, errors: []});
        expect(sample.progress.done).toBeGreaterThan(0);
        expect(sample.progress.done).toBeLessThan(16);
        expect(sample.offers).toHaveLength(1);
        await expect.poll(() => large.offers.at(-1)?.entries, poll).toBe(0);
        for (const viewer of [large, small, slow]) {
            expect(viewer.offers.every(offer => offer.entries <= 128 && !offer.indexed)).toBe(true);
        }

        const beforeClose = await accounting(request);
        expect(beforeClose.credits).toBeGreaterThan(0);
        await slowContext.close();
        await expect.poll(() => accounting(request), poll).toEqual(idlePair);
        await testInfo.attach('three-viewer-replacements', {contentType: 'application/json', body: JSON.stringify({
            slowAtSmallCompletion, sample, laterSlowOffers: slow.offers.slice(sample.offers.length),
            large: large.offers, small: small.offers,
            beforeClose, afterClose: await accounting(request)
        }, null, 2)});
    } finally {
        await Promise.all([slowContext, ...healthyContexts].map(context => context.close()));
    }
});

test('panning a slow viewer replaces obsolete demand before a stationary refill qualifies', async ({
    browser, baseURL
}, testInfo) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({viewport});
    try {
        const view = await openViewer(context, baseURL!);
        await view.slow();
        const read = await start(view.page, 'true', true);
        await expect.poll(read, poll).toMatchObject({total: 238, complete: false});
        await expect.poll(async () => (await read()).done, poll).toBeGreaterThan(0);
        expect((await read()).done).toBeLessThan(16);
        expect(view.offers).toHaveLength(1);

        const startMs = Date.now();
        await view.page.evaluate(() => {
            const camera = JSON.parse(window.ebDebug!.getCamera(0)!);
            camera.position[0] += 0.043 * Math.PI / 180;
            window.ebDebug!.setCamera(0, JSON.stringify(camera));
        });
        await expect.poll(() => view.offers[1]?.newOutputs, poll).toBeGreaterThan(0);
        const replacement = view.offers[1];
        expect(replacement.retained).toBeGreaterThan(0);
        expect(replacement.retained).toBeLessThan(128);
        await testInfo.attach('pan-replacement', {contentType: 'application/json',
            body: JSON.stringify({cameraToWireMs: replacement.timeMs - startMs, offers: view.offers}, null, 2)});
    } finally {
        await context.close();
    }
});
