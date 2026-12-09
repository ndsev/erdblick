import '@angular/compiler';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DiagnosticsLogService} from '../../../app/diagnostics/diagnostics-log.service';
import {MAX_LOGS} from '../../../app/diagnostics/diagnostics.constants';

describe('shared diagnostic history', () => {
    const services: DiagnosticsLogService[] = [];
    afterEach(() => {
        services.reverse().forEach(service => service.ngOnDestroy());
        services.length = 0;
        vi.restoreAllMocks();
    });
    const create = () => {
        const service = new DiagnosticsLogService();
        services.push(service);
        return service;
    };

    it('captures startup errors once, preserves console output and releases the tap on destruction', () => {
        const original = vi.spyOn(console, 'error').mockImplementation(() => {});
        const service = create();
        service.initialize();
        service.initialize();
        const cause = new Error('startup failed');
        console.error('Early configuration failure', cause);
        window.dispatchEvent(new ErrorEvent('error', {error: cause}));
        expect(original).toHaveBeenCalledOnce();
        expect(service.logs$.value).toHaveLength(1);
        expect(service.logs$.value[0]).toMatchObject({level: 'error', message: expect.stringContaining('startup failed')});
        service.ngOnDestroy();
        console.error('after teardown');
        expect(service.logs$.value).toHaveLength(1);
        const next = create();
        next.initialize();
        console.error('new application');
        expect(next.logs$.value).toHaveLength(1);
        expect(service.logs$.value).toHaveLength(1);
    });

    it('keeps bounded, serializable context detached from its producer', () => {
        const service = create();
        const context: Record<string, unknown> = {error: new Error('cause'), id: 12n};
        context['self'] = context;
        service.record('warn', 'warning', context);
        context['id'] = 13n;
        const saved = JSON.stringify(service.logs$.value);
        expect(saved).toContain('cause');
        expect(saved).toContain('[Circular]');
        expect(saved).toContain('12');
        for (let i = 0; i < MAX_LOGS; i++) service.record('info', String(i));
        expect(service.logs$.value).toHaveLength(MAX_LOGS);
        expect(service.logs$.value[0].message).toBe('0');
    });
});
