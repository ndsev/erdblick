import '@angular/compiler';
import {Subject} from 'rxjs';
import {EditorService} from '../../../app/editor/editor.service';
import {describe, expect, it, vi} from 'vitest';
import {DatasourcesComponent} from '../../../app/mapdata/datasources.component';

/** Hold HTTP delivery; change detection is observed, never forced by the test. */
function fixture() {
    const responses: Subject<unknown>[] = [];
    const editor = new EditorService();
    vi.spyOn(editor, 'createSession');
    const document = {id: 'datasources', changed: vi.fn()};
    const component = new DatasourcesComponent(document as never, editor,
        {get: () => {const response = new Subject(); responses.push(response); return response;}} as never,
        {} as never);
    component.ngOnInit();
    document.changed.mockClear();
    return {component, responses, editor, document};
}

describe('datasource editor completion', () => {
    it.each([true, false])('opens delayed JSON with readOnly=%s and notifies Angular', readOnly => {
        const {component, responses, editor, document} = fixture();
        expect(component.loading).toBe(true);
        expect(document.changed).not.toHaveBeenCalled();
        responses[0].next({model: {sources: []}, schema: {}, readOnly});
        expect(component.loading).toBe(false);
        expect(editor.createSession).toHaveBeenCalledWith(expect.objectContaining({readOnly, language: 'json'}));
        expect(document.changed).toHaveBeenCalled();
        component.ngOnDestroy();
    });

    it.each([null, {}, {model: {}}, {model: {}, schema: {}, datasourceConfigUnavailable: true}])(
        'settles early-return errors without waiting for input: %j', data => {
            const {component, responses, document} = fixture();
            responses[0].next(data);
            expect(component.error).not.toBe('');
            expect(component.loading).toBe(false);
            expect(document.changed).toHaveBeenCalled();
            component.ngOnDestroy();
        });

    it('settles HTTP and formatter/session failures', () => {
        const {component, responses, document, editor} = fixture();
        responses[0].error(new Error('offline'));
        expect(component.error).toContain('offline');
        expect(component.loading).toBe(false);
        component.reload();
        vi.mocked(editor.createSession).mockImplementation(() => {throw new Error('editor unavailable');});
        responses[1].next({model: {}, schema: {}});
        expect(component.error).toContain('editor unavailable');
        expect(document.changed).toHaveBeenCalled();
        component.ngOnDestroy();
    });

    it('retires old replies when closed, reopened or destroyed', () => {
        const {component, responses, editor} = fixture();
        component.reload();
        responses[0].next({model: {old: true}, schema: {}, readOnly: false});
        expect(editor.createSession).not.toHaveBeenCalled();
        expect(component.loading).toBe(true);
        component.ngOnDestroy();
        responses[1].next({model: {}, schema: {}});
        expect(editor.createSession).not.toHaveBeenCalled();
    });
});
