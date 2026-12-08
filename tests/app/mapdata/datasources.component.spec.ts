import '@angular/compiler';
import {Subject} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {DatasourcesComponent} from '../../../app/mapdata/datasources.component';

/** Hold HTTP delivery; change detection is observed, never forced by the test. */
function fixture() {
    const responses: Subject<unknown>[] = [];
    const editor = {createSession: vi.fn(), getSession: vi.fn(), closeSession: vi.fn()};
    const cdr = {markForCheck: vi.fn()};
    const component = new DatasourcesComponent({} as never, {} as never, editor as never,
        {get: () => {const response = new Subject(); responses.push(response); return response;}} as never,
        {} as never, {} as never, {} as never, cdr as never);
    component.loadConfigEditor();
    return {component, responses, editor, cdr};
}

describe('datasource editor completion', () => {
    it.each([true, false])('opens delayed JSON with readOnly=%s and notifies Angular', readOnly => {
        const {component, responses, editor, cdr} = fixture();
        expect(component.loading).toBe(true);
        expect(cdr.markForCheck).not.toHaveBeenCalled();
        responses[0].next({model: {sources: []}, schema: {}, readOnly});
        expect(component.loading).toBe(false);
        expect(editor.createSession).toHaveBeenCalledWith(expect.objectContaining({readOnly, language: 'json'}));
        expect(cdr.markForCheck).toHaveBeenCalledOnce();
        component.ngOnDestroy();
    });

    it.each([null, {}, {model: {}}, {model: {}, schema: {}, datasourceConfigUnavailable: true}])(
        'settles early-return errors without waiting for input: %j', data => {
            const {component, responses, cdr} = fixture();
            responses[0].next(data);
            expect(component.errorMessage).not.toBe('');
            expect(component.loading).toBe(false);
            expect(cdr.markForCheck).toHaveBeenCalledOnce();
            component.ngOnDestroy();
        });

    it('settles HTTP and formatter/session failures', () => {
        const {component, responses, cdr, editor} = fixture();
        responses[0].error(new Error('offline'));
        expect(component.errorMessage).toContain('offline');
        expect(component.loading).toBe(false);
        component.loadConfigEditor();
        editor.createSession.mockImplementation(() => {throw new Error('editor unavailable');});
        responses[1].next({model: {}, schema: {}});
        expect(component.errorMessage).toContain('editor unavailable');
        expect(cdr.markForCheck).toHaveBeenCalledTimes(2);
        component.ngOnDestroy();
    });

    it('retires old replies when closed, reopened or destroyed', () => {
        const {component, responses, editor} = fixture();
        component.onEditorDialogHide();
        component.loadConfigEditor();
        responses[0].next({model: {old: true}, schema: {}, readOnly: false});
        expect(editor.createSession).not.toHaveBeenCalled();
        expect(component.loading).toBe(true);
        component.ngOnDestroy();
        responses[1].next({model: {}, schema: {}});
        expect(editor.createSession).not.toHaveBeenCalled();
    });
});
