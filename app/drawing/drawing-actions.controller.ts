import type {DrawingObjectEdit} from './drawing.model';
import {z} from 'zod';
import type {AppActionRegistration} from '../action/action-contributor.model';
import type {DrawingDocumentsService} from './drawing-documents.service';
import {
    drawingActions,
    drawingPositionSchema as position,
    drawingDocumentTargetSchema as documentTarget,
    drawingTextChunk
} from './drawing-action.util';
import {boundedCollection, rejectAction} from '../action/action.model';
import {registerDrawingTransfer} from './drawing-transfer.controller';
import {coreLib} from '../integrations/wasm.adapter';

const id = z.string().min(1).max(128);
const revision = z.number().int().nonnegative();
const strokeToleranceMeters = z.number().finite().positive().max(50000).optional();
const edit = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('insert'),
        strokeToleranceMeters,
        feature: z
            .object({
                type: z.literal('Feature'),
                geometry: z.unknown(),
                properties: z.record(z.string(), z.unknown()).nullable()
            })
            .catchall(z.unknown())
    }),
    z.object({type: z.literal('delete'), id}),
    z.object({type: z.literal('convert'), id}),
    z.object({type: z.literal('visibility'), id, visible: z.boolean()}),
    z.object({
        type: z.literal('author'),
        id,
        value: z.record(z.string(), z.unknown()),
        strokeToleranceMeters
    }),
    z.object({
        type: z.literal('set'),
        id,
        path: z.string().max(4096),
        value: z.unknown(),
        preserveGeometry: z.boolean().optional()
    }),
    z.object({type: z.literal('setExact'), id, path: z.string().max(4096), text: z.string().max(8192)}),
    z.object({type: z.literal('height'), id, meters: z.number().finite()}),
    z.object({type: z.literal('curve'), id, index: revision, enabled: z.boolean()}),
    z.object({type: z.literal('remove'), id, path: z.string().max(4096)}),
    z.object({
        type: z.literal('insertVertex'),
        id,
        path: z.string().max(4096),
        index: revision,
        value: position.optional()
    }),
    z.object({type: z.literal('deleteVertex'), id, path: z.string().max(4096), index: revision})
]);

