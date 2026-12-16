import type {ChildProcess} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

/**
 * Keep ownership of the child spawned by this run. On POSIX, setup starts it
 * in a new process group so a datasource can finish after its launcher exits.
 */
export function createBackendTeardown(child: ChildProcess, graceMs = 5000): () => Promise<void> {
    const pid = child.pid;
    if (pid === undefined) throw new Error('Backend has no process ID');
    const target = process.platform === 'win32' ? pid : -pid;

    function signal(value: NodeJS.Signals | 0): boolean {
        if (target > 0 && (child.exitCode !== null || child.signalCode !== null)) return false;
        try {
            return process.kill(target, value);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
            throw error;
        }
    }

    async function waitForExit(timeoutMs: number): Promise<boolean> {
        const deadline = performance.now() + timeoutMs;
        while (signal(0)) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) return false;
            await delay(Math.min(50, remaining));
        }
        return true;
    }

    async function shutdown(): Promise<void> {
        if (!signal('SIGTERM')) return;
        if (await waitForExit(graceMs)) return;
        console.warn(`[playwright] Backend ${pid} is still running after SIGTERM. Sending SIGKILL.`);
        if (signal('SIGKILL') && !await waitForExit(5000)) {
            throw new Error(`Backend ${pid} is still present after SIGKILL`);
        }
    }

    let result: Promise<void> | undefined;
    const stop = () => result ??= shutdown();
    // A wrapper can exit before its children. Retire its group immediately,
    // while it still belongs to this run. Teardown observes the same result.
    child.once('exit', () => {
        void stop().catch(error => console.error('[playwright] Backend cleanup failed', error));
    });
    return stop;
}
