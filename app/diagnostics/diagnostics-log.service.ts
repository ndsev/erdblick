import {Injectable, OnDestroy} from '@angular/core';
import {BehaviorSubject} from 'rxjs';
import {MAX_LOGS} from './diagnostics.constants';
import {LogEntry, LogLevel} from './diagnostics.model';

/** Copy diagnostic context without retaining native objects or cyclic application state. */
function serialize(value: unknown): string {
    const seen = new WeakSet<object>();
    try {
        return JSON.stringify(value, (_key, item: unknown) => {
            if (typeof item === 'bigint') return String(item);
            if (typeof item !== 'object' || item === null) return item;
            if (seen.has(item)) return '[Circular]';
            seen.add(item);
            return item instanceof Error
                ? {name: item.name, message: item.message, stack: item.stack, cause: item.cause}
                : item;
        }) ?? JSON.stringify(String(value));
    } catch {
        return JSON.stringify('[Unserializable diagnostic context]');
    }
}

/** Firefox stacks omit the message; Chromium stacks normally include it. */
export function stringifyLogPart(value: unknown): string {
    if (value instanceof Error) {
        const description = value.toString();
        return value.stack?.startsWith(description)
            ? value.stack : [description, value.stack].filter(Boolean).join('\n');
    }
    return typeof value === 'string' ? value : serialize(value);
}

/** One history for notifications, domain diagnostics and early console failures. */
@Injectable({providedIn: 'root'})
export class DiagnosticsLogService implements OnDestroy {
    readonly logs$ = new BehaviorSubject<LogEntry[]>([]);
    private readonly restore: Array<() => void> = [];
    private readonly capturedErrors = new WeakSet<Error>();

    /** Starts before domain registration; independent of map/performance initialization. */
    initialize(): void {
        if (this.restore.length) return;
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            const original = console[method];
            const wrapper = (...args: unknown[]) => {
                for (const arg of args) if (arg instanceof Error) this.capturedErrors.add(arg);
                this.record(method === 'warn' || method === 'error' ? method : 'info',
                    args.map(stringifyLogPart).join(' ') || '(empty log)',
                    args.some(arg => typeof arg === 'object' && arg !== null) ? args : undefined);
                original.apply(console, args);
            };
            console[method] = wrapper;
            this.restore.push(() => { if (console[method] === wrapper) console[method] = original; });
        }
        if (typeof window !== 'undefined') {
            const report = (error: unknown) => {
                if (error instanceof Error) {
                    if (this.capturedErrors.has(error)) return;
                    this.capturedErrors.add(error);
                }
                this.record('error', stringifyLogPart(error));
            };
            const onError = (event: ErrorEvent) => report(event.error ?? event.message);
            const onRejection = (event: PromiseRejectionEvent) => report(event.reason);
            window.addEventListener('error', onError);
            window.addEventListener('unhandledrejection', onRejection);
            this.restore.push(() => {
                window.removeEventListener('error', onError);
                window.removeEventListener('unhandledrejection', onRejection);
            });
        }
    }

    /** Retain one occurrence, independently of notification presentation. */
    record(level: LogLevel, message: string, data?: unknown): void {
        this.append([{at: Date.now(), level, message, data}]);
    }

    /** Structured producers retain their original timestamp and context. */
    append(entries: LogEntry[]): void {
        if (!entries.length) return;
        const copied = entries.map(entry => ({...entry,
            data: entry.data === undefined ? undefined : JSON.parse(serialize(entry.data))
        }));
        this.logs$.next([...this.logs$.value, ...copied].slice(-MAX_LOGS));
    }

    /** Restore the original reporting functions and detach browser listeners. */
    ngOnDestroy(): void {
        for (const restore of this.restore.splice(0).reverse()) restore();
    }
}
