import {setMapScalePreference,startDrawing} from '../utils/drawing-helpers';
import {expect,test} from '../fixtures/test';
import {addComparisonView,closeLayerDialog,navigateToStateSnapshotRoot} from '../utils/ui-helpers';

for(const darkMode of ['off','on'] as const){
    test.describe(`drawing keyboard and layout with dark mode ${darkMode}`,()=>{
        // An 800x450 CSS viewport at DPR 2 exercises the effective layout of a 1600x900 display at 200%.
        test.use({actionTimeout:15000,darkMode,stateSnapshot:'location_navigation',stateSnapshotOnce:true,viewport:{width:800,height:450},deviceScaleFactor:2});
        test('keeps one toolbar tab stop, fits options, and stays at the rightmost map edge across split views',async({page},testInfo)=>{
            await page.route(/\/sources(?:\?.*)?$/,async route=>route.fulfill({response:await route.fetch(),json:[]}));
            await navigateToStateSnapshotRoot(page);
            await startDrawing(page);
            const toolbar=page.getByTestId('drawing-toolbar');
            const select=toolbar.getByRole('button',{name:'Select / inspect',exact:true});
            await expect(select).toBeEnabled();
            const toolStatus=await toolbar.getByRole('toolbar').getAttribute('aria-description');
            await select.focus();await select.press('ArrowRight');
            await expect(toolbar.getByRole('button',{name:'Polyline',exact:true})).toBeFocused();
            expect(await toolbar.locator('.tool-strip button,.tool-strip input').evaluateAll(elements=>elements.filter(element=>(element as HTMLElement).tabIndex===0).length)).toBe(1);
            await page.keyboard.press('End');await expect(toolbar.getByRole('button',{name:'Close drawing toolbar'})).toBeFocused();
            await page.keyboard.press('ArrowLeft');
            await expect(toolbar.getByRole('button',{name:'Finish drawing'})).toBeFocused();
            await page.keyboard.press('ArrowLeft');
            await expect(toolbar.getByRole('button',{name:'Drawing options'})).toBeFocused();
            await page.keyboard.press('Enter');
            const options=page.getByTestId('drawing-options');await expect(options).toBeInViewport({ratio:1});
            await expect(options.getByRole('menuitem')).toHaveCount(5);
            await expect(options.getByRole('menu')).toBeFocused();
            await expect(options.getByRole('menuitem',{name:/snapp/i})).toHaveCount(0);
            await page.keyboard.press('Escape');await expect(options).toBeHidden();
            await expect(toolbar.getByRole('button',{name:'Drawing options'})).toBeFocused();
            const snap=toolbar.getByRole('button',{name:'Snap to geometry',exact:true});
            await snap.focus();await snap.press('Space');await expect(snap).toHaveAttribute('aria-pressed','true');
            await snap.press('Space');await expect(snap).toHaveAttribute('aria-pressed','false');
            await expect(toolbar.getByRole('toolbar')).toHaveAccessibleDescription(toolStatus!);
            await addComparisonView(page);await closeLayerDialog(page);
            await toolbar.getByRole('button',{name:'Drawing options'}).click();await page.getByRole('menuitem',{name:'Dock at top-right',exact:true}).click();
            const owner = page.locator('.viewer-layout');
            const tray = page.getByTestId('drawing-objects-tray');
            const expectDocked = () => expect.poll(async () => {
                const view = (await owner.boundingBox())!, bar = (await toolbar.boundingBox())!;
                const panel = (await tray.boundingBox())!;
                const em = await toolbar.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
                const right = view.x + view.width - 1.5 * em;
                return Math.abs(bar.x + bar.width - right) <= 1 && Math.abs(panel.x + panel.width - right) <= 1 &&
                    bar.x >= view.x && bar.y >= view.y && bar.y + bar.height <= view.y + view.height &&
                    panel.width >= bar.width - 1;
            }).toBe(true);
            await expectDocked();
            for(const corner of ['sw','se']){
                const handle=tray.locator(`[data-resize-corner="${corner}"]`),bounds=(await handle.boundingBox())!;
                await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);await page.mouse.down();
                await page.mouse.move(bounds.x+(corner==='sw'?80:-80),bounds.y-40,{steps:4});await page.mouse.up();
                await expectDocked();
            }

            await expect(tray.getByRole('button',{name:'Save document',exact:true})).toBeInViewport({ratio:1});
            await expect(tray.getByRole('button',{name:'Resize Objects tray',exact:true})).toBeInViewport({ratio:1});
            const first=(await toolbar.getByRole('button',{name:'Select / inspect',exact:true}).boundingBox())!,last=(await toolbar.getByRole('button',{name:'Close drawing toolbar',exact:true}).boundingBox())!;
            expect(Math.abs(first.y-last.y)).toBeLessThan(1);
            const ownerUi=page.locator('map-view').first();
            await setMapScalePreference(page,0,true);
            const scale=ownerUi.getByTestId('map-scale');
            const navigation=ownerUi.getByTestId('view-ui-container-0');
            for(const control of [scale,navigation]){
                const panel=(await tray.boundingBox())!,bounds=(await control.boundingBox())!;
                expect(panel.x+panel.width<=bounds.x||bounds.x+bounds.width<=panel.x||panel.y+panel.height<=bounds.y||bounds.y+bounds.height<=panel.y).toBe(true);
            }
            const scaleBounds=(await scale.boundingBox())!,navigationBounds=(await navigation.boundingBox())!;
            expect(scaleBounds.x>=navigationBounds.x+navigationBounds.width).toBe(true);
            await expect(scale).toBeVisible();
            await page.mouse.move(0,0);await page.screenshot({path:testInfo.outputPath(`drawing-layout-${darkMode}.png`),fullPage:true,animations:'disabled'});
        });
    });
}
