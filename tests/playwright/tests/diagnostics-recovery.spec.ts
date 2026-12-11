import {expect,test} from '../fixtures/test';
import {waitForAppReady} from '../utils/ui-helpers';

test.use({stateSnapshot:'location_navigation'});

test('pulses during automatic recovery, respects reduced motion and stops after reconnecting',async({page})=>{
    let outage=false;
    let disconnect:(()=>Promise<void>)|undefined;
    await page.routeWebSocket(/\/interactive(?:\?|$)/,socket=>{
        if(outage){void socket.close({code:1011,reason:'Test outage'});return;}
        const server=socket.connectToServer();
        disconnect=async()=>{await socket.close({code:1011,reason:'Test outage'});await server.close();};
    });
    await page.route(/\/(?:interactive\/payload|tiles)(?:\?|$)/,route=>outage?route.abort():route.continue());
    // Navigation helpers disable all CSS animations; this regression must use the real stylesheet.
    await page.goto('/');await waitForAppReady(page);
    const status=page.getByTestId('diagnostics-status');
    await expect(status).toHaveAttribute('data-severity','success');
    await expect.poll(()=>!!disconnect).toBe(true);
    outage=true;await disconnect!();
    await expect(status).toHaveAttribute('data-retrying','true');
    const dot=status.locator('.pi-circle-fill');await expect(dot).toBeVisible();
    await expect.poll(()=>dot.evaluate(element=>getComputedStyle(element).animationName)).toBe('diagnostics-retry-pulse');
    await expect.poll(()=>dot.evaluate(element=>Number(getComputedStyle(element).opacity))).toBeLessThan(.8);
    await page.emulateMedia({reducedMotion:'reduce'});
    await expect.poll(()=>dot.evaluate(element=>getComputedStyle(element).animationName)).toBe('none');
    await expect(dot).toHaveCSS('opacity','1');
    await page.emulateMedia({reducedMotion:'no-preference'});
    await expect.poll(()=>dot.evaluate(element=>getComputedStyle(element).animationName)).toBe('diagnostics-retry-pulse');
    outage=false;
    await expect(status).toHaveAttribute('data-severity','success',{timeout:30000});
    await expect(status).toHaveAttribute('data-retrying','false');
    await expect(status.locator('.diagnostics-retrying')).toHaveCount(0);
});
