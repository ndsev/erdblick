import {drawingLabelCount,startDrawing} from '../utils/drawing-helpers';
import {expect, test} from '../fixtures/test';
import {navigateToStateSnapshotRoot} from '../utils/ui-helpers';
import {writeFile} from 'node:fs/promises';

test.use({stateSnapshot: 'location_navigation', stateSnapshotOnce: true});

for (const space of ['2D', '3D']) {
    test(`keeps ${space} cursor sampling off the UI heap and bounds pending preview work`, async ({page}, testInfo) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await navigateToStateSnapshotRoot(page);
        if (space === '3D') await page.getByRole('button', {name: '3D', exact: true}).click();
        await startDrawing(page,true);
        const toolbar = page.getByTestId('drawing-toolbar');
        await expect(toolbar).toBeVisible();

        // Observe the actual transport and UI WASM boundary without replacing their work.
        await page.evaluate(() => {
            const probe = (window as any).drawingPerformance = {
                evaluations: 0, imports: 0, pending: 0, maxPending: 0, filters: 0, catalogs: 0,
                replies: [] as any[], frames: [] as number[], running: true
            };
            const core = window.ebDebug!.coreLib();
            const evaluate = core.drawingEvaluate, replace = core.DrawingSource.prototype.replace;
            core.drawingEvaluate = (...args: any[]) => { ++probe.evaluations; return evaluate(...args); };
            core.DrawingSource.prototype.replace = function(...args: any[]) {
                ++probe.imports; return replace.apply(this, args);
            };
            const post = Worker.prototype.postMessage;
            Worker.prototype.postMessage = function(message: any, ...rest: any[]) {
                if (message?.operation?.type === 'filter') ++probe.filters;
                if (message?.type === 'TileSubsetLayerRenderCatalogInstall') ++probe.catalogs;
                if (message?.operation?.type === 'preview') {
                    const sent = performance.now(), worker = this;
                    probe.maxPending = Math.max(probe.maxPending, ++probe.pending);
                    const listener = (event: MessageEvent) => {
                        if (event.data?.id !== message.id) return;
                        worker.removeEventListener('message', listener, true);
                        --probe.pending;
                        const result = event.data.result;
                        const {dictionary, filters, ...metadata} = result ?? {};
                        probe.replies.push({elapsed: performance.now() - sent,
                            bytes: new TextEncoder().encode(JSON.stringify(metadata)).length + (dictionary?.byteLength ?? 0) +
                                (filters ?? []).reduce((sum: number, filter: any) => sum + (filter.bytes?.byteLength ?? 0), 0),
                            subsets: filters?.length ?? 0,
                            stats: result?.stats, rows: result?.summary?.rowCount,
                            hasSource: !!result?.text, error: event.data.error});
                    };
                    // Count receipt before the client's onmessage resolves its promise;
                    // promise continuations may enqueue the next request between listeners.
                    worker.addEventListener('message', listener, true);
                }
                return (post as any).call(this, message, ...rest);
            };
            let previous = performance.now();
            const frame = (now: number) => {
                probe.frames.push(now - previous); previous = now;
                if (probe.running) requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
        });
        const bounds = (await page.locator('canvas').first().boundingBox())!;
        const y = bounds.y + bounds.height * .42;
        await page.mouse.click(bounds.x + bounds.width * .15, y);
        await page.mouse.click(bounds.x + bounds.width * .25, y);
        await expect(toolbar.getByTestId('measurement-points')).toHaveText('2 positions');
        await expect.poll(() => page.evaluate(() => (window as any).drawingPerformance.pending)).toBe(0);
        // Establish visible cursor demand and warm the two source catalogs before measuring reuse.
        await page.mouse.move(bounds.x + bounds.width * .3, y);
        await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().labels)).toBeGreaterThan(2);
        await expect.poll(() => page.evaluate(() => (window as any).drawingPerformance.pending)).toBe(0);
        await page.evaluate(() => {
            const probe = (window as any).drawingPerformance;
            probe.evaluations = probe.imports = probe.maxPending = probe.filters = probe.catalogs = 0;
            probe.replies = []; probe.frames = [];
        });
        const initialUploads = await page.evaluate(() => window.ebDebug!.subsetRenderPresentation().uploadCount);
        let middleUploads = initialUploads;
        for (let i = 0; i < 40; ++i) {
            await page.mouse.move(bounds.x + bounds.width * (.3 + i / 160), y + Math.sin(i / 6) * 30);
            await page.waitForTimeout(20);
            if (i === 19) middleUploads = await page.evaluate(() => window.ebDebug!.subsetRenderPresentation().uploadCount);
        }
        await expect.poll(()=>drawingLabelCount(page)).toBeGreaterThan(0);
        await expect.poll(() => page.evaluate(() => (window as any).drawingPerformance.replies.length)).toBeGreaterThan(1);
        await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().labels)).toBeGreaterThan(2);
        const probe = await page.evaluate(() => {
            const result = (window as any).drawingPerformance; result.running = false; return result;
        });
        const quantiles=(values:number[])=>{const sorted=[...values].sort((a,b)=>a-b);return {
            count:sorted.length,p50:sorted[Math.floor((sorted.length-1)*.5)],p95:sorted[Math.floor((sorted.length-1)*.95)]};};
        const timing={previewRoundTripMs:quantiles(probe.replies.map((reply:any)=>reply.elapsed)),frameIntervalMs:quantiles(probe.frames)};
        const artifact=testInfo.outputPath(`drawing-${space}-performance.json`);
        await writeFile(artifact,JSON.stringify({timing,...probe},null,2));
        await testInfo.attach(`drawing-${space}-performance.json`, {path:artifact, contentType: 'application/json'});
        expect(probe.evaluations).toBe(0);
        expect(probe.imports).toBe(0);
        expect(probe.maxPending).toBe(1);
        expect(probe.filters).toBe(0);
        expect(probe.catalogs).toBe(0);
        expect(probe.replies.some((reply: any) => reply.subsets > 0)).toBe(true);
        expect(middleUploads).toBeGreaterThan(initialUploads);
        await expect.poll(() => page.evaluate(() => window.ebDebug!.subsetRenderPresentation().uploadCount)).toBeGreaterThan(middleUploads);
        expect(probe.replies.every((reply: any) => !reply.error && !reply.hasSource && reply.bytes < 16384)).toBe(true);
        expect(probe.replies.some((reply: any) => reply.rows === 1 && reply.stats?.reusedSegments >= 1)).toBe(true);

        // Another placed segment must reuse the committed datasource's installed schema too.
        await page.mouse.click(bounds.x + bounds.width * .55, y);
        await expect(toolbar.getByTestId('measurement-points')).toHaveText('3 positions');
        await expect.poll(() => page.evaluate(() => {
            const scene = window.ebDebug!.subsetRenderPresentation();
            return {labels:scene.labels, contributions:scene.activeContributions};
        })).toEqual({labels:3, contributions:1}); // Two committed segment labels and their total; no tail.
        expect(await page.evaluate(() => (window as any).drawingPerformance.catalogs)).toBe(0);

        // Escape may race a queued worker response. It must retain only committed positions.
        await page.mouse.move(bounds.x + bounds.width * .6, y);
        await page.keyboard.press('Escape');
        await expect(toolbar.getByTestId('measurement-points')).toHaveText('3 positions');
        await expect.poll(() => page.evaluate(() => (window as any).drawingPerformance.pending)).toBe(0);
        expect(errors).toEqual([]);
    });
}
