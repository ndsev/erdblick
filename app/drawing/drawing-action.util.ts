import {z} from 'zod';
import type {AppActionRegistration} from '../action/action-contributor.model';
import {rejectAction} from '../action/action.model';
import {ViewerActionFailure} from '../action/viewer-action-relay.contract';

// Homogeneous arrays remain compatible with MCP clients that reject JSON Schema tuple items.
export const drawingCoordinateSchema = z
    .array(z.number().finite())
    .min(2)
    .max(3)
    .transform((value): [number, number, number?] =>
        value.length === 3 ? [value[0], value[1], value[2]] : [value[0], value[1]]
    );
export const drawingPositionSchema = z.array(z.number().finite()).min(2).max(3);
export const drawingDocumentTargetSchema = z.strictObject({
    mapId: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    draftRevision: z.number().int().nonnegative()
});

/** UTF-16 pagination shared by accepted exports and raw editor drafts; never split Unicode scalars. */
export function drawingTextChunk(
    source: string,
    offset: number,
    length: number
): {text: string; nextOffset: number | null; total: number} {
    if (
        offset > source.length ||
        (offset > 0 &&
            /[\uD800-\uDBFF]/.test(source[offset - 1]) &&
            /[\uDC00-\uDFFF]/.test(source[offset] ?? ''))
    )
        rejectAction(
            'Offset must be a source boundary returned by nextOffset.',
            'invalid_arguments',
            'invalid_offset'
        );
    let end = Math.min(source.length, offset + length);
    if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) {
        if (end === offset + 1) ++end;
        else --end;
    }
    return {
        text: source.slice(offset, end),
        nextOffset: end < source.length ? end : null,
        total: source.length
    };
}

/** Native semantic identities shared by selection automation and map helpers. */
export const drawingTargetSchema = z.strictObject({
    mapId: z.string().min(1).max(128),
    objectId: z.string().min(1).max(128),
    kind: z.enum(['object', 'vertex', 'curve', 'segment', 'annotation']),
    path: z.string().max(4096).default(''),
    position: drawingCoordinateSchema.optional()
});

/** Wait for the full local catalog and normalize diagnostics for all three action adapters. */
export function drawingActions(
    registry: AppActionRegistration,
    documents: {readonly restoring: boolean; whenReady(): Promise<void>}
): AppActionRegistration {
    return {
        registerControl: (declaration, binding) => registry.registerControl(declaration, binding),
        registerAction: (declaration, execute, candidates) =>
            registry.registerAction(
                declaration,
                async (input, signal) => {
                    try {
                        if (documents.restoring && !signal?.aborted) await documents.whenReady();
                        if (signal?.aborted)
                            rejectAction('Drawing operation cancelled.', 'cancelled', 'cancelled');
                        return await execute(input, signal);
                    } catch (error) {
                        if (error instanceof ViewerActionFailure) throw error;
                        if (error instanceof DOMException && error.name === 'AbortError')
                            rejectAction(
                                'Drawing operation cancelled before publication.',
                                'cancelled',
                                'cancelled'
                            );
                        const message = error instanceof Error ? error.message : String(error);
                        if (/revision|changed.*(read|editing|save)|[Ss]tale/.test(message))
                            rejectAction(message, 'busy', 'stale_revision');
                        if (/quota|storage|browser copy/i.test(message))
                            rejectAction(message, 'not_available', 'storage_unavailable');
                        if (/busy|idle|valid.*document|saving/.test(message))
                            rejectAction(message, 'busy', 'document_busy');
                        if (/not found|no longer exists|missing|expired/i.test(message))
                            rejectAction(message, 'not_available', 'missing_target');
                        if (/view|Mercator/i.test(message))
                            rejectAction(message, 'not_available', 'view_unavailable');
                        rejectAction(message, 'invalid_arguments', 'drawing_validation');
                    }
                },
                candidates
            )
    };
}
