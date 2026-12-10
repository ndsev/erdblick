const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const test = require('node:test');
const {createBackendTeardown} = require('../tests/playwright/backend-process.ts');

const posix = process.platform !== 'win32';

async function fixture(t, script, graceMs = 1000) {
    const child = spawn(process.execPath, ['-e', script], {
        detached: posix,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    const stop = createBackendTeardown(child, graceMs);
    t.after(stop);
    const [ready] = await once(child, 'message', {signal: AbortSignal.timeout(5000)});
    return {child, stop, ready};
}

test('teardown waits for the owned backend to exit and leaves a second run alive', async t => {
    const script = `
        setTimeout(() => process.exit(77), 15000);
        process.on('SIGTERM', () => setTimeout(() => process.exit(23), 80));
        process.send('ready');
    `;
    const first = await fixture(t, script);
    const second = await fixture(t, script);
    await Promise.all([first.stop(), first.stop()]);
    if (posix) assert.equal(first.child.exitCode, 23);
    assert.throws(() => process.kill(first.child.pid, 0), {code: 'ESRCH'});
    assert.ok(process.kill(second.child.pid, 0));
});

test('teardown kills a backend that ignores SIGTERM and waits for its exit', {skip: !posix}, async t => {
    const backend = await fixture(t, `
        process.on('SIGTERM', () => {});
        setTimeout(() => process.exit(77), 15000);
        process.send('ready');
    `, 100);
    await backend.stop();
    assert.equal(backend.child.signalCode, 'SIGKILL');
});

test('teardown finds a surviving datasource after its launcher has exited', {skip: !posix}, async t => {
    const backend = await fixture(t, `
        const source = require('node:child_process').spawn(process.execPath, ['-e',
            "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(77), 15000); process.send('ready');"
        ], {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
        source.once('message', () => process.send(source.pid));
        process.once('message', () => process.exit(0));
    `, 100);
    const exited = once(backend.child, 'exit');
    backend.child.send('exit');
    await exited;
    await backend.stop();
    assert.throws(() => process.kill(backend.ready, 0), {code: 'ESRCH'});
});

test('interrupting Playwright during catalog startup reaps the backend', {skip: !posix}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erdblick-pw-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const backend = path.join(dir, 'fixture.cjs');
    fs.writeFileSync(backend, `#!/usr/bin/env node
        console.log('fixture-pid=' + process.pid);
        setTimeout(() => process.exit(77), 15000);
    `, {mode: 0o700});
    const config = path.join(dir, 'playwright.config.cjs');
    const hooks = path.resolve(__dirname, '../tests/playwright');
    fs.writeFileSync(config, 'module.exports = ' + JSON.stringify({
        globalSetup: path.join(hooks, 'global-setup.ts'),
        globalTeardown: path.join(hooks, 'global-teardown.ts')
    }));
    fs.writeFileSync(path.join(dir, 'fixture.spec.cjs'),
        `require(${JSON.stringify(require.resolve('@playwright/test'))}).test('fixture', () => {});`);

    const runner = spawn(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '-c', config], {
        cwd: path.resolve(__dirname, '..'),
        env: {...process.env, MAPGET_BIN: backend, EB_APP_PORT: '0', EB_APP_URL: 'http://127.0.0.1:0',
            EB_PLAYWRIGHT_COVERAGE_DIR: path.join(dir, 'coverage')},
        stdio: ['ignore', 'pipe', 'inherit']
    });
    t.after(() => runner.kill('SIGKILL'));
    const finished = once(runner, 'exit');
    const lines = createInterface({input: runner.stdout, signal: AbortSignal.timeout(10000)});
    let pid;
    for await (const line of lines) {
        const match = /^fixture-pid=(\d+)$/.exec(line);
        if (match) {
            pid = Number(match[1]);
            break;
        }
    }
    assert.ok(pid, 'the substitute backend started');
    runner.kill('SIGINT');
    const [exitCode] = await finished;
    assert.equal(exitCode, 130);
    assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
});
