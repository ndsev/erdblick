import {expect,type Page} from '@playwright/test';
import {openLocationPreferences,openMainMenu} from './ui-helpers';

/** Create an independent document through File, then optionally enable its measurement defaults. */
export async function startDrawing(page:Page,measurements=false):Promise<void>{
    const previous=(await drawingAction(page,'list')).activeId;
    const menu=await openMainMenu(page,'File');
    await menu.getByRole('menuitem',{name:/New drawing \/ measurement$/}).click();
    await expect.poll(async()=>(await drawingAction(page,'list')).activeId).not.toBe(previous);
    const toolbar=page.getByTestId('drawing-toolbar');
    await expect(toolbar.getByRole('button',{name:'Finish drawing',exact:true})).toBeVisible();
    if(measurements){
        const toggle=toolbar.getByTestId('drawing-measurements-toggle');
        if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
    }
}

/** Use the native owner; retry only revision races on unversioned reads. */
export async function drawingAction(page:Page,name:string,input:Record<string,unknown>={}):Promise<any>{
    let result:any;
    for(let attempt=0;attempt<20;++attempt){
        result=await page.evaluate(async({name,input})=>{
            try{return {value:await window.ebDebug!.executeAction('viewer_drawing_'+name,input)};}
            catch(error){return {error:String(error)};}
        },{name,input});
        if(!['objects','read'].includes(name)||input.revision!==undefined||!result.error?.includes('Document changed during read'))break;
        await page.waitForTimeout(25);
    }
    if(result.error)throw new Error(result.error);return result.value;
}

/** Retry the complete bounded read if an accepted edit changes its revision. */
export async function readDrawingFeature(page:Page,mapId:string,objectId:string):Promise<any>{
    let value:any;
    await expect(async()=>{
        let part=await drawingAction(page,'read',{mapId,objectId}),text=part.text;const revision=part.revision;
        while(part.nextOffset!==null){part=await drawingAction(page,'read',{mapId,objectId,revision,offset:part.nextOffset});text+=part.text;}
        value=JSON.parse(text).feature;
    }).toPass({timeout:10000});
    return value;
}

/** Measurement presentation stays in Deck, without duplicate HTML readouts. */
export function drawingLabelCount(page:Page):Promise<number>{
    return page.evaluate(()=>window.ebDebug!.subsetRenderPresentation().labels);
}

/** Read the most recently placed object's metrics through the native bounded branch API. */
export async function currentDrawingMetrics(page:Page):Promise<any>{
    return page.evaluate(async()=>{
        const execute=(name:string,input:any)=>window.ebDebug!.executeAction('viewer_drawing_'+name,input) as Promise<any>;
        const {activeId}=await execute('list',{}),{rows,revision}=await execute('objects',{mapId:activeId});
        const {branch}=await execute('branch',{mapId:activeId,objectId:rows.at(-1).id,revision,count:1});
        return branch.object.metrics;
    });
}

/** Use the persisted per-view preference through its visible control. */
export async function setMapScalePreference(page:Page,viewIndex:number,enabled:boolean):Promise<void>{
    const preferences=await openLocationPreferences(page);
    await preferences.getByRole('tab',{name:'General',exact:true}).click();
    await preferences.getByTestId('map-scale-preference-'+viewIndex).locator('input').setChecked(enabled);
    await preferences.getByRole('button',{name:/Close$/}).last().click();
}