/** Drawing domain declarations. Registration performs no worker, storage or renderer IO. */
export function registerDrawingActions(owner: DrawingDocumentsService, actions: AppActionRegistration): void {
    actions = drawingActions(actions, owner);
    const doc = (mapId: string) => {
        const result = owner.documents.get(mapId);
        if (!result) rejectAction('Drawing not found.', 'not_available', 'missing_document');
        return result;
    };
    actions.registerAction(
        {
            name: 'viewer_drawing_list',
            description: 'Page local drawings, saved data and the single active recovery/editing session.',
            mutation: false,
            inputSchema: z.strictObject({
                offset: revision.default(0),
                count: z.number().int().min(1).max(100).default(50)
            }),
            outputSchema: z.object({
                activeTarget: documentTarget.nullable(),
                activeId: z.string(),
                selectedObjectId: z.string(),
                capabilities: z.unknown(),
                total: revision,
                documents: z.array(
                    z.object({
                        mapId: id,
                        name: z.string(),
                        revision,
                        draftRevision: revision,
                        saved: z.boolean(),
                        dirty: z.boolean(),
                        editing: z.boolean(),
                        projectionLimited: z.boolean()
                    })
                )
            })
        },
        input => {
            const values = [...owner.documents.values()];
            return {
                activeTarget: owner.captureTarget() ?? null,
                activeId: owner.activeId,
                selectedObjectId: owner.selectedObjectId,
                capabilities: JSON.parse(coreLib.drawingEvaluate(JSON.stringify({action: 'capabilities'}))),
                total: values.length,
                documents: values
                    .slice(input.offset, input.offset + input.count)
                    .map(d => ({
                        mapId: d.mapId,
                        name: d.name,
                        revision: owner.sources.sources.get(d.mapId)!.summary.revision,
                        draftRevision: d.revision,
                        saved: d.saved,
                        dirty: owner.dirty(d),
                        editing: owner.activeId === d.mapId,
                        projectionLimited: owner.sources.sources.get(d.mapId)!.summary.projectionLimited
                    }))
            };
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_objects',
            description: 'Page logical objects in source order; generated measurements are excluded.',
            mutation: false,
            inputSchema: z.strictObject({
                mapId: id,
                offset: revision.default(0),
                count: z.number().int().min(1).max(100).default(50)
            }),
            outputSchema: z.object({
                revision,
                total: revision,
                rows: z.array(z.unknown()),
                nextOffset: revision.nullable()
            })
        },
        async input => {
            doc(input.mapId);
            const current = owner.sources.sources.get(input.mapId)!.summary.revision;
            const rows = await owner.sources.rows(input.mapId, input.offset, input.count),
                summary = owner.sources.sources.get(input.mapId)!.summary;
            if (current !== summary.revision) throw new Error('Document changed during read; retry.');
            const bounded = boundedCollection(rows, input.count, 160000);
            if (!bounded.items.length && rows.length)
                rejectAction(
                    'Object metadata is too large for a page; use a chunked source read.',
                    'not_available',
                    'object_too_large'
                );
            const end = input.offset + bounded.items.length;
            return {
                revision: summary.revision,
                total: summary.rowCount,
                rows: bounded.items,
                nextOffset: end < summary.rowCount ? end : null
            };
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_branch',
            description:
                'Page a semantic GeoJSON branch or native control rows (controls=true). Control rows include exact XYZ text, curve pairs, canonical aliases and target descriptors, at most 100 rows / 64 KiB. No sampled geometry transfer is needed.',
            mutation: false,
            inputSchema: z.strictObject({
                mapId: id,
                objectId: id,
                path: z.string().max(4096).default(''),
                controls: z.boolean().default(false),
                measurements: z.boolean().default(false),
                targetPath: z.string().max(4096).optional(),
                viewId: id.optional(),
                measurementBasis: z.enum(['ground', 'physical', 'both']).optional(),
                revision,
                offset: revision.default(0),
                count: z.number().int().min(1).max(100).default(50)
            }),
            outputSchema: z.object({branch: z.unknown()})
        },
        async input => {
            doc(input.mapId);
            const request = {
                id: input.objectId,
                path: input.path,
                revision: input.revision,
                offset: input.offset,
                count: input.count,
                targetPath: input.targetPath,
                measurements: input.measurements,
                measurementBasis: owner.measurementBasis(input.viewId, input.measurementBasis)
            };
            return {
                branch: input.controls
                    ? await owner.sources.controls(input.mapId, request)
                    : await owner.sources.branch(input.mapId, request)
            };
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_read',
            description:
                'Read a bounded UTF-16 chunk of compact accepted GeoJSON or one object and metrics. For a full-document export to other GeoJSON apps, set completeGeometry=true. Continue with nextOffset and the same revision; exports do not change saved data.',
            mutation: false,
            inputSchema: z.strictObject({
                mapId: id,
                objectId: id.optional(),
                offset: revision.default(0),
                length: z.number().int().min(1).max(16000).default(16000),
                completeGeometry: z.boolean().default(false),
                viewId: id.optional(),
                measurementBasis: z.enum(['ground', 'physical', 'both']).optional(),
                revision: revision.optional()
            }),
            outputSchema: z.object({
                revision,
                text: z.string(),
                nextOffset: revision.nullable(),
                total: revision
            })
        },
        async (input, signal) => {
            const d = doc(input.mapId),
                current = owner.sources.sources.get(d.mapId)!.summary.revision;
            if (input.revision !== undefined && input.revision !== current)
                throw new Error('Stale document revision.');
            if (input.objectId && input.completeGeometry)
                rejectAction(
                    'Complete geometry export requires a document read without objectId.',
                    'invalid_arguments',
                    'document_required'
                );
            const cancel = () => owner.sources.releaseExport(d.mapId);
            signal?.addEventListener('abort', cancel, {once: true});
            let source: string;
            try {
                signal?.throwIfAborted();
                source = input.objectId
                    ? JSON.stringify(
                          await owner.sources.object(
                              d.mapId,
                              input.objectId,
                              owner.measurementBasis(input.viewId, input.measurementBasis)
                          )
                      )
                    : await owner.exportSource(d, input.completeGeometry);
                signal?.throwIfAborted();
            } finally {
                signal?.removeEventListener('abort', cancel);
            }
            if (owner.sources.sources.get(d.mapId)!.summary.revision !== current)
                throw new Error('Document changed during read; retry.');
            const chunk = drawingTextChunk(source, input.offset, input.length);
            if (input.completeGeometry && chunk.nextOffset === null) owner.sources.releaseExport(d.mapId);
            return {revision: current, ...chunk};
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_editor',
            description:
                'Read the exact editor draft (including invalid text), open the GeoJSON editor, format it, or explicitly convert edited sampled geometry to ordinary GeoJSON. Mutations require the active document target. Read chunks use UTF-16 offsets and both revisions. To replace a draft, use viewer_drawing_transfer with destination=draft. Validation errors are returned without replacing the last valid map.',
            mutation: true,
            inputSchema: z.strictObject({
                action: z.enum(['read', 'open', 'format', 'convert', 'close']),
                decision: z.enum(['keep', 'discard']).optional(),
                target: documentTarget,
                offset: revision.default(0),
                length: z.number().int().min(1).max(16000).default(16000)
            }),
            outputSchema: z.object({
                target: documentTarget,
                text: z.string(),
                nextOffset: revision.nullable(),
                total: revision,
                error: z.string(),
                dirty: z.boolean(),
                editorDirty: z.boolean()
            })
        },
        async (input, signal) => {
            const d = owner.assertTarget(input.target);
            if (input.action !== 'read') {
                if (input.offset !== 0)
                    rejectAction(
                        'Offsets are only supported by editor read.',
                        'invalid_arguments',
                        'invalid_offset'
                    );
                if (d.mapId !== owner.activeId)
                    rejectAction(
                        'Open the drawing workspace before changing its editor.',
                        'not_available',
                        'inactive_document'
                    );
                signal?.throwIfAborted();
                if (input.action === 'open') await owner.open(d.mapId);
                else if (input.action === 'close') {
                    if (!(await owner.closeEditor(d, input.decision)))
                        rejectAction(
                            d.error || 'Editor close failed.',
                            'not_available',
                            'editor_close_failed'
                        );
                } else if (input.action === 'format') {
                    await owner.format(d, false, signal);
                    await owner.validate(d);
                } else await owner.convertDraft(d, false, signal);
            }
            return {
                target: owner.captureTarget(d.mapId)!,
                ...drawingTextChunk(d.draft, input.offset, input.length),
                error: d.error,
                dirty: owner.dirty(d),
                editorDirty: owner.editorDirty(d)
            };
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_edit',
            description:
                'Atomic revision-checked object edits: insert/delete, properties, vertices, curve handles, visibility, measurements and annotations. One batch is one undo step in the active document; background edits save directly without a retained history.',
            mutation: true,
            inputSchema: z.strictObject({mapId: id, revision, operations: z.array(edit).min(1).max(1000)}),
            outputSchema: z.object({revision})
        },
        async (input, signal) => {
            await owner.objectEdit(
                doc(input.mapId),
                input.operations as DrawingObjectEdit[],
                input.revision,
                false,
                signal
            );
            return {revision: owner.sources.sources.get(input.mapId)!.summary.revision};
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_workspace',
            description:
                'Operate on one local drawing. Save or discard changes before switching or closing. An empty new draft is removed. Supply activeTarget from viewer_drawing_list for activation; target identifies save/discard/rename/delete. No collections or split saves.',
            mutation: true,
            inputSchema: z.strictObject({
                action: z.enum(['new', 'open', 'select', 'save', 'discard', 'close', 'delete', 'rename']),
                mapId: id.optional(),
                target: documentTarget.nullable().optional(),
                name: z.string().max(256).optional()
            }),
            outputSchema: z.object({
                activeId: z.string(),
                activeTarget: documentTarget.nullable(),
                saved: z.boolean().optional()
            })
        },
        async (input, signal) => {
            signal?.throwIfAborted();
            const activating = ['new', 'open', 'select'].includes(input.action);
            if (activating) {
                if (owner.activeId) {
                    if (!input.target || input.target.mapId !== owner.activeId)
                        rejectAction(
                            'Supply the current activeTarget before switching documents.',
                            'busy',
                            'stale_target'
                        );
                    owner.assertTarget(input.target);
                } else if (input.target)
                    rejectAction(
                        'There is no current editing session. Refresh viewer_drawing_list.',
                        'busy',
                        'stale_target'
                    );
            }
            const target = !activating ? input.target && owner.assertTarget(input.target) : undefined;
            if (!activating && !target)
                rejectAction(
                    'Supply one explicit document target and its revisions.',
                    'invalid_arguments',
                    'document_required'
                );
            let saved: boolean | undefined;
            if (input.action === 'new') {
                owner.requireResolvedSwitch();
                await owner.newDocument(input.name?.trim() || undefined, signal);
            } else if (input.action === 'open' || input.action === 'select') {
                if (!input.mapId)
                    rejectAction(
                        'Supply the document mapId to open.',
                        'invalid_arguments',
                        'document_required'
                    );
                doc(input.mapId);
                owner.requireResolvedSwitch(input.mapId);
                await owner.openTray(input.mapId);
            } else if (input.action === 'save') {
                if (input.name?.trim()) owner.rename(target!, input.name);
                saved = await owner.save(target!);
                if (!saved)
                    rejectAction(
                        target!.storageError || target!.error || 'Drawing was not saved.',
                        'not_available',
                        'save_failed'
                    );
            } else if (input.action === 'discard') {
                if (!(await owner.discardCurrent(input.target!, signal)))
                    rejectAction('Drawing was not discarded.', 'not_available', 'discard_failed');
            } else if (input.action === 'delete') {
                await owner.remove(target!.mapId, false, () => {
                    signal?.throwIfAborted();
                    owner.assertTarget(input.target!);
                });
                if (owner.documents.has(target!.mapId))
                    rejectAction('Drawing was not deleted.', 'not_available', 'delete_failed');
            } else if (input.action === 'rename') {
                if (!input.name?.trim())
                    rejectAction('A name is required.', 'invalid_arguments', 'name_required');
                owner.rename(target!, input.name);
            } else if (input.action === 'close') {
                if (target!.mapId !== owner.activeId)
                    rejectAction(
                        'Only the active document can be closed.',
                        'not_available',
                        'inactive_document'
                    );
                if (owner.needsDecision(target!))
                    rejectAction(
                        'Save or discard changes before closing.',
                        'not_available',
                        'unsaved_document'
                    );
                await owner.releaseWorkspace(target!);
                signal?.throwIfAborted();
            }
            owner.changed.next();
            return {
                activeId: owner.activeId,
                activeTarget: owner.captureTarget() ?? null,
                ...(saved === undefined ? {} : {saved})
            };
        },
        () => {
            const target = owner.captureTarget() ?? null;
            const command = {
                icon: 'draw',
                iconType: 'material',
                color: 'turquoise',
                enabled: true,
                acceptsEmptyInput: true,
                saveToHistory: false
            } as const;
            return [
                {
                    ...command,
                    id: 'drawing:new',
                    name: 'New Drawing',
                    label: 'Draw or measure on the map',
                    input: {action: 'new' as const, target}
                },
                ...Array.from(owner.documents.values(), doc => ({
                    ...command,
                    id: 'drawing:open:' + doc.mapId,
                    name: 'Open Drawing',
                    label: '',
                    bubbles: [{value: doc.name}],
                    input: {action: 'open' as const, mapId: doc.mapId, target}
                }))
            ];
        }
    );
    actions.registerAction(
        {
            name: 'viewer_drawing_history',
            description:
                'Undo/redo one edit in the active, revision-checked document. Switching documents releases previous history.',
            mutation: true,
            inputSchema: z.strictObject({mapId: id, revision, direction: z.enum(['undo', 'redo'])}),
            outputSchema: z.object({revision})
        },
        async (input, signal) => {
            doc(input.mapId);
            await owner.history(input.direction, input.mapId, input.revision, signal);
            return {revision: owner.sources.sources.get(input.mapId)!.summary.revision};
        }
    );
    registerDrawingTransfer(owner, actions);
}
