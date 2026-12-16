import {expect,it} from 'vitest';
import {DrawingPointerQueue} from '../../../app/mapview/deck/drawing-pointer.controller';

it('coalesces hover but preserves every accepted click and release before the newest hover',async()=>{
    const queue=new DrawingPointerQueue(),order:string[]=[];
    let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
    const first=queue.request(async()=>{await held;order.push('first');});
    const obsolete=queue.request(async()=>{order.push('obsolete');});
    const latest=queue.request(async()=>{order.push('latest');});
    const click=queue.request(async()=>{order.push('click');},true);
    const up=queue.request(async()=>{order.push('up');},true);
    release();await Promise.all([first,obsolete,latest,click,up]);
    expect(order).toEqual(['first','click','up','latest']);
});
it('retires old results and queued work after a camera/view cancellation',async()=>{
    const queue=new DrawingPointerQueue();let release!:(value:number)=>void;
    const running=queue.request(()=>new Promise<number>(resolve=>{release=resolve;}));
    const queued=queue.request(async()=>2,true);queue.cancel();
    const next=queue.request(async()=>3);release(1);
    expect(await running).toBeUndefined();expect(await queued).toBeUndefined();expect(await next).toBe(3);
});
