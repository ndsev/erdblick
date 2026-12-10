import type {FullConfig} from '@playwright/test';
import {spawn} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {once} from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createBackendTeardown} from './backend-process';

// Global teardown also runs when Playwright interrupts setup while /sources is starting.
const backendTeardowns = new WeakMap<FullConfig, () => Promise<void>>();

export async function stopBackend(config: FullConfig): Promise<void> {
    const stop = backendTeardowns.get(config);
    if (stop) {
        await stop();
        backendTeardowns.delete(config);
    }
}

/** The backend is ready when its catalog endpoint returns a JSON array. */
async function waitForSources(baseURL: string, signal: AbortSignal): Promise<void> {
    const url = `${baseURL.replace(/\/$/, '')}/sources`;
    while (true) {
        signal.throwIfAborted();
        try {
            const response = await fetch(url, {signal, redirect: 'manual'});
            if (response.status === 200) {
                if (Array.isArray(await response.json())) return;
            } else {
                await response.body?.cancel();
            }
        } catch {
            // Connection failures and partial responses are expected during startup.
            signal.throwIfAborted();
        }
        await delay(500, undefined, {signal});
    }
}

/**
 * Register the backend with this run before waiting for its catalog.
 * MAPGET_BIN and EB_MAPGET_CONFIG choose the fixture. EB_APP_PORT and
 * EB_APP_URL configure its listener and the address polled by Playwright.
 */
async function globalSetup(config: FullConfig): Promise<void> {
    const projectRoot = process.cwd();
    // Allow overriding port and base URL for CI or local custom setups.
    const port = process.env["EB_APP_PORT"] || '9000';
    const baseURL = process.env["EB_APP_URL"] || `http://localhost:${port}`;

    const defaultConfigPath = path.join(projectRoot, 'tests', 'playwright', 'fixtures', 'mapget-integration.yaml');
    const overrideConfig = process.env["EB_MAPGET_CONFIG"];
    const mapgetConfigPath = overrideConfig
        ? (path.isAbsolute(overrideConfig)
            ? overrideConfig
            : path.resolve(projectRoot, overrideConfig))
        : defaultConfigPath;

    // The mapget config must exist; it wires the integration datasource(s).
    if (!fs.existsSync(mapgetConfigPath)) {
        throw new Error(`Expected mapget config at ${mapgetConfigPath}`);
    }

    const mapgetExecutable = process.env["MAPGET_BIN"] || 'mapget';
    const cacheType = process.env["EB_MAPGET_CACHE_TYPE"] || 'none';
    const args = [
        '--config',
        mapgetConfigPath,
        'serve',
    ];
    const mcpOAuthFixture = process.env['EB_MAPGET_MCP_TEST_OAUTH'] === '1';
    if (process.env['EB_MAPGET_MCP_LOCAL'] === '1' || mcpOAuthFixture) {
        const origin = new URL(baseURL);
        if (origin.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
            throw new Error('The local MCP test fixture requires a loopback HTTP base URL');
        }
        args.push('--host', origin.hostname === '[::1]' ? '::1' : '127.0.0.1',
            '--mcp', mcpOAuthFixture ? 'oauth' : 'local');
        if (mcpOAuthFixture) {
            // Disposable test issuer and proxy claims, never shared SSO credentials or a production config.
            const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
            const fixtureDirectory = path.join(projectRoot, 'tests', 'playwright', '.cache');
            fs.mkdirSync(fixtureDirectory, {recursive: true});
            const keyPath = path.join(fixtureDirectory, `mcp-test-key-${port}.pem`);
            const jwksPath = path.join(fixtureDirectory, `mcp-test-jwks-${port}.json`);
            fs.writeFileSync(keyPath, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
            fs.writeFileSync(jwksPath, JSON.stringify({keys: [{
                ...publicKey.export({format: 'jwk'}), alg: 'RS256', use: 'sig', kid: 'test-key'
            }]}));
            const alternateOrigin = new URL(origin);
            alternateOrigin.hostname = origin.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
            const origins = origin.hostname === '[::1]' ? [origin] : [origin, alternateOrigin];
            args.push(
                '--mcp-endpoint', 'https://viewer.example/mcp',
                '--mcp-allowed-hosts', ...origins.map(value => value.host),
                '--mcp-allowed-origins', ...origins.map(value => value.origin),
                '--mcp-issuer', 'https://issuer.example/realm',
                '--mcp-jwks-file', jwksPath, '--mcp-required-scopes', 'viewer',
                '--mcp-oauth-client-id', 'public-client', '--mcp-clock-skew-seconds', '0',
                '--mcp-read-claim', '/access/roles', '--mcp-read-value', 'read',
                '--mcp-control-claim', '/access/roles', '--mcp-control-value', 'control',
                '--mcp-trusted-proxy-addresses', '127.0.0.1', '::1',
                '--mcp-browser-issuer-header', 'test-issuer', '--mcp-browser-subject-header', 'test-subject',
                '--mcp-browser-expiry-header', 'test-expiry', '--mcp-browser-permissions-header', 'test-permissions'
            );
        }
    }

    if (process.env["EB_MAPGET_ALLOW_POST_CONFIG"] !== '0') {
        args.push('--allow-post-config');
    }
    args.push(
        '--port',
        port,
        '--cache-type',
        cacheType,
        '--webapp',
        '/:static/browser'
    );

    console.log(`[playwright] Starting mapget backend: ${mapgetExecutable} ${args.join(' ')}`);

    // Start `mapget serve` in the repository root.
    const child = spawn(mapgetExecutable, args, {
        stdio: 'inherit',
        cwd: projectRoot,
        detached: process.platform !== 'win32',
        env: {
            ...process.env,
            HTTP_SETTINGS_FILE: process.env["HTTP_SETTINGS_FILE"] || mapgetConfigPath
        }
    });

    await once(child, 'spawn');
    backendTeardowns.set(config, createBackendTeardown(child));
    console.log(`[playwright] mapget backend pid: ${child.pid}`);

    const readiness = new AbortController();
    const timeout = setTimeout(() => readiness.abort(
        new Error(`Timed out waiting for mapget at ${baseURL}/sources`)
    ), 60000);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => readiness.abort(
        new Error(`mapget exited before /sources was ready (${signal ?? code})`)
    );
    child.once('exit', onExit);
    try {
        console.log(`[playwright] Waiting for mapget /sources at ${baseURL}`);
        await waitForSources(baseURL, readiness.signal);
        console.log('[playwright] mapget /sources is ready');
    } catch (error) {
        await stopBackend(config);
        throw readiness.signal.reason ?? error;
    } finally {
        clearTimeout(timeout);
        child.off('exit', onExit);
    }
}

export default globalSetup;
