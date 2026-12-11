import {basename} from 'node:path';
import {expect,test} from '../fixtures/test';
import {requireMapSource} from '../utils/backend-helpers';
import {navigateToStateSnapshotRoot} from '../utils/ui-helpers';

test.use({stateSnapshot:'location_navigation',actionTimeout:15000});
test.skip(basename(process.env['EB_MAPGET_CONFIG']??'')!=='mapget-native-grid.yaml',
    'Requires native roads from mapget-native-grid.yaml.');

test('compact docked and floating headers keep feature actions and follow-on dropdowns clickable',async({page,request})=>{
    await requireMapSource(request,'TestMap','WayLayer');
    await navigateToStateSnapshotRoot(page);
    await page.evaluate(async()=>{
        const debug=window.ebDebug!,tileId=debug.coreLib().getTileIdFromPosition(11,48,13);
        for(const id of [1000,1001])await debug.executeAction('viewer_inspect',{
            features:[{mapTileKey:debug.mapTileKey('TestMap','WayLayer',tileId),featureId:`DevSrc-Road.${tileId}.${id}`}],newPanel:true
        });
    });
    await expect(page.getByTestId('inspection-panel')).toHaveCount(2);
    await page.setViewportSize({width:540,height:900});
    const panel=page.getByTestId('inspection-panel').first();
    for(const floating of [false,true]){
        if(floating)await panel.locator('app-surface-header p-button').filter({hasText:'eject'}).click();
        const surface=floating?page.locator('inspection-panel-dialog').first():panel;
        const more=surface.locator('.app-surface-header-actions-menu button');
        await more.click();
        const download=page.waitForEvent('download');
        await page.getByRole('menuitem',{name:'Download GeoJSON',exact:true}).click();
        expect((await download).suggestedFilename()).toMatch(/\.geojson$/i);
        await more.click();
        if(floating){
            await page.getByRole('menu').last().focus();
            await page.keyboard.press('End');await page.keyboard.press('Enter');
        }else await page.getByRole('menuitem',{name:'Compare',exact:true}).click();
        const comparison=page.locator('.comparison-popover:visible');
        await expect(comparison).toBeVisible();
        await comparison.locator('p-multiselect').click();
        const option=page.getByRole('option').first();await expect(option).toBeVisible();
        await option.click();await expect(option).toHaveAttribute('aria-selected','true');
        await page.keyboard.press('Escape');await page.keyboard.press('Escape');
        await expect(comparison).toBeHidden();
    }
});
