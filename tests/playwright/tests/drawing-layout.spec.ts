import {drawingAction, resizeDrawingTray, revealDrawingTools, setMapScalePreference, startDrawing} from '../utils/drawing-helpers';
import {expect,test} from '../fixtures/test';
import {addComparisonView,closeLayerDialog,navigateToStateSnapshotRoot,openMainMenu,openOmnibar,openPreferencesDialog,waitForAppReady} from '../utils/ui-helpers';

for(const darkMode of ['off','on'] as const){
    test.describe(`drawing keyboard and layout with dark mode ${darkMode}`,()=>{
        // An 800x450 CSS viewport at DPR 2 exercises the effective layout of a 1600x900 display at 200%.
        test.use({actionTimeout:15000,darkMode,stateSnapshot:'location_navigation',stateSnapshotOnce:true,viewport:{width:800,height:450},deviceScaleFactor:2});
        test('creates and reopens a named drawing from an empty omnibar', async ({page}, testInfo) => {
            await navigateToStateSnapshotRoot(page);
            const actions = page.getByTestId('omnibar-action');
            const tray = page.getByTestId('drawing-objects-tray');
            await openOmnibar(page, '');
            const create = actions.and(page.locator('[data-action-id="drawing:new"]'));
            await expect(create).toHaveAccessibleName(/^New Drawing\b/);
            await expect(create.locator('.action-icon .material-symbols-outlined')).toHaveCSS('color', 'rgb(255, 255, 255)');
            await expect(create.locator('.action-icon')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
            await create.click();
            await expect(tray).toBeVisible();

            const {activeTarget} = await drawingAction(page, 'list');
            const name = 'Survey <West> & East';
            const saved = await drawingAction(page, 'workspace', {action: 'save', name, target: activeTarget});
            await drawingAction(page, 'workspace', {action: 'close', target: saved.activeTarget});
            await expect(tray).toBeHidden();

            await openOmnibar(page, '');
            const open = actions.and(page.locator('[data-action-id="drawing:open:' + activeTarget.mapId + '"]'));
            await expect(open).toHaveAccessibleName('Open Drawing ' + name);
            await expect(open.getByTestId('omnibar-bubble')).toHaveText(name);
            await open.scrollIntoViewIfNeeded();
            await page.getByTestId('omnibar-menu-panel').screenshot({path: testInfo.outputPath('drawing-actions.png')});
            await open.press('Enter');
            await expect(tray).toBeVisible();
            expect((await drawingAction(page, 'list')).activeId).toBe(activeTarget.mapId);
        });

        test('keeps one toolbar tab stop, fits options, and stays at the rightmost map edge across split views',async({page},testInfo)=>{
            await page.route(/\/sources(?:\?.*)?$/,async route=>route.fulfill({response:await route.fetch(),json:[]}));
            await navigateToStateSnapshotRoot(page);
            await startDrawing(page);
            const launcher = page.getByTestId('drawing-launcher');
            await expect(launcher).toHaveAttribute('aria-expanded', 'false');
            const toolbar = await revealDrawingTools(page);
            await expect(toolbar.getByRole('toolbar')).toHaveAttribute('aria-orientation', 'vertical');
            const select=toolbar.getByRole('button',{name:'Select / inspect',exact:true});
            await expect(select).toBeEnabled();
            const toolStatus=await toolbar.getByRole('toolbar').getAttribute('aria-description');
            await select.focus();await select.press('ArrowDown');
            await expect(toolbar.getByRole('button',{name:'Polyline',exact:true})).toBeFocused();
            expect(await toolbar.locator('.tool-strip button,.tool-strip input').evaluateAll(elements=>elements.filter(element=>(element as HTMLElement).tabIndex===0).length)).toBe(1);
            await page.keyboard.press('End');
            await expect(toolbar.getByRole('button',{name:'Undock drawing toolbar'})).toBeFocused();
            for (const name of ['Finish drawing', 'Drawing options']) {
                await page.keyboard.press('ArrowUp');
                await expect(toolbar.getByRole('button', {name, exact:true})).toBeFocused();
            }
            await page.keyboard.press('Enter');
            const options=page.getByTestId('drawing-options');await expect(options).toBeInViewport({ratio:1});
            await expect(options.getByRole('menuitem')).toHaveCount(4);
            await expect(options.getByRole('menuitem',{name:'Export GeoJSON'})).toBeInViewport();
            await expect(options.getByRole('menu')).toBeFocused();
            await expect(options.getByRole('menuitem',{name:/snapp/i})).toHaveCount(0);
            await page.keyboard.press('Escape');await expect(options).toBeHidden();
            await expect(toolbar.getByRole('button',{name:'Drawing options'})).toBeFocused();
            const snap=toolbar.getByRole('button',{name:'Snap to geometry',exact:true});
            await snap.focus();await expect(snap).toHaveAttribute('aria-pressed','true');
            await snap.press('Space');await expect(snap).toHaveAttribute('aria-pressed','false');
            await snap.press('Space');await expect(snap).toHaveAttribute('aria-pressed','true');
            await expect(toolbar.getByRole('toolbar')).toHaveAccessibleDescription(toolStatus!);
            await page.keyboard.press('Escape');
            await expect(launcher).toBeFocused();
            await expect(toolbar).toBeHidden();
            expect((await drawingAction(page,'state')).active).toBe(true);
            await addComparisonView(page);await closeLayerDialog(page);
            const sync = page.getByTestId('viewsync-select');
            await expect(sync).toHaveCount(1);
            const tray = page.getByTestId('drawing-objects-tray');
            const expectDocked = () => expect.poll(async () => {
                const button = (await launcher.boundingBox())!, menu = (await page.locator('.main-bar').boundingBox())!;
                const panel = (await tray.boundingBox())!, group = (await sync.boundingBox())!;
                return Math.abs(panel.x + panel.width - button.x - button.width) <= 1 &&
                    Math.abs(panel.y - menu.y - menu.height - 8) <= 1 &&
                    group.x > panel.x + panel.width && group.y >= menu.y + menu.height && group.height > group.width * 3;
            }).toBe(true);
            await expectDocked();
            const position = sync.getByRole('button', {name:'Sync Position'});
            const movement = sync.getByRole('button', {name:'Sync Movement'});
            if (await position.getAttribute('aria-pressed') !== 'true') await position.click();
            await expect(position).toHaveAttribute('aria-pressed','true');
            await movement.click();
            await expect(movement).toHaveAttribute('aria-pressed','true');
            await expect(position).toHaveAttribute('aria-pressed','false');
            for (const corner of ['sw','se'] as const) {
                await resizeDrawingTray(page, corner, -40, corner === 'sw' ? 80 : -80);
                await expectDocked();
            }

            await expect(tray.getByRole('button',{name:'Save document',exact:true})).toBeInViewport({ratio:1});
            await expect(tray.getByRole('button',{name:'Resize Objects tray',exact:true})).toBeInViewport({ratio:1});
            const ownerUi=page.locator('map-view').first();
            await setMapScalePreference(page,0,true);
            const scale=ownerUi.getByTestId('map-scale');
            const navigation=ownerUi.getByTestId('scene-mode-toggle');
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

test.describe('persistent drawing toolbar', () => {
    test.use({stateSnapshot:'location_navigation', stateSnapshotOnce:true, actionTimeout:15000});

    test('fits the visible drawing actions without reserving empty slots', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const bar = page.getByTestId('drawing-toolbar');
        const launcher = page.getByTestId('drawing-launcher');
        const slot = page.locator('drawing-toolbar');
        await expect(bar).toBeVisible();
        const color = (await bar.locator('.color-control').boundingBox())!;
        const menu = (await bar.getByTestId('drawing-options-toggle').boundingBox())!;
        expect(menu.x - color.x - color.width).toBeLessThanOrEqual(3);

        const row = (await bar.boundingBox())!;
        const viewport = page.viewportSize()!;
        const fit = Math.ceil(viewport.width - (await slot.boundingBox())!.width + row.width);
        await page.setViewportSize({...viewport, width: fit - 1});
        await expect(launcher).toBeVisible({timeout: 6000});
        await page.setViewportSize({...viewport, width: fit});
        await expect(bar).toBeVisible({timeout: 6000});
        await bar.getByTestId('drawing-tool-polyline').click();
        await page.mouse.click(180, 400);
        // Discard adds one action. Removing the point must recheck fit with the flyout closed.
        await expect(launcher).toBeVisible({timeout: 6000});
        await page.keyboard.press('Backspace');
        await expect(bar).toBeVisible({timeout: 6000});
        await expect(launcher).toHaveCount(0);
    });

    test('remembers the compact drawing preference only for the docked toolbar', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const bar = page.getByTestId('drawing-toolbar');
        const launcher = page.getByTestId('drawing-launcher');
        const setCompact = async (enabled: boolean) => {
            const preferences = await openPreferencesDialog(page);
            await preferences.getByRole('tab', {name:'General', exact:true}).click();
            const toggle = preferences.getByLabel('Always show compact tray for drawing tools');
            await expect(toggle).toBeChecked({checked: !enabled});
            await toggle.setChecked(enabled);
            await preferences.getByRole('button', {name:/Close$/}).last().click();
        };
        await expect(bar).toBeVisible();
        await setCompact(true);
        await expect(launcher).toBeVisible();
        await page.reload();
        await waitForAppReady(page);
        await expect(launcher).toHaveAttribute('aria-expanded', 'false');
        await launcher.click();
        await expect(bar.getByRole('toolbar')).toHaveAttribute('aria-orientation', 'vertical');
        await bar.getByRole('button', {name:'Undock drawing toolbar'}).click();
        await expect(bar.getByTestId('drawing-toolbar-grip')).toBeVisible();
        await expect(launcher).toHaveCount(0);
        await bar.getByRole('button', {name:'Dock drawing toolbar', exact:true}).click();
        await expect(launcher).toBeVisible();
        await setCompact(false);
        await expect(bar).toBeVisible();
        await page.setViewportSize({width:800, height:600});
        await expect(launcher).toBeVisible();
        expect((await drawingAction(page, 'list')).total).toBe(0);
    });

    test('keeps saved data idle and starts one independent document from the strip', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const bar = await revealDrawingTools(page);
        const exit = page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit');
        await expect(exit).toHaveCount(0);
        await expect(bar.locator('[data-testid^="drawing-tool-"][aria-pressed=true]')).toHaveCount(0);
        await bar.getByTestId('drawing-tool-select').click();
        await expect(exit).toBeEnabled();
        const tray = page.getByTestId('drawing-objects-tray');
        await expect(bar.getByRole('button',{name:/^(Hide|Show) Objects tray$/})).toHaveCount(0);
        await tray.getByRole('button',{name:'Toggle Objects tray'}).click();
        await expect(tray).toHaveClass(/collapsed/);
        await expect(exit).toBeVisible();
        await tray.getByRole('button',{name:'Toggle Objects tray'}).click();
        expect((await drawingAction(page, 'list')).total).toBe(0);
        await exit.click();
        await expect(page.getByTestId('drawing-objects-tray')).toHaveCount(0);
        const point = bar.getByTestId('drawing-tool-point');
        await point.click();
        await expect(point).toHaveAttribute('aria-pressed', 'true');
        await page.mouse.click(180, 400);
        const list = () => drawingAction(page, 'list');
        await expect(page.locator('.tray-row')).toHaveCount(1);
        await drawingAction(page, 'workspace', {action:'save', name:'Original', target:(await list()).activeTarget});
        await page.reload();
        await waitForAppReady(page);
        await expect.poll(async () => (await list()).total).toBe(1);
        const original = (await list()).documents[0];
        const read = () => drawingAction(page, 'objects', {mapId:original.mapId});
        const before = await read();
        expect((await list()).activeTarget).toBeNull();
        await expect(exit).toHaveCount(0);
        await point.click();
        await expect(point).toHaveAttribute('aria-pressed', 'true');
        await page.mouse.click(300, 460);
        await expect(page.locator('.tray-row')).toHaveCount(1);
        expect((await list()).activeId).not.toBe(original.mapId);
        expect((await list()).total).toBe(2);
        expect(await read()).toEqual(before);
    });

    test('prompts before replacing a recovered partial shape and releases an unsent label on exit', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const bar = await revealDrawingTools(page);
        await bar.getByTestId('drawing-tool-polyline').click();
        await page.mouse.click(180, 400);
        const state = () => drawingAction(page,'state');
        await expect.poll(async () => (await state()).pendingObject).toBe(true);
        await page.reload();
        await waitForAppReady(page);
        await expect.poll(async () => (await state()).pendingObject).toBe(true);
        const polygon = bar.getByTestId('drawing-tool-polygon');
        await polygon.click();
        const dialog = page.getByRole('dialog',{name:'Unfinished drawing'});
        await expect(dialog).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        expect(await state()).toMatchObject({pendingObject:true,active:false});
        await polygon.click();
        await dialog.getByRole('button',{name:'Resume Polyline'}).click();
        await expect.poll(async () => (await state()).pointCount).toBe(1);
        await polygon.click();
        await dialog.getByRole('button',{name:'Discard unfinished object and use Polygon'}).click();
        await expect(polygon).toHaveAttribute('aria-pressed','true');
        await page.mouse.click(220,450);
        await expect.poll(state).toMatchObject({pointCount:1,mode:'polygon'});
        await page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit').click();
        await expect(page.getByTestId('drawing-objects-tray')).toHaveCount(0);
        await bar.getByTestId('drawing-tool-annotation').click();
        await page.mouse.click(220,450);
        await page.getByRole('textbox',{name:'Annotation text'}).fill('Never added');
        await page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit').click();
        await expect(page.getByTestId('drawing-annotation-popover')).toHaveCount(0);
        await page.keyboard.press('Escape');
        expect(await state()).toMatchObject({annotationPrompt:false,visible:false,activeTarget:null});
        expect((await drawingAction(page,'list')).total).toBe(0);
    });

    test('keeps an unfinished label with accepted work until the user discards it', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const bar = await revealDrawingTools(page);
        await bar.getByTestId('drawing-tool-point').click();
        await page.mouse.click(180, 400);
        await expect(page.locator('.tray-row')).toHaveCount(1);
        await bar.getByTestId('drawing-tool-annotation').click();
        await page.mouse.click(280, 450);
        const text = page.getByRole('textbox',{name:'Annotation text'});
        await text.fill('Unsubmitted');
        const exit = page.getByTestId('drawing-objects-tray').getByTestId('drawing-exit');
        await exit.click();
        const prompt = page.getByRole('dialog',{name:'Unsaved drawing'});
        await expect(prompt.getByRole('button',{name:'Save',exact:true})).toBeDisabled();
        await prompt.getByRole('button',{name:'Keep drawing'}).click();
        await expect(text).toHaveValue('Unsubmitted');
        await exit.click();
        await prompt.getByRole('button',{name:'Discard',exact:true}).click();
        await expect.poll(() => drawingAction(page,'state')).toMatchObject({
            visible:false, activeTarget:null, annotationPrompt:false, trayVisible:false
        });
        await expect(text).toHaveCount(0);
        await expect(bar).toBeVisible();
    });

    test('keeps drawing shortcuts with the map while nonmodal Keyboard Controls is open', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        await startDrawing(page);
        await page.mouse.click(165, 380);
        const menu = await openMainMenu(page,'Help');
        await menu.getByRole('menuitem',{name:/Controls$/}).click();
        const dialog = page.getByRole('dialog',{name:'Keyboard Controls'});
        await expect(dialog.getByRole('tab',{name:'General'})).toHaveAttribute('aria-selected','true');
        await expect(dialog.getByRole('listitem')).toHaveCount(14);
        const tab = dialog.getByRole('tab',{name:'Drawing'});
        await tab.click();
        await expect(dialog.getByText('Backspace', {exact:true})).toBeVisible();
        await page.mouse.click(260, 440);
        const count = async () => (await drawingAction(page,'state')).pointCount;
        await expect.poll(count).toBe(2);
        await page.keyboard.press('Backspace');
        await expect.poll(count).toBe(1);
        await tab.press('Backspace');
        expect(await count()).toBe(1);
        await page.locator('canvas').first().press('Escape');
        await expect.poll(async () => (await drawingAction(page,'state')).active).toBe(false);
        await expect(dialog).toBeVisible();
        await tab.press('Escape');
        await expect(dialog).toBeHidden();
    });

    test('shares one vertical sync group across three views until only one view remains', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const sync = page.getByTestId('viewsync-select');
        await expect(sync).toHaveCount(0);
        const manage = (operation: 'create'|'remove', viewId: string) =>
            page.evaluate(args => window.ebDebug!.executeAction('viewer_manage_view', args), {operation,viewId});
        const ids = () => page.evaluate(() => window.ebDebug!.viewSettings.viewIds);
        const [first] = await ids();
        await manage('create', first);
        await manage('create', first);
        await expect(page.locator('map-view')).toHaveCount(3);
        await expect(sync).toHaveCount(1);
        await expect(sync.getByRole('button')).toHaveCount(4);
        const [,second,third] = await ids();
        await manage('remove',second);
        await expect(sync).toHaveCount(1);
        await manage('remove',third);
        await expect(sync).toHaveCount(0);
    });

    test('docks by dragging, respects nested overlays and preserves preferred width at 320px', async ({page}) => {
        await navigateToStateSnapshotRoot(page);
        const bar = await revealDrawingTools(page);
        await bar.getByRole('button',{name:'Undock drawing toolbar'}).click();
        const grip = bar.getByTestId('drawing-toolbar-grip');
        await expect(grip).toBeVisible();
        await grip.press('Alt+ArrowLeft');
        const rect = (await grip.boundingBox())!;
        await page.mouse.move(rect.x+10, rect.y+12);
        await page.mouse.down();
        await page.mouse.move(800, 18, {steps:5});
        await expect(page.locator('.main-bar')).toHaveClass(/drawing-drop-target/);
        await page.mouse.up();
        await expect(grip).toHaveCount(0);
        expect((await drawingAction(page,'list')).total).toBe(0);
        await startDrawing(page);
        const tray = page.getByTestId('drawing-objects-tray');
        const handle = tray.getByRole('button',{name:'Resize Objects tray'});
        await handle.press('ArrowRight');
        await expect.poll(async () => (await tray.boundingBox())!.width).toBeGreaterThan((await bar.boundingBox())!.width);
        const preferred = (await tray.boundingBox())!;
        await page.setViewportSize({width:320,height:650});
        await expect(page.getByTestId('drawing-launcher')).toBeVisible();
        await expect.poll(async () => (await tray.boundingBox())!.width).toBeLessThan(280);
        await handle.press('ArrowDown');
        await revealDrawingTools(page);
        await bar.getByTestId('drawing-measurements-settings').click();
        const settings = page.getByTestId('drawing-measurements-panel');
        await settings.getByRole('combobox',{name:'Drawing measurement units'}).click();
        await expect(page.getByRole('option',{name:'Miles',exact:true})).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('option',{name:'Miles',exact:true})).toBeHidden();
        await expect(settings).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(settings).toBeHidden();
        await expect(bar).toBeVisible();
        await bar.getByTestId('drawing-tool-polyline').click();
        await page.mouse.click(60, 470);
        await expect(bar).toBeHidden();
        await expect.poll(async () => (await drawingAction(page,'state')).pointCount).toBe(1);
        await page.setViewportSize({width:1600,height:900});
        await expect(bar).toBeVisible();
        // The extra Discard action temporarily raises the minimum above the saved size.
        const expandedWidth = (await bar.boundingBox())!.width;
        expect(expandedWidth).toBeGreaterThan(preferred.width);
        await expect.poll(async () => (await tray.boundingBox())!.width).toBe(expandedWidth);
        await page.keyboard.press('Backspace');
        await expect.poll(async () => (await tray.boundingBox())!.width).toBe(preferred.width);
        expect((await tray.boundingBox())!.height).toBe(preferred.height+20);
    });
});
