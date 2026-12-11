import type {APIRequestContext, Page} from '@playwright/test';
import {expect} from '@playwright/test';
import {mcpClient, mcpToolError} from './mcp-client';
import {navigateToStateSnapshotRoot, waitForAppReady} from './ui-helpers';
import {viewerActions} from './viewer-contract';

export type DrawingTransport = 'remote' | 'document';
/** Both adapters exercise public MCP declarations. Only browser discovery/setup uses UI. */
export async function drawingMcp(page: Page, request: APIRequestContext, transport: DrawingTransport) {
    await page.addInitScript(() => {
        const tools: Record<
            string,
            {execute: (input: unknown, options: {signal: AbortSignal}) => Promise<unknown>}
        > = {};
        Object.defineProperty(window, 'drawingMcpTools', {value: tools});
        Object.defineProperty(document, 'modelContext', {
            value: {
                registerTool: async (tool: (typeof tools)[string] & {name: string}) => {
                    tools[tool.name] = tool;
                }
            }
        });
    });
    await navigateToStateSnapshotRoot(page);
    const client = mcpClient(request),
        label = 'Drawing MCP ' + crypto.randomUUID();
    let clientId = '';
    const calls = new Set<string>();
    /** Resolve fresh session UUIDs after reload through actual server discovery. */
    async function connect() {
        await page.getByTestId('viewer-action-status').click();
        await page.getByLabel('Tab label', {exact: true}).fill(label);
        await page.getByLabel('Tab label', {exact: true}).press('Tab');
        await expect
            .poll(async () => (await client.sessions()).some(session => session.label === label))
            .toBe(true);
        clientId = (await client.sessions()).find(session => session.label === label)!.clientId;
        await page.getByTestId('viewer-action-status').click();
        await expect
            .poll(() =>
                page.evaluate(() =>
                    Object.keys((window as any).drawingMcpTools).includes('viewer_drawing_state')
                )
            )
            .toBe(true);
    }
    await connect();
    /** Preserve protocol error replies, including their failure metadata. */
    async function raw(name: string, input: Record<string, unknown> = {}) {
        const tool = name.startsWith('viewer_') ? name : 'viewer_drawing_' + name;
        if (transport === 'remote') return client.call(tool, {clientId, ...input});
        const value = await page.evaluate(
            async ({tool, input}) => {
                try {
                    return await (window as any).drawingMcpTools[tool].execute(input, {
                        signal: new AbortController().signal
                    });
                } catch (error) {
                    return {unexpected: String(error)};
                }
            },
            {tool, input}
        );
        expect(value.unexpected).toBeUndefined();
        return value.isError
            ? {isError: true, content: [{type: 'text', text: JSON.stringify({error: value.error})}]}
            : {structuredContent: value};
    }
    /** Validate every reply against the emitted application contract, including bounded response budgets. */
    async function call(name: string, input: Record<string, unknown> = {}): Promise<any> {
        const result = await raw(name, input),
            tool = name.startsWith('viewer_') ? name : 'viewer_drawing_' + name;
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        const schema = viewerActions[tool as keyof typeof viewerActions].outputSchema;
        schema.parse(result.structuredContent);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(192 * 1024);
        calls.add(tool + (input.action ? ':' + input.action : input.direction ? ':' + input.direction : ''));
        for (const op of (input.operations ?? []) as {type: string}[]) calls.add('edit:' + op.type);
        if (input.mode) calls.add('mode:' + input.mode);
        return result.structuredContent;
    }
    /** Capture explicit revisions and let stale-mutation failures reach the caller. */
    async function target(mapId?: string) {
        const list = await call('list');
        return mapId
            ? list.documents.find((doc: any) => doc.mapId === mapId) && {
                  mapId,
                  revision: list.documents.find((doc: any) => doc.mapId === mapId).revision,
                  draftRevision: list.documents.find((doc: any) => doc.mapId === mapId).draftRevision
              }
            : list.activeTarget;
    }
    async function workspace(action: string, extra: Record<string, unknown> = {}) {
        return call('workspace', {action, target: await target(), ...extra});
    }
    async function edit(mapId: string, operations: unknown[]) {
        return call('edit', {mapId, revision: (await call('objects', {mapId})).revision, operations});
    }
    async function tool(action: string, extra: Record<string, unknown> = {}) {
        return call('tool', {action, target: await target(), ...extra});
    }
    async function read(mapId: string, extra: Record<string, unknown> = {}) {
        let text = '',
            offset = 0,
            revision: number | undefined;
        do {
            const part = await call('read', {
                mapId,
                offset,
                ...(revision === undefined ? {} : {revision}),
                ...extra
            });
            text += part.text;
            revision = part.revision;
            if (part.nextOffset === null) break;
            offset = part.nextOffset;
        } while (true);
        return text;
    }
    async function transfer(text: string, extra: Record<string, unknown> = {}) {
        const {transferId} = await call('transfer', {action: 'begin', total: text.length, ...extra});
        for (let offset = 0; offset < text.length;) {
            let end = Math.min(text.length, offset + 8000);
            if (/[\uD800-\uDBFF]/.test(text[end - 1])) --end;
            await call('transfer', {action: 'append', transferId, offset, text: text.slice(offset, end)});
            offset = end;
        }
        const result = await call('transfer', {action: 'commit', transferId});
        expect(await call('transfer', {action: 'status', transferId})).toEqual(result);
        expect(await call('transfer', {action: 'commit', transferId})).toEqual(result);
        expect(await call('transfer', {action: 'cancel', transferId})).toEqual(result);
        return result;
    }
    async function failure(name: string, input: Record<string, unknown>, reason?: string) {
        const error = mcpToolError(await raw(name, input));
        if (reason) expect(error.reason).toBe(reason);
        return error;
    }
    async function reload() {
        await page.reload();
        await waitForAppReady(page);
        await connect();
    }
    return {call, raw, target, workspace, tool, edit, read, transfer, failure, reload, calls, client};
}

/** Compact native controls used across all protocol tests; sampled geometry is intentionally absent. */
export function authored(
    kind: string,
    points: number[][],
    properties: Record<string, unknown> = {},
    extra: Record<string, unknown> = {}
) {
    return {
        type: 'Feature',
        geometry: null,
        properties,
        'erdblick:drawing': {version: 2, kind, points, ...extra}
    };
}
