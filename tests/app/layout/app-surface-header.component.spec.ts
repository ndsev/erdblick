import '@angular/compiler';
import {TestBed} from '@angular/core/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {AppSurfaceHeaderComponent} from '../../../app/layout/app-surface-header.component';

afterEach(()=>TestBed.resetTestingModule());

describe('Compact surface header actions',()=>{
    it('keeps a pressed menu row alive through fresh inputs and invokes the current callback',async()=>{
        TestBed.configureTestingModule({imports:[AppSurfaceHeaderComponent]});
        const fixture=TestBed.createComponent(AppSurfaceHeaderComponent),old=vi.fn(),current=vi.fn();
        fixture.componentRef.setInput('extraActions',[{label:'Compare',icon:'pi pi-copy',command:old}]);
        fixture.detectChanges();
        const trigger=fixture.nativeElement.querySelector('.app-surface-header-actions-menu button') as HTMLButtonElement;
        trigger.click();fixture.detectChanges();
        await vi.waitFor(()=>expect(document.querySelector('[role="menuitem"]')).not.toBeNull());
        const row=document.querySelector('[role="menuitem"]') as HTMLElement;
        row.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
        fixture.componentRef.setInput('extraActions',[{label:'Compare',icon:'pi pi-copy',command:current}]);
        fixture.detectChanges();
        expect(document.getElementById(row.id)).toBe(row);
        row.querySelector('a')!.click();fixture.detectChanges();
        expect(old).not.toHaveBeenCalled();
        expect(current).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({source:'menu',anchor:trigger.parentElement}));
    });

    it('updates disabled menu actions without allowing stale callbacks to run',async()=>{
        TestBed.configureTestingModule({imports:[AppSurfaceHeaderComponent]});
        const fixture=TestBed.createComponent(AppSurfaceHeaderComponent),command=vi.fn();
        fixture.componentRef.setInput('extraActions',[{label:'Apply',command}]);fixture.detectChanges();
        fixture.nativeElement.querySelector('.app-surface-header-actions-menu button').click();fixture.detectChanges();
        await vi.waitFor(()=>expect(document.querySelector('[role="menuitem"]')).not.toBeNull());
        fixture.componentRef.setInput('extraActions',[{label:'Apply',command,disabled:true}]);fixture.detectChanges();
        const row=document.querySelector('[role="menuitem"]') as HTMLElement;
        expect(row.getAttribute('aria-disabled')).toBe('true');row.querySelector('a')!.click();
        expect(command).not.toHaveBeenCalled();
        fixture.componentRef.setInput('extraActions',[]);fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.app-surface-header-actions-menu')).toBeNull();
    });
});
