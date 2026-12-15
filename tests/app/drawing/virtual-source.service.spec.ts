import '@angular/compiler';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {coreLib, uint8ArrayToWasmOrThrow} from '../../../app/integrations/wasm.adapter';
import {Subject} from 'rxjs';
import {DrawingToolsService} from '../../../app/drawing/drawing-tools.service';
import {DrawingHelpersController} from '../../../app/drawing/drawing-helpers.controller';
import type {DrawingTarget} from '../../../app/drawing/drawing.model';
import {DrawingWorkspaceComponent} from '../../../app/drawing/drawing-workspace.component';
import {DrawingTrayComponent} from '../../../app/drawing/drawing-tray.component';
import {type MapViewService, ViewRecalculationReason} from '../../../app/mapview/mapview.service';
import {DrawingRuntime} from '../../../app/drawing/drawing-runtime.adapter';
import {DrawingWorkerClient, DrawingWorkerStoppedError} from '../../../app/drawing/drawing-worker.client';
import {VirtualSourceService} from '../../../app/drawing/virtual-source.service';
import {EMPTY_DRAWING, type DrawingOperation, type DrawingReply} from '../../../app/drawing/drawing.model';
import type {TileSubsetDelivery} from '../../../app/mapdata/filter-subscription.model';
import {EditorService} from '../../../app/editor/editor.service';
import {DrawingDocumentsService} from '../../../app/drawing/drawing-documents.service';
import {DrawingStorageService} from '../../../app/drawing/drawing-storage.service';
import {stateOwners, testPersistence} from '../../support/state-owners';

const geo = (text: string) => coreLib.drawingCoordinatesToGeoJson(text);

const disposers: Array<() => void> = [];
afterEach(() => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
    vi.restoreAllMocks();
    for (const key of Object.keys(localStorage))
        if (key.startsWith('drawingDocumentData:') || key.startsWith('drawingCollectionData:'))
            localStorage.removeItem(key);
});

/** Exercise real WASM documents and parser, substituting only the asynchronous Worker transport. */
function fixture() {
    const runtimes = [new DrawingRuntime(), new DrawingRuntime()];
    const owners = new Map<string, number>();
    const run = (operation: DrawingOperation) => {
        if (operation.type === 'create') owners.set(operation.mapId, operation.transient ? 1 : 0);
        return runtimes['mapId' in operation ? (owners.get(operation.mapId) ?? 0) : 0].execute(operation);
    };
    const request = vi
        .spyOn(DrawingWorkerClient.prototype, 'request')
        .mockImplementation(async operation => run(operation));
    const parser = new coreLib.TileLayerParser();
    const maps = {
        tileLayerParser: parser,
        registerVirtualSource: vi.fn((metadata, schema, dictionary) => {
            uint8ArrayToWasmOrThrow(bytes => parser.installMapSchema(bytes, schema.schemaId), schema.bytes);
            uint8ArrayToWasmOrThrow(
                bytes => parser.applyDataSourceChanges(bytes),
                new TextEncoder().encode(JSON.stringify({removedMapIds: [], addedSources: [metadata]}))
            );
            uint8ArrayToWasmOrThrow(bytes => parser.addFieldDict(bytes), dictionary);
        }),
        installVirtualDictionary: vi.fn((_mapId, dictionary) =>
            uint8ArrayToWasmOrThrow(bytes => parser.addFieldDict(bytes), dictionary)
        ),
        removeVirtualSource: vi.fn(mapId =>
            uint8ArrayToWasmOrThrow(
                bytes => parser.applyDataSourceChanges(bytes),
                new TextEncoder().encode(JSON.stringify({removedMapIds: [mapId], addedSources: []}))
            )
        ),
        renameVirtualSource: vi.fn(),
        revealVirtualSource: vi.fn()
    };
    const service = new VirtualSourceService(maps as never);
    disposers.push(() => {
        service.ngOnDestroy();
        for (const runtime of runtimes) runtime.destroy();
        parser.delete();
    });
    return {
        service,
        maps,
        parser,
        request,
        run,
        crash: (preview = false) => {
            const index = preview ? 1 : 0;
            runtimes[index].destroy();
            runtimes[index] = new DrawingRuntime();
        }
    };
}

const definition = {
    mapId: 'drawing-test',
    layerId: 'Drawing',
    channels: [
        {
            channelId: 'points',
            scope: 'feature' as const,
            rewrite: false,
            featureTypes: [],
            featureFields: ['attributes.drawing.description'],
            entryFields: [],
            geometryTypes: 1
        }
    ]
};
const coverage = {partitions: [{kind: 'object' as const, id: '0'}]};

describe('Virtual source acquisition', () => {
    it('delivers real local filter bytes and exact snapshots, then retains removed ownership as a tombstone', async () => {
        const {service, parser} = fixture();
        await service.create('drawing-test', geo('0 0 "café"\n1 1 other\n'), 'example.txt');
        const deliveries: TileSubsetDelivery[] = [];
        service.subscribe(definition, coverage, {
            onTile: tile => {
                deliveries.push(tile);
                return {status: 'accepted', valueVersion: deliveries.length};
            }
        });
        await vi.waitFor(() => expect(deliveries).toHaveLength(1));
        const tile = uint8ArrayToWasmOrThrow(bytes => parser.readTileSubsetLayer(bytes), deliveries[0].blob);
        expect(tile.numEntries()).toBe(2);
        tile.delete();
        const row = (await service.rows('drawing-test', 0, 1))[0];
        const target = {mapTileKey: deliveries[0].mapTileKey, featureId: row.featureId};
        const features = await service.loadFeatures([target]);
        expect(features).toHaveLength(1);
        expect(features[0].featureTile.hasIncomingRelations(target.featureId)).toBe(false);
        await expect(
            features[0].featureTile.loadIncoming(target.featureId, new AbortController().signal)
        ).rejects.toThrow('local drawings');
        await service.remove('drawing-test');
        expect(service.ownsKey(target.mapTileKey)).toBe(true);
        expect(await service.loadFeatures([target])).toEqual([]);
    });

    it('ignores a released subscription reply and does not block the preview lane behind imports', async () => {
        const {service, request, run} = fixture();
        await service.create('drawing-test', geo('0 0 point\n'), 'example.txt');
        let finish!: (reply: DrawingReply) => void;
        request.mockImplementationOnce(
            operation =>
                new Promise(resolve => {
                    finish = () => resolve(run(operation));
                })
        );
        const onTile = vi.fn(() => ({status: 'accepted' as const, valueVersion: 1}));
        const ref = service.subscribe(definition, coverage, {onTile});
        await Promise.resolve();
        await service.create('drawing-preview', EMPTY_DRAWING, 'Preview', true);
        await service.change({
            type: 'tool',
            mapId: 'drawing-preview',
            text: '{"points":[[0,0],[1,0]]}',
            preview: true
        });
        expect(service.sources.has('drawing-preview')).toBe(true);
        ref.release();
        finish({});
        await Promise.resolve();
        await Promise.resolve();
        expect(onTile).not.toHaveBeenCalled();
    });

    it('restores accepted sources after a lost worker heap before retrying source replacement', async () => {
        const {service, maps, request, crash} = fixture();
        await service.create('drawing-test', geo('1 1 retired\n0 0 old\n'), 'example.txt');
        await service.change({type: 'replace', mapId: 'drawing-test', text: geo('0 0 old\n')});
        const recovered = vi.fn();
        service.recovered.subscribe(recovered);
        request.mockImplementationOnce(async () => {
            crash();
            throw new DrawingWorkerStoppedError('crashed');
        });
        await service.change({type: 'replace', mapId: 'drawing-test', text: geo('0 0 new\n')});
        expect(maps.removeVirtualSource).toHaveBeenCalledWith('drawing-test', true);
        expect(recovered).toHaveBeenCalledWith('drawing-test');
        expect((await service.rows('drawing-test', 0, 1))[0].description).toBe('new');
        expect((await service.rows('drawing-test', 0, 1))[0].id).toBe('2');
        await service.change({
            type: 'append',
            mapId: 'drawing-test',
            longitude: 2,
            latitude: 2,
            description: 'next'
        });
        expect((await service.rows('drawing-test', 0, 2))[1].id).toBe('3');
    });
});

describe('Drawing editor transactions', () => {
    it('retains invalid source separately, restores geometry on discard, and leaves failed saves dirty', async () => {
        const {service, maps} = fixture();
        const persistence = testPersistence(),
            owners = stateOwners(persistence),
            editors = new EditorService();
        const docs = new DrawingDocumentsService(
            service,
            editors,
            {open: vi.fn()} as never,
            {} as never,
            owners.viewSettings
        );
        disposers.push(() => {
            docs.ngOnDestroy();
            persistence.ngOnDestroy();
        });
        await docs.create('geojson', 'input.geojson', geo('0 0 original\n'), true);
        const doc = [...docs.documents.values()][0];
        editors.updateSessionSource(doc.sessionId, 'invalid draft');
        await docs.validate(doc);
        expect(doc.error).not.toBe('');
        expect(service.sources.get(doc.mapId)?.text).toBe(geo('0 0 original\n'));
        expect(docs.dirty(doc)).toBe(true);
        expect(await docs.discard(doc)).toBe(true);
        expect(docs.dirty(doc)).toBe(false);
        editors.updateSessionSource(doc.sessionId, geo('1 1 revised\n'));
        await docs.validate(doc);
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Storage full', 'QuotaExceededError');
        });
        expect(await docs.save(doc)).toBe(false);
        expect(docs.dirty(doc)).toBe(true);
        expect(doc.saving).toBe(false);
        expect(doc.storageError).toContain('Storage full');
        write.mockRestore();
        const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        expect(await docs.save(doc)).toBe(true);
        expect(download).not.toHaveBeenCalled();
        expect(docs.dirty(doc)).toBe(false);
        const stored = new DrawingStorageService().load().documents[0];
        expect(stored.baseline ?? stored.source).toBe(doc.draft);
        editors.updateSessionSource(doc.sessionId, geo('2 2 exported draft\n'));
        await docs.validate(doc);
        await docs.exportFile(doc);
        expect(download).toHaveBeenCalledOnce();
        expect(docs.dirty(doc)).toBe(true);
    });
});

/** A fresh document owner models a page reload; the browser storage remains shared. */
async function saveAndSwitch<T>(docs: DrawingDocumentsService, pending: Promise<T>): Promise<T> {
    await vi.waitFor(() => expect(docs.closeDialog).toBe(true));
    if (!(await docs.saveWorkspace())) {
        expect(docs.saveDialog).toBe(true);
        docs.saveName ||= 'Named drawing';
        expect(await docs.confirmSave()).toBe(true);
    }
    return pending;
}

function documentFixture() {
    const {service, maps} = fixture();
    const persistence = testPersistence(),
        owners = stateOwners(persistence),
        editors = new EditorService();
    owners.viewSettings.mode2dState.next(0, true);
    const workspace = {
        open: vi.fn(),
        entries: [] as Array<{descriptor: {target: string; kind?: string}}>,
        requestClose: vi.fn(),
        closeDocument: vi.fn().mockResolvedValue(true)
    };
    const docs = new DrawingDocumentsService(
        service,
        editors,
        workspace as never,
        {} as never,
        owners.viewSettings
    );
    disposers.push(() => {
        docs.ngOnDestroy();
        persistence.ngOnDestroy();
    });
    return {docs, editors, service, workspace, owners, persistence, maps};
}

/** A supported full export with real native geometry, including the former generated surface cache. */
function expandedDrawing(name = 'Survey'): string {
    const authoring = {
        version: 2,
        kind: 'polygon',
        points: [
            [0, 0, 10],
            [0.01, 0, 30],
            [0, 0.01, 50]
        ],
        measurements: {area: true}
    };
    const shape = JSON.parse(coreLib.drawingEvaluate(JSON.stringify({authoring})));
    return JSON.stringify({
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                geometry: shape.geometry,
                properties: {name, color: '#20a6d2'},
                'erdblick:object': 'survey-object',
                'erdblick:drawing': shape.authoring
            }
        ]
    });
}

describe('Compact drawing persistence and export', () => {
    it('keeps source, history and saves compact while sharing a read-only complete export', async () => {
        const f = documentFixture(),
            doc = await f.docs.create('geojson', 'Survey', expandedDrawing(), true);
        const original = doc.draft,
            baseline = doc.baseline,
            target = f.docs.captureTarget(doc.mapId);
        expect(original.length).toBeLessThan(1024);
        expect(JSON.parse(original).features[0].geometry).toBeNull();
        expect(JSON.parse(original).features[0]['erdblick:drawing'].surface).toBeUndefined();
        const worker = vi.mocked(DrawingWorkerClient.prototype.request);
        const before = worker.mock.calls.filter(([op]) => op.type === 'export').length;
        const [full, repeated] = await Promise.all([
            f.docs.exportSource(doc, true),
            f.docs.exportSource(doc, true)
        ]);
        expect(full).toBe(repeated);
        expect(worker.mock.calls.filter(([op]) => op.type === 'export')).toHaveLength(before + 1);
        expect(JSON.parse(full).features[0].geometry.type).toBe('Polygon');
        expect(JSON.parse(full).features[0]['erdblick:drawing'].surface).toBeUndefined();
        expect(doc.draft).toBe(original);
        expect(doc.baseline).toBe(baseline);
        expect(f.docs.captureTarget(doc.mapId)).toEqual(target);
        expect(f.docs.dirty(doc)).toBe(false);
        expect(f.docs.canHistory('undo')).toBe(false);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0],
            metrics = (await f.service.object(doc.mapId, row.id)).metrics;
        await f.docs.objectEdit(doc, [{type: 'set', id: row.id, path: '/properties/name', value: 'Renamed'}]);
        await f.docs.exportSource(doc, true);
        expect(worker.mock.calls.filter(([op]) => op.type === 'export')).toHaveLength(before + 2);
        await f.docs.history('undo');
        expect(doc.draft).toBe(original);
        await f.docs.history('redo');
        expect(JSON.parse(doc.draft).features[0].properties.name).toBe('Renamed');
        expect(JSON.parse(doc.draft).features[0].geometry).toBeNull();
        expect(await f.docs.save(doc)).toBe(true);
        const stored = JSON.parse(localStorage.getItem('drawingDocumentData:' + doc.mapId)!);
        expect(stored.source).toBe(doc.draft);
        expect(stored.draft).toBeUndefined();
        expect(stored.baseline).toBeUndefined();
        const reopened = await f.docs.create('geojson', 'Reopened', full, true, {openEditor: false});
        expect(JSON.parse(reopened.draft).features[0].geometry).toBeNull();
        const reopenedRow = (await f.service.rows(reopened.mapId, 0, 1))[0];
        expect((await f.service.object(reopened.mapId, reopenedRow.id)).metrics).toEqual(metrics);
        await f.docs.objectEdit(doc, [{type: 'convert', id: row.id}]);
        expect(JSON.parse(doc.draft).features[0].geometry.type).toBe('Polygon');
        await f.docs.history('undo');
        expect(JSON.parse(doc.draft).features[0].geometry).toBeNull();
    });

    it.each(['clean', 'dirty', 'invalid'])(
        'normalizes %s recovery and its baseline before attaching history',
        async state => {
            const mapId = 'drawing-' + crypto.randomUUID(),
                storage = new DrawingStorageService();
            const full = expandedDrawing(),
                draft =
                    state === 'invalid'
                        ? '{"unfinished":'
                        : state === 'dirty'
                          ? expandedDrawing('Edited')
                          : undefined;
            storage.save({
                schemaVersion: 3,
                mapId,
                name: 'Recovery',
                saved: true,
                source: full,
                ...(draft === undefined ? {} : {draft, baseline: full})
            });
            const f = documentFixture();
            await f.docs.restore();
            const doc = f.docs.documents.get(mapId)!;
            expect(doc).toBeDefined();
            expect(doc.baseline.length).toBeLessThan(1024);
            expect(f.docs.dirty(doc)).toBe(state !== 'clean');
            expect(f.docs.canHistory('undo')).toBe(false);
            const record = JSON.parse(localStorage.getItem('drawingDocumentData:' + mapId)!);
            expect(JSON.parse(record.source).features[0].geometry).toBeNull();
            expect(record.baseline?.length ?? 0).toBeLessThan(1024);
            if (state === 'invalid') {
                expect(doc.draft).toBe(draft);
                expect(record.draft).toBe(draft);
                expect(doc.error).not.toBe('');
            } else {
                expect(doc.draft.length).toBeLessThan(1024);
                expect(doc.error).toBe('');
            }
        }
    );

    it('exports the chosen map without switching the drawing under edit', async () => {
        const f = documentFixture();
        const survey = await f.docs.create('geojson', 'Survey', expandedDrawing(), true);
        const active = await f.docs.create('geojson', 'Site', expandedDrawing(), true);
        const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        const exportSource = vi.spyOn(f.service, 'exportSource');
        f.docs.beginExport(survey);
        expect(f.docs.exportName).toBe('Survey.geojson');
        await f.docs.confirmExport();
        expect(exportSource).toHaveBeenCalledWith(survey.mapId, false);
        expect(download).toHaveBeenCalledOnce();
        expect(f.docs.activeId).toBe(active.mapId);
    });

    it('resets the export option, rejects stale targets and suppresses cancelled downloads', async () => {
        const f = documentFixture(),
            doc = await f.docs.create('geojson', 'Survey', expandedDrawing(), true);
        const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        f.docs.beginExport(doc);
        expect(f.docs.exportCompleteGeometry).toBe(false);
        f.docs.exportCompleteGeometry = true;
        let finish!: (value: string) => void;
        const exported = vi.spyOn(f.service, 'exportSource').mockImplementation(
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );
        const pending = f.docs.confirmExport();
        await vi.waitFor(() => expect(exported).toHaveBeenCalledOnce());
        f.docs.cancelExport();
        finish(expandedDrawing());
        await pending;
        expect(download).not.toHaveBeenCalled();
        expect(doc.saving).toBe(false);
        expect(f.docs.dirty(doc)).toBe(false);
        exported.mockRestore();
        f.docs.beginExport(doc);
        expect(f.docs.exportCompleteGeometry).toBe(false);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.docs.objectEdit(doc, [{type: 'set', id: row.id, path: '/properties/name', value: 'Changed'}]);
        const notify = vi.spyOn(f.docs, 'notify');
        await f.docs.confirmExport();
        expect(download).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledWith('export', expect.stringContaining('Stale document'));
        f.docs.cancelExport();
        f.docs.beginExport(doc);
        f.docs.exportCompleteGeometry = true;
        const failure = vi
            .spyOn(f.service, 'exportSource')
            .mockRejectedValueOnce(new Error('Complete geometry exceeds export limits'));
        await f.docs.confirmExport();
        expect(f.docs.exportTarget).toBeDefined();
        expect(download).not.toHaveBeenCalled();
        failure.mockRestore();
        f.docs.exportCompleteGeometry = false;
        await f.docs.confirmExport();
        expect(download).toHaveBeenCalledOnce();
        expect(f.docs.exportTarget).toBeUndefined();
        expect(f.docs.dirty(doc)).toBe(true);
    });
});

describe('Drawing usability follow-up', () => {
    it('does not turn retained placement controls into a cursor tail while editing helpers', async () => {
        const f = toolFixture();
        await f.tools.newDocument();
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!,
            id = (await f.service.rows(doc.mapId, 0, 1))[0].id;
        await f.tools.editTarget(doc.mapId, id);
        const preview = vi.spyOn(f.service, 'updatePreview');
        f.input.move(f.view, [0.002, 0.002]);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        expect(preview.mock.calls.some(([, text]) => JSON.parse(text).visible)).toBe(false);
        expect([...f.service.sources.values()].find(source => source.preview)?.summary.rowCount ?? 0).toBe(0);
        expect(f.tools.active).toBe(true);
        expect(f.tools.mode).toBe('select');
    });
    it('undoes a finished object to zero controls and redoes it without retaining a deleted selection', async () => {
        const f = toolFixture();
        await f.tools.newDocument();
        await f.tools.configureMeasurements({enabled: true});
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        f.input.click(f.view, [0.001, 0.001]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!,
            notify = vi.spyOn(f.docs, 'notify');
        for (let count = 2; count >= 0; --count) {
            await f.docs.history('undo');
            expect(f.tools.points).toHaveLength(count);
            expect(f.tools.active).toBe(false);
            if (count < 2) expect(f.docs.selection.primary).toBeUndefined();
        }
        for (let count = 1; count <= 3; ++count) {
            await f.docs.history('redo');
            expect(f.tools.points).toHaveLength(count);
        }
        expect(await f.service.rows(doc.mapId, 0, 10)).toHaveLength(1);
        expect(notify.mock.calls.some(([, message]) => String(message).includes('no longer exists'))).toBe(false);
    });
    it('saves before starting an independent hidden drawing and retains measurement defaults', async () => {
        const f = toolFixture();
        await f.tools.newDrawing('polyline');
        await f.tools.configureMeasurements({enabled: true});
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const first = f.docs.activeDocument!,
            source = first.draft,
            defaults = structuredClone(f.owners.drawing.measurementPreferences.value);
        await saveAndSwitch(f.docs, f.tools.newDocument());
        const second = f.docs.activeDocument!;
        expect(second.mapId).not.toBe(first.mapId);
        expect(first.saved).toBe(true);
        expect(first.draft).toBe(source);
        expect(f.editors.hasSession(first.sessionId)).toBe(false);
        expect(f.editors.hasSession(second.sessionId)).toBe(true);
        expect(second.implicit).toBe(true);
        expect(second.saved).toBe(false);
        expect(f.service.sources.get(second.mapId)!.hidden).toBe(true);
        expect(f.tools.points).toEqual([]);
        expect(f.tools.active).toBe(true);
        expect(f.owners.drawing.measurementPreferences.value).toEqual(defaults);
        f.input.click(f.view, [2, 2]);
        f.input.click(f.view, [3, 3]);
        await f.tools.pause();
        expect(await f.service.rows(first.mapId, 0, 10)).toHaveLength(1);
        expect(await f.service.rows(second.mapId, 0, 10)).toHaveLength(1);
        expect(first.draft).toBe(source);
    });
    it('reports drawing failures as errors and keeps explicit guidance as warnings', () => {
        const f = toolFixture();
        const info = {showError: vi.fn(), showWarning: vi.fn()};
        Object.assign(f.docs, {info});
        f.docs.notify('save', new Error('Save failed.'));
        f.docs.notify('save', 'Error: Save failed.');
        expect(info.showError).toHaveBeenCalledExactlyOnceWith('Save failed.', expect.objectContaining({scope: 'drawing:save'}));
        expect(info.showWarning).not.toHaveBeenCalled();
        f.docs.notify('guide', 'Place a second point.', 'warning');
        expect(info.showWarning).toHaveBeenCalledOnce();
    });
    it.each(['close', 'switch'])('drops an incomplete first object on %s', async action => {
        const f = toolFixture();
        await f.tools.newDrawing('polyline');
        f.input.click(f.view, [0, 0]);
        await f.tools.pause();
        const before = f.docs.activeId;
        if (action === 'close') await f.tools.close();
        else await f.tools.newDocument();
        expect(f.docs.documents.has(before)).toBe(false);
        expect(f.service.sources.has(before)).toBe(false);
        expect(localStorage.getItem('drawingDocumentData:' + before)).toBeNull();
        expect(f.docs.documents.size).toBe(action === 'close' ? 0 : 1);
        expect(f.tools.points).toHaveLength(0);
        expect(f.docs.dialog).toBeUndefined();
    });
    it('cancels a switch without publishing the draft or leaving a new candidate', async () => {
        const f = toolFixture();
        await f.tools.newDrawing('polyline');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const previous = f.docs.activeDocument!;
        const switching = f.tools.newDocument();
        await vi.waitFor(() => expect(f.docs.closeDialog).toBe(true));
        f.docs.cancelSave();
        await switching;
        expect(f.docs.activeDocument).toBe(previous);
        expect(previous.saved).toBe(false);
        expect(f.docs.documents.size).toBe(1);
        expect(f.tools.points).toHaveLength(2);
    });
    it('edits a tray name and measurement visibility independently through shared history', async () => {
        const f = toolFixture();
        const feature = {
            type: 'Feature',
            properties: {description: 'Original description'},
            geometry: {
                type: 'LineString',
                coordinates: [
                    [0, 0],
                    [0.01, 0]
                ]
            }
        };
        const doc = await f.docs.create(
            'geojson',
            'Imported',
            JSON.stringify({type: 'FeatureCollection', features: [feature, feature]})
        );
        const rows = await f.service.rows(doc.mapId, 0, 2),
            defaults = structuredClone(f.owners.drawing.measurementPreferences.value);
        const tray = new DrawingTrayComponent(f.docs, f.tools, {
            markForCheck: vi.fn(),
            detectChanges: vi.fn()
        } as never);
        disposers.push(() => tray.ngOnDestroy());
        const item = {key: 'row', index: 0, mapId: doc.mapId, name: doc.name, row: rows[0]};
        await tray.rename(item);
        tray.renaming!.value = 'Renamed';
        await tray.commitName();
        expect((await f.service.rows(doc.mapId, 0, 1))[0].description).toBe('Renamed');
        expect(JSON.parse(doc.draft).features[0].properties).toMatchObject({
            name: 'Renamed',
            description: 'Original description'
        });
        await tray.toggleMeasurements(item);
        expect((await f.service.rows(doc.mapId, 0, 2)).map(row => tray.measurementsShown(row))).toEqual([
            true,
            false
        ]);
        expect(f.owners.drawing.measurementPreferences.value).toEqual(defaults);
        expect(JSON.parse(doc.draft).features[0].geometry).toEqual({
            ...feature.geometry,
            coordinates: [
                [0, 0, 0],
                [0.01, 0, 0]
            ]
        });
        await f.docs.history('undo');
        expect(tray.measurementsShown((await f.service.rows(doc.mapId, 0, 1))[0])).toBe(false);
        await f.docs.history('undo');
        expect(JSON.parse(doc.draft).features[0].properties.name).toBeUndefined();
        await f.docs.history('redo');
        expect(JSON.parse(doc.draft).features[0].properties.name).toBe('Renamed');
        await tray.rename({...item, row: (await f.service.rows(doc.mapId, 0, 1))[0]});
        tray.renaming!.value = 'Stale name';
        await f.docs.objectEdit(doc, [
            {type: 'set', id: rows[0].id, path: '/properties/name', value: 'Newer name'}
        ]);
        await tray.commitName();
        expect(tray.renaming?.value).toBe('Stale name');
        expect(JSON.parse(doc.draft).features[0].properties.name).toBe('Newer name');
    });
    it('routes paused drawing shortcuts and body fallback while respecting editors, menus and other views', async () => {
        const f = toolFixture();
        await f.tools.newDrawing('polyline');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const shell = new DrawingWorkspaceComponent(f.docs, f.tools, f.owners.viewSettings, {
            markForCheck: vi.fn()
        } as never);
        disposers.push(() => shell.ngOnDestroy());
        const history = vi.spyOn(f.docs, 'history').mockResolvedValue();
        const key = (target: HTMLElement, key = 'z', extra: KeyboardEventInit = {}) => {
            const event = new KeyboardEvent('keydown', {key, ctrlKey: true, cancelable: true, ...extra});
            Object.defineProperty(event, 'target', {value: target});
            shell.key(event);
            return event;
        };
        const canvas = document.createElement('canvas');
        expect(key(canvas).defaultPrevented).toBe(true);
        expect(history).toHaveBeenLastCalledWith('undo');
        const focus = new Event('focusin');
        Object.defineProperty(focus, 'target', {value: canvas});
        shell.trackHistoryFocus(focus);
        expect(key(document.body, 'y').defaultPrevented).toBe(true);
        expect(history).toHaveBeenLastCalledWith('redo');
        expect(key(canvas, 'Z', {shiftKey: true}).defaultPrevented).toBe(true);
        expect(history).toHaveBeenLastCalledWith('redo');
        for (const target of [
            document.createElement('input'),
            Object.assign(document.createElement('div'), {className: 'cm-editor'})
        ])
            expect(key(target).defaultPrevented).toBe(false);
        const menu = document.createElement('div');
        menu.setAttribute('role', 'menu');
        expect(key(menu).defaultPrevented).toBe(false);
        expect(key(canvas, 'z', {isComposing: true}).defaultPrevented).toBe(false);
        vi.spyOn(f.owners.viewSettings, 'viewIdAt').mockReturnValue('another-view');
        expect(key(canvas).defaultPrevented).toBe(false);
        expect(history).toHaveBeenCalledTimes(3);
    });
});

/** Real document/geometry owners with a minimal view boundary for input lifetime tests. */
function toolFixture() {
    const f = documentFixture();
    const views = {
        drawingChanged: new Subject(),
        drawingViewGeometry: new Map(),
        drawingViewBounds: new Map(),
        viewStateChanged: new Subject(),
        moveToRectangleTopic: new Subject(),
        setMapLayerVisibility: vi.fn()
    } as unknown as MapViewService;
    const tools = new DrawingToolsService(f.owners.drawing, f.service, f.docs, views, f.owners.viewSettings);
    disposers.push(() => tools.ngOnDestroy());
    return {...f, tools, views, input: views.drawingInput!, view: f.owners.viewSettings.viewIdAt(0)};
}

describe('Drawing input ownership and implicit sources', () => {
    it('does not rebuild idle drawing controls and layers when only the camera moves', () => {
        const {tools, views, owners} = toolFixture();
        const controls = vi.fn(), layers = vi.fn();
        tools.changed.subscribe(controls);
        views.drawingChanged.subscribe(layers);
        const pan = () => views.viewStateChanged.next(ViewRecalculationReason.Viewport);
        pan();
        pan();
        expect(controls).not.toHaveBeenCalled();
        expect(layers).not.toHaveBeenCalled();

        owners.viewSettings.mode2dState.next(0, tools.space !== '2d');
        pan();
        expect(controls).toHaveBeenCalled();
        expect(layers).toHaveBeenCalled();
        controls.mockClear();
        pan();
        expect(controls).not.toHaveBeenCalled();

        tools.annotationPrompt = true;
        pan();
        expect(controls).toHaveBeenCalled();
    });

    it.each(['polyline', 'polygon'] as const)(
        'undoes each rapid %s vertex across the minimum geometry threshold and continues after redo',
        async mode => {
            const f = toolFixture();
            await f.tools.select(mode);
            f.input.click(f.view, [0, 0]);
            f.input.click(f.view, [0.001, 0]);
            f.input.click(f.view, [0.001, 0.001]);
            await vi.waitFor(() => expect(f.tools.pendingUpdates).toBe(false));
            const doc = f.docs.activeDocument!,
                identity = JSON.parse(doc.draft).features[0]['erdblick:object'];
            for (let count = 2; count >= 0; --count) {
                await f.docs.history('undo');
                expect(f.tools.points).toHaveLength(count);
                expect(f.tools.active).toBe(true);
                expect((await f.service.rows(doc.mapId, 0, 10)).length).toBe(
                    count >= (mode === 'polygon' ? 3 : 2) ? 1 : 0
                );
            }
            for (let count = 1; count <= 3; ++count) {
                await f.docs.history('redo');
                expect(f.tools.points).toHaveLength(count);
            }
            expect(JSON.parse(doc.draft).features[0]['erdblick:object']).toBe(identity);
            f.input.click(f.view, [0, 0.001]);
            await f.tools.pause();
            expect(JSON.parse(doc.draft).features[0]['erdblick:object']).toBe(identity);
            expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].points).toHaveLength(4);
            await f.tools.editTarget(doc.mapId, (await f.service.rows(doc.mapId, 0, 1))[0].id);
            await f.docs.history('undo');
            expect(f.tools.mode).toBe('select');
            expect(f.tools.editing).toBeDefined();
            expect(f.tools.active).toBe(true);
            expect(f.tools.editing!.object.feature['erdblick:drawing']!.points).toHaveLength(3);
        }
    );
    it('disables the strip immediately during File → New and coalesces repeated requests', async () => {
        const f = toolFixture();
        const states: boolean[] = [];
        const updates = f.tools.changed.subscribe(() => states.push(f.tools.preparing));
        const first = f.tools.newDocument();
        expect(states).toContain(true);
        expect(f.tools.newDocument()).toBe(first);
        await first;
        expect(states.at(-1)).toBe(false);
        expect(f.docs.documents.size).toBe(1);
        await f.tools.select('point', true);
        expect(f.tools.mode).toBe('point');
        expect(f.tools.active).toBe(true);
        updates.unsubscribe();
    });

    it('closes targetless Select, workspace-only activations and unfinished annotations', async () => {
        const f = toolFixture();
        await f.tools.select('select');
        expect(f.docs.activeId).toBe('');
        expect(f.tools.workspaceOpen).toBe(true);
        await f.tools.close();
        expect(f.tools.workspaceOpen).toBe(false);
        await f.docs.newDocument();
        expect(f.tools.workspaceOpen).toBe(true);
        await f.docs.releaseWorkspace();
        expect(f.tools.workspaceOpen).toBe(false);
        await f.tools.select('annotation');
        f.input.click(f.view, [1, 2]);
        expect(f.tools.annotationPrompt).toBe(true);
        f.tools.annotation = 'unsent';
        await f.tools.close();
        f.tools.completeAnnotation('late');
        expect(f.tools.annotationPrompt).toBe(false);
        expect(f.tools.annotation).toBe('');
        expect(f.docs.documents.size).toBe(0);
        expect(f.tools.workspaceOpen).toBe(false);
    });

    it('keeps the tray header across tool changes and leaves clean saved sources idle on reload', async () => {
        const f = toolFixture();
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.tools]);
        await f.tools.select('point');
        const doc = f.docs.activeDocument!;
        f.input.click(f.view, [1, 2]);
        await f.tools.pause();
        await registry.execute('viewer_drawing_presentation', {action: 'collapse'});
        await f.tools.select('polygon');
        expect(() => registry.execute('viewer_drawing_presentation', {action: 'hide'})).toThrow(/action schema/);
        expect(await registry.execute('viewer_drawing_state', {})).toMatchObject({
            visible: true, trayVisible: true, trayCollapsed: true
        });
        expect(await f.docs.save(doc)).toBe(true);
        const restored = toolFixture();
        await restored.docs.restore();
        expect(restored.docs.activeId).toBe('');
        expect(restored.tools.workspaceOpen).toBe(false);
        const before = restored.docs.captureTarget(doc.mapId);
        await restored.tools.select('point');
        restored.input.click(restored.view, [2, 3]);
        await restored.tools.pause();
        expect(restored.docs.activeId).not.toBe(doc.mapId);
        expect(restored.docs.captureTarget(doc.mapId)).toEqual(before);
        expect(restored.docs.documents.get(doc.mapId)!.draft).toEqual(doc.draft);
    });

    it('retains the pending shape if clearing its recovery entry fails', async () => {
        const f = toolFixture();
        await f.tools.select('polyline');
        f.input.click(f.view, [1, 2]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!;
        const pending = doc.pendingObject;
        expect(pending?.mode).toBe('polyline');
        const choice = f.tools.select('polygon', true);
        await vi.waitFor(() => expect(f.tools.toolChoice).toBeDefined());
        vi.spyOn(f.docs, 'persist').mockReturnValueOnce(false);
        f.tools.toolChoice!.resolve('discard');
        await choice;
        expect(doc.pendingObject).toEqual(pending);
        expect(f.tools.points).toEqual([[1, 2, 0]]);
        expect(f.tools.mode).toBe('polyline');
    });

    it.each(['resume', 'cancel', 'discard'] as const)('handles %s for a recovered tool conflict without losing features', async answer => {
        const f = toolFixture();
        await f.tools.select('point');
        f.input.click(f.view, [0, 0]);
        await f.tools.pause();
        await f.tools.select('distance');
        f.input.click(f.view, [1, 2]);
        await f.tools.pause();
        f.docs.flushPersistence();
        const restored = toolFixture();
        await restored.docs.restore();
        const doc = restored.docs.activeDocument!;
        expect(doc.pendingObject?.mode).toBe('distance');
        const accepted = doc.draft;
        await expect(restored.tools.select('polygon')).rejects.toMatchObject({message: expect.stringContaining('unfinished')});
        expect(restored.tools.toolChoice).toBeUndefined();
        const choice = restored.tools.select('polygon', true);
        await vi.waitFor(() => expect(restored.tools.toolChoice?.previous).toBe('Polyline'));
        restored.tools.toolChoice!.resolve(answer);
        await choice;
        expect(doc.draft).toBe(accepted);
        expect(JSON.parse(accepted).features).toHaveLength(1);
        expect(restored.tools.active).toBe(answer !== 'cancel');
        expect(restored.tools.points).toHaveLength(answer === 'resume' ? 1 : 0);
        expect(!!doc.pendingObject).toBe(answer !== 'discard');
        if (answer === 'discard') {
            expect(restored.tools.mode).toBe('polygon');
            restored.input.click(restored.view, [5, 6]);
            await restored.tools.pause();
            expect(restored.tools.points).toEqual([[5, 6, 0]]);
        }
    });

    it('returns to the recovered pending vertex after undoing the first accepted segment', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [1, 2]);
        await f.tools.pause();
        f.docs.flushPersistence();
        const second = toolFixture();
        await second.docs.restore();
        second.tools.start();
        await vi.waitFor(() => expect(second.tools.points).toHaveLength(1));
        second.input.click(second.view, [1.001, 2]);
        await vi.waitFor(() => expect(second.tools.pendingUpdates).toBe(false));
        await second.docs.history('undo');
        expect(second.tools.points).toEqual([[1, 2, 0]]);
        expect(await second.service.rows(second.docs.activeId, 0, 1)).toHaveLength(0);
        await second.docs.history('redo');
        expect(second.tools.points).toHaveLength(2);
    });
    it('rejects MCP New with unsaved geometry without opening a dialog or creating a draft', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [1, 2]);
        f.input.click(f.view, [1.01, 2]);
        await f.tools.pause();
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.docs]);
        const target = f.docs.captureTarget()!;
        await expect(registry.execute('viewer_drawing_workspace', {action: 'new', target})).rejects.toThrow();
        expect(f.docs.activeId).toBe(target.mapId);
        expect(f.docs.documents.size).toBe(1);
        expect(new DrawingStorageService().load().documents).toHaveLength(1);
        expect(f.tools.points).toHaveLength(2);
        expect(f.docs.dialog).toBeUndefined();
    });
    it('drains history before switching documents and releases the old controls and session', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        for (const p of [
            [0, 0],
            [0.001, 0],
            [0.001, 0.001]
        ] as [number, number][])
            f.input.click(f.view, p);
        await f.tools.pause();
        const previous = f.docs.activeDocument!,
            next = await f.docs.create('geojson', 'Other', geo('1 2 Other'), true, {openEditor: false});
        const change = f.service.change.bind(f.service);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const pending = vi.spyOn(f.service, 'change').mockImplementationOnce(async (...args) => {
            await gate;
            return change(...args);
        });
        const undo = f.docs.history('undo');
        await vi.waitFor(() => expect(pending).toHaveBeenCalled());
        const open = f.docs.openTray(next.mapId);
        expect(f.docs.activeId).toBe(previous.mapId);
        release();
        await Promise.all([undo, saveAndSwitch(f.docs, open)]);
        expect(f.docs.activeId).toBe(next.mapId);
        expect(f.editors.hasSession(previous.sessionId)).toBe(false);
        expect(f.tools.points).toEqual([]);
        expect(f.tools.active).toBe(false);
        expect(JSON.parse(previous.draft).features[0]['erdblick:drawing'].points).toHaveLength(2);
        expect(f.docs.dirty(previous)).toBe(false);
    });
    it('keeps only one editor session during repeated document switches', async () => {
        const f = documentFixture();
        const ids: string[] = [];
        for (let i = 0; i < 16; ++i) {
            const doc = await f.docs.create('geojson', `Drawing ${i}`, geo(`${i} 0 Object`), true);
            ids.push(doc.mapId);
        }
        for (const id of ids.reverse()) {
            await f.docs.openTray(id);
            expect(ids.filter(candidate => f.editors.hasSession(candidate))).toEqual([id]);
            expect(f.docs.canHistory('undo')).toBe(false);
        }
    });
    it('keeps an annotation provisional until Add and names the saved tray object from the accepted text', async () => {
        const f = toolFixture();
        await f.tools.select('annotation');
        f.input.click(f.view, [1, 2]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!;
        expect(await f.service.rows(doc.mapId, 0, 10)).toEqual([]);
        f.tools.completeAnnotation('Über <b>plain text</b>');
        await f.tools.pause();
        const rows = await f.service.rows(doc.mapId, 0, 10);
        expect(rows).toHaveLength(1);
        expect(rows[0].description).toBe('Über <b>plain text</b>');
        await f.docs.history('undo');
        expect(await f.service.rows(doc.mapId, 0, 10)).toEqual([]);
        await f.docs.history('redo');
        expect((await f.service.rows(doc.mapId, 0, 10))[0].description).toBe('Über <b>plain text</b>');
    });
    it('keeps object visibility separate from shared preferences for every shape', async () => {
        const f = toolFixture();
        f.tools.start();
        await vi.waitFor(() => expect(f.tools.preparing).toBe(false));
        await f.tools.configureMeasurements({enabled: true, angles: true, ticks: true, intervalMeters: 125});
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        f.input.click(f.view, [0.001, 0.001]);
        await f.tools.pause();
        const mapId = f.docs.activeId,
            doc = f.docs.documents.get(mapId)!;
        const before = JSON.parse(f.service.sources.get(mapId)!.text).features[0];
        await f.tools.configureMeasurements({enabled: false});
        const off = JSON.parse(f.service.sources.get(mapId)!.text).features[0];
        expect(off.geometry).toEqual(before.geometry);
        expect(off['erdblick:object']).toBe(before['erdblick:object']);
        expect(off['erdblick:drawing'].measurements).toEqual({enabled: false});
        expect(f.tools.configuredMeasurements).toMatchObject({angles: true, ticks: true, intervalMeters: 125});
        expect(f.tools.measurements).toMatchObject({enabled: false, angles: false, ticks: false});
        expect(f.tools.active).toBe(false);
        expect(doc.implicit).toBe(true);
        await f.tools.configureMeasurements({enabled: true});
        expect(f.tools.measurements).toMatchObject({enabled: true, angles: true, ticks: true});
        await f.tools.newDrawing('polygon');
        expect(f.tools.measurements).toMatchObject({enabled: true, area: true, perimeter: true});
        expect(f.service.sources.get(mapId)!.summary.rowCount).toBe(1);
    });
    it('updates both objects and all helper targets without changing saved XYZ, history or revisions', async () => {
        const f = toolFixture();
        await f.tools.select('polyline');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const mapId = f.docs.activeId;
        await f.tools.newDrawing('polyline');
        f.input.click(f.view, [1, 0]);
        f.input.click(f.view, [1.001, 0]);
        await f.tools.pause();
        const source = f.service.sources.get(mapId)!;
        const {revision} = source.summary;
        const text = source.text;
        const rows = await f.service.rows(mapId, 0, 10);
        expect(rows).toHaveLength(2);
        for (const [unit, ground, value] of [
            ['miles', false, '0.0692 mi'], ['kilometers', true, '0.1113 km'], ['meters', true, '111.32 m']
        ] as const) {
            await f.tools.configureMeasurements({physical: !ground, ground}, unit);
            const basis = ground ? '2D' : '3D';
            for (const {id} of rows) {
                const controls = (path: string) => f.tools.helpers.page(mapId, id, revision, 0, path);
                expect((await controls('')).measurementTags).toEqual([{key: basis + ' total', value}]);
                expect((await controls('/erdblick:drawing/points/0')).measurementTags).toEqual([]);
                const edge = await controls('segment/0');
                expect(edge.measurementTags).toEqual([]);
                expect(edge.entries[0].measurementTags).toEqual([{key: basis + ' length', value}]);
            }
        }
        expect(source.summary.revision).toBe(revision);
        expect(source.text).toBe(text);
        await f.docs.history('undo');
        expect(await f.service.rows(mapId, 0, 10)).toHaveLength(1);
    });
    it('applies units globally while keeping an existing placement’s visibility', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const mapId = f.docs.activeId,
            id = (await f.service.rows(mapId, 0, 1))[0].id;
        await f.tools.configureMeasurements({enabled: false}, 'miles', {defaultsOnly: true});
        f.tools.start();
        f.input.click(f.view, [0.001, 0.001]);
        await f.tools.pause();
        let author = (await f.service.branch(mapId, {id, count: 1})).object!.feature['erdblick:drawing']!;
        expect(author.measurements?.enabled).toBe(true);
        expect(author).not.toHaveProperty('unit');
        expect(f.tools.measurementUnit).toBe('miles');
        await f.tools.editTarget(mapId, id);
        expect(f.tools.measurementEnabled).toBe(true);
        expect(f.owners.drawing.measurementPreferences.value.enabled).toBe(false);
        const revision = f.service.sources.get(mapId)!.summary.revision;
        await f.docs.measurementEdit(mapId, id, {enabled: false}, revision);
        await vi.waitFor(() => expect(f.tools.measurementEnabled).toBe(false));
        await f.docs.history('undo', mapId);
        author = (await f.service.branch(mapId, {id, count: 1})).object!.feature['erdblick:drawing']!;
        expect(author.measurements?.enabled).toBe(true);
        expect(f.owners.drawing.measurementPreferences.value.enabled).toBe(false);
        await f.tools.newDrawing('polyline');
        expect(f.tools.measurementEnabled).toBe(false);
    });
    it('rejects stale measurement targets and keeps metadata through curve continuation', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const mapId = f.docs.activeId,
            id = (await f.service.rows(mapId, 0, 1))[0].id;
        await expect(
            f.tools.configureMeasurements({enabled: false}, undefined, {
                target: {mapId, objectId: id, revision: 0}
            })
        ).rejects.toThrow('changed');
        expect(f.tools.measurementEnabled).toBe(true);
        f.tools.start();
        const diamond = f.tools.handles.find(handle => handle.kind === 'segment')!;
        f.input.down(f.view, diamond.position, false, diamond);
        f.input.up(f.view, diamond.position);
        await vi.waitFor(() => expect(f.tools.canContinueLine).toBe(true));
        await vi.waitFor(() => expect(f.tools.preparing).toBe(false));
        await f.tools.configureMeasurements({enabled: false});
        await f.tools.continueLine();
        f.input.click(f.view, [0.002, 0.001]);
        await f.tools.pause();
        const author = (await f.service.branch(mapId, {id, editing: true, count: 1})).object!.feature[
            'erdblick:drawing'
        ]!;
        expect(author.measurements?.enabled).toBe(false);
        expect(author.curves?.['0']).toBeDefined();
        expect(author.points).toHaveLength(3);
        expect(f.service.sources.get(mapId)!.summary.rowCount).toBe(1);
    });
    it('bends a midpoint without placing a point and continues the same line with accepted curve controls', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        const diamond = f.tools.handles.find(handle => handle.kind === 'segment')!;
        expect(diamond.path).toBe('segment/0');
        expect(f.input.down(f.view, diamond.position, false, diamond)).toBe(true);
        f.input.up(f.view, diamond.position);
        await vi.waitFor(() => expect(f.tools.preparing).toBe(false));
        expect(f.tools.canContinueLine).toBe(true);
        expect(f.tools.selectedSegmentCurved).toBe(true);
        const doc = f.docs.documents.get(f.docs.activeId)!,
            id = f.tools.editing!.object.id;
        expect(f.tools.editing!.object.feature['erdblick:drawing']!.points).toHaveLength(2);
        const handle = f.tools.handles.find(value => value.path === '/erdblick:drawing/curves/0/0')!;
        f.input.down(f.view, handle.position, false, handle);
        f.input.move(f.view, [0.0003, 0.0002]);
        f.input.up(f.view, [0.0003, 0.0002]);
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.tools]);
        await registry.execute('viewer_drawing_tool', {action: 'continue'});
        expect(f.tools.editing).toBeUndefined();
        expect(f.tools.active).toBe(true);
        expect(f.tools.mode).toBe('distance');
        f.input.click(f.view, [0.002, 0]);
        await f.tools.pause();
        const rows = await f.service.rows(doc.mapId, 0, 10);
        expect(rows).toHaveLength(1);
        expect(rows[0].id).toBe(id);
        const object = await f.service.object(doc.mapId, id),
            author = object.feature['erdblick:drawing']!;
        expect(author.points).toHaveLength(3);
        expect(author.curves!['0'][0]).toEqual([0.0003, 0.0002, 0]);
        expect(author.measurements).toEqual({enabled: true});
        f.tools.start();
        f.tools.backspace();
        f.tools.backspace();
        await f.tools.pause();
        expect(await f.service.rows(doc.mapId, 0, 10)).toHaveLength(0);
    });

    it('reduces a freehand stroke before storage and retains the final pointer position', async () => {
        const f = toolFixture();
        await f.tools.select('pen');
        f.input.down(f.view, [0, 0]);
        for (let i = 1; i <= 40; i++) {
            f.input.move(f.view, [i * 0.00002, Math.sin(i) * 0.000002]);
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
        f.input.up(f.view, [0.00082, 0]);
        await f.tools.pause();
        const doc = f.docs.documents.get(f.docs.activeId)!,
            source = JSON.parse(doc.draft);
        expect(source.features).toHaveLength(1);
        const points = source.features[0]['erdblick:drawing'].points;
        expect(points.length).toBeLessThan(8);
        expect(points[0]).toEqual([0, 0, 0]);
        expect(points.at(-1)).toEqual([0.00082, 0, 0]);
        expect(f.tools.points).toEqual(points);
        expect(f.tools.pendingUpdates).toBe(false);
    });

    it('exits vertex editing on Escape without losing accepted work or committing a cancelled drag', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Point', geo('1 2 point'), true, {openEditor: false});
        await f.docs.openTray(doc.mapId);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.docs.objectEdit(doc, [{type: 'author', id: row.id, value: {version: 2, kind: 'ordinary'}}]);
        await f.tools.editTarget(doc.mapId, row.id);
        const accepted = doc.draft;
        f.input.down(f.view, [1, 2], false, f.tools.handles[0]);
        f.input.move(f.view, [3, 4]);
        const shell = new DrawingWorkspaceComponent(f.docs, f.tools, f.owners.viewSettings, {
            markForCheck: vi.fn()
        } as never);
        disposers.push(() => shell.ngOnDestroy());
        const event = new KeyboardEvent('keydown', {key: 'Escape', cancelable: true});
        Object.defineProperty(event, 'target', {value: document.createElement('canvas')});
        shell.key(event);
        expect(event.defaultPrevented).toBe(true);
        expect(f.tools.editing?.readOnly).toBe(false);
        expect(f.tools.active).toBe(true);
        expect(f.tools.handles.length).toBeGreaterThan(0);
        expect(doc.draft).toBe(accepted);
        expect(f.docs.selectedObjectId).toBe(row.id);
        f.input.up(f.view, [3, 4]);
        await f.tools.pause();
        expect(doc.draft).toBe(accepted);
        await f.tools.editTarget(doc.mapId, row.id);
        await f.tools.pause();
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.tools]);
        await registry.execute('viewer_drawing_tool', {action: 'done'});
        expect(f.tools.editing?.readOnly).toBe(true);
        expect(f.docs.dirty(doc)).toBe(true);
    });

    it('consumes local picks for immediate editing while leaving remote inspection input alone', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Picked', geo('1 2 point'), true, {openEditor: false});
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        f.owners.drawing.trayCollapsed.next(true);
        const handled = await f.input.select!(f.view, [
            {
                mapTileKey: coreLib.createMapTileKey('Features', doc.mapId, 'Drawing', 'object/0'),
                featureId: row.featureId
            }
        ]);
        expect(handled).toBe(true);
        expect(f.tools.active).toBe(true);
        expect(f.tools.editing?.object.id).toBe(row.id);
        expect(f.tools.handles).toHaveLength(1);
        expect(f.tools.workspaceOpen).toBe(true);
        expect(f.owners.drawing.trayCollapsed.value).toBe(false);
        expect(f.docs.selectedObjectId).toBe(row.id);
        expect(f.docs.trayReveal).toEqual({mapId: doc.mapId, objectId: row.id});
        expect(
            await f.input.select!(f.view, [
                {
                    mapTileKey: coreLib.createMapTileKey('Features', 'remote', 'Roads', '0'),
                    featureId: 'Road.1'
                }
            ])
        ).toBe(false);
        await f.tools.openSelectedHelpers();
        expect(f.tools.active).toBe(true);
        await f.input.select!(f.view, [
            {
                mapTileKey: coreLib.createMapTileKey('Features', doc.mapId, 'Drawing', 'object/0'),
                featureId: row.featureId
            }
        ]);
        expect(f.tools.active).toBe(true);
        expect(f.tools.helpers.hasOpen).toBe(true);
    });

    it('reveals an offscreen picked row with a bounded native lookup and clears a concealing filter', async () => {
        const f = toolFixture();
        const text = Array.from({length: 250}, (_, i) => `1 2 Object ${i}`).join('\n');
        const doc = await f.docs.create('geojson', 'Many objects', geo(text), true, {openEditor: false});
        const row = (await f.service.rows(doc.mapId, 249, 1))[0];
        await f.docs.selectObject(doc.mapId, row.id);
        f.docs.revealInTray(doc.mapId, row.id);
        const tray = new DrawingTrayComponent(f.docs, f.tools, {
            markForCheck: vi.fn(),
            detectChanges: vi.fn()
        } as never);
        disposers.push(() => tray.ngOnDestroy());
        tray.query = 'does not match';
        const viewport = document.createElement('div');
        Object.defineProperty(viewport, 'clientHeight', {value: 180});
        const rows = vi.spyOn(f.service, 'rows'),
            branch = vi.spyOn(f.service, 'branch');
        tray.viewportElement = {nativeElement: viewport};
        await vi.waitFor(() => expect(tray.visible.some(item => item.row?.id === row.id)).toBe(true));
        expect(viewport.scrollTop).toBeGreaterThan(8000);
        expect(tray.query).toBe('');
        expect(tray.focusedKey).toBe(`tray-${doc.mapId}-${row.id}`);
        expect(branch).toHaveBeenCalledWith(doc.mapId, {id: row.id, count: 1});
        expect(rows.mock.calls.length).toBeLessThan(5);
        expect(rows.mock.calls.every(call => call[2] <= 100)).toBe(true);

        viewport.scrollTop = 0;
        await tray.windowRows();
        const pageSize = tray.visible.length;
        tray.saveSize({height: 900});
        f.tools.surfacesChanged.next();
        await vi.waitFor(() => expect(tray.visible.length).toBeGreaterThan(pageSize));
        rows.mockClear();
        f.tools.surfacesChanged.next();
        expect(rows).not.toHaveBeenCalled();
    });

    it('adds and removes curve handles for the clicked segment through the shared history', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        f.input.click(f.view, [0.001, 0.001]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!,
            row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.tools.select('select');
        await f.input.select!(
            f.view,
            [
                {
                    mapTileKey: coreLib.createMapTileKey('Features', doc.mapId, 'Drawing', 'object/0'),
                    featureId: row.featureId
                }
            ],
            [0.0004, 0]
        );
        await f.tools.openSelectedHelpers();
        f.tools.helpers.dismiss();
        const diamond = f.tools.handles.find(handle => handle.path === 'segment/0')!;
        f.input.down(f.view, diamond.position, true, diamond);
        f.input.up(f.view, diamond.position);
        await vi.waitFor(() => expect(f.tools.selectedSegment).toBe(0));
        await f.tools.curveSegment(true);
        expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].curves['0']).toHaveLength(2);
        expect(f.tools.handles.some(handle => handle.path.endsWith('curves/0/0'))).toBe(true);
        const handle = f.tools.handles.find(handle => handle.path.endsWith('curves/0/0'))!;
        const originalPosition = [...handle.position];
        f.input.down(f.view, handle.position, false, handle);
        f.input.move(f.view, [handle.position[0], handle.position[1] + 0.001]);
        f.input.up(f.view);
        await vi.waitFor(() => expect(f.docs.selectedPath).toBe(handle.path));
        expect(f.tools.selectedSegment).toBe(0);
        expect(f.tools.selectedSegmentCurved).toBe(true);
        await f.docs.history('undo');
        expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].curves['0'][0]).toEqual(
            originalPosition
        );
        await f.docs.history('undo');
        expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].curves?.['0']).toBeUndefined();
        expect((await f.service.rows(doc.mapId, 0, 1))[0].id).toBe(row.id);
    });

    it('saves edited standalone documents in place from the tray and the close prompt', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Named survey', geo('1 2 original'), true, {
            openEditor: false
        });
        await f.docs.openTray(doc.mapId);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.docs.objectEdit(doc, [
            {type: 'set', id: row.id, path: '/properties/description', value: 'Edited'}
        ]);
        const nameForm = vi.spyOn(f.docs, 'requestSave');
        expect(await f.docs.saveWorkspace()).toBe(true);
        expect(nameForm).not.toHaveBeenCalled();
        expect(f.docs.activeId).toBe(doc.mapId);
        expect(f.docs.dirty(doc)).toBe(false);
        expect(doc.name).toBe('Named survey');
        const storage = new DrawingStorageService();
        expect(storage.load().documents.find(item => item.mapId === doc.mapId)?.source).toContain('Edited');
        await f.docs.objectEdit(doc, [
            {type: 'set', id: row.id, path: '/properties/description', value: 'Edited again'}
        ]);
        expect(f.docs.requestClose()).toBe(false);
        const shell = new DrawingWorkspaceComponent(f.docs, f.tools, f.owners.viewSettings, {
            markForCheck: vi.fn()
        } as never);
        disposers.push(() => shell.ngOnDestroy());
        await shell.saveAndClose();
        expect(nameForm).not.toHaveBeenCalled();
        expect(f.docs.dialog).toBeUndefined();
        expect(f.tools.workspaceOpen).toBe(false);
        expect(f.docs.dirty(doc)).toBe(false);
        expect(f.docs.documents.get(doc.mapId)).toBe(doc);
    });

    it('keeps the original save baseline and editing workspace when a direct save fails', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Named survey', geo('1 2 original'), true, {
            openEditor: false
        });
        await f.docs.openTray(doc.mapId);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0],
            baseline = doc.baseline;
        await f.docs.objectEdit(doc, [
            {type: 'set', id: row.id, path: '/properties/description', value: 'Edited'}
        ]);
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Storage full', 'QuotaExceededError');
        });
        expect(await f.docs.saveWorkspace()).toBe(false);
        expect(f.docs.workspaceBusy).toBeUndefined();
        expect(doc.baseline).toBe(baseline);
        expect(f.docs.dirty(doc)).toBe(true);
        expect(f.docs.activeId).toBe(doc.mapId);
        expect(doc.storageError).toContain('Storage full');
        write.mockRestore();
        expect(await f.docs.saveWorkspace()).toBe(true);
        expect(f.docs.dirty(doc)).toBe(false);
        expect(f.docs.documents.get(doc.mapId)).toBe(doc);
    });

    it('continues the single active document after visiting its editor', async () => {
        const f = toolFixture();
        const imported = await f.docs.create('geojson', 'Imported', geo('1 2 existing'), true, {
            openEditor: false
        });
        await f.docs.open(imported.mapId);
        await f.tools.select('distance');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const draft = f.docs.activeDocument!;
        expect(draft.mapId).toBe(imported.mapId);
        expect(draft.implicit).toBeUndefined();
        expect(f.service.sources.get(draft.mapId)?.hidden).toBe(false);
        expect(await f.service.rows(imported.mapId, 0, 10)).toHaveLength(2);
        await f.docs.save(draft);
        await f.tools.newDrawing('polyline');
        f.input.click(f.view, [0, 1]);
        f.input.click(f.view, [0.001, 1]);
        await f.tools.pause();
        expect(f.docs.activeDocument!).toBe(draft);
        expect(draft.stopInput).toBeDefined();
        expect(await f.service.rows(draft.mapId, 0, 10)).toHaveLength(3);
    });

    it('does not reactivate a paused tool when pending draft recovery finishes', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Recovered', EMPTY_DRAWING, false, {
            openEditor: false,
            implicit: true
        });
        doc.pendingObject = {
            mode: 'polyline',
            color: '#2266cc',
            identity: 'pending',
            authoring: {version: 2, kind: 'polyline', points: [[1, 2, 0]]}
        };
        await f.docs.openTray(doc.mapId);
        f.tools.start();
        await f.tools.pause();
        expect(f.tools.active).toBe(false);
        expect(f.input.click(f.view, [3, 4])).toBe(false);
        f.tools.start();
        await vi.waitFor(() => expect(f.tools.points).toEqual([[1, 2, 0]]));
        expect(f.tools.active).toBe(true);
        await f.tools.pause();
        await f.tools.select('polyline');
        expect(f.tools.active).toBe(true);
        expect(f.tools.points).toEqual([[1, 2, 0]]);
        await f.tools.pause();
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.tools]);
        await registry.execute('viewer_drawing_tool', {action: 'start', mode: 'polyline', viewId: f.view});
        expect(f.tools.active).toBe(true);
        expect(f.tools.points).toEqual([[1, 2, 0]]);
    });

    it('releases selection, dragging and keyboard input on pause and resumes the same edit target', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Point', geo('1 2 point'), true, {openEditor: false});
        await f.docs.openTray(doc.mapId);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.docs.objectEdit(doc, [{type: 'author', id: row.id, value: {version: 2, kind: 'ordinary'}}]);
        await f.tools.editTarget(doc.mapId, row.id);
        expect(f.input.configuration(f.view)).toMatchObject({
            active: true,
            placing: false,
            cursor: 'default'
        });
        const handle = f.tools.handles[0];
        expect(f.input.down(f.view, [1, 2], false, handle)).toBe(true);
        f.input.move(f.view, [3, 4]);
        await f.tools.pause();
        expect(f.input.configuration(f.view)).toMatchObject({active: false, placing: false});
        expect(f.input.configuration(f.view)!.handles.length).toBeGreaterThan(0);
        expect(f.input.down(f.view, [1, 2], false, handle)).toBe(true);
        f.input.up(f.view, [1, 2]);
        expect(
            await f.input.select!(f.view, [{mapTileKey: 'not-picked-while-paused', featureId: row.featureId}])
        ).toBe(false);
        const shell = new DrawingWorkspaceComponent(f.docs, f.tools, f.owners.viewSettings, {
            markForCheck: vi.fn()
        } as never);
        disposers.push(() => shell.ngOnDestroy());
        for (const key of ['Escape', 'Backspace', 'Delete']) {
            const event = new KeyboardEvent('keydown', {key, cancelable: true});
            shell.key(event);
            expect(event.defaultPrevented).toBe(false);
        }
        await f.tools.openSelectedHelpers();
        expect(f.tools.editing?.object.id).toBe(row.id);
        expect(f.tools.handles[0].position.slice(0, 2)).toEqual([1, 2]);
        expect(f.input.configuration(f.view)?.active).toBe(true);
        expect(f.input.click(f.view, [5, 6])).toBe(false); // Select routes a pick, never appends a drawing point.
        expect(f.docs.documents.size).toBe(1);
    });

    it('ignores a handle selection that completes after Pause', async () => {
        const f = toolFixture();
        const doc = await f.docs.create('geojson', 'Point', geo('1 2 point'), true, {openEditor: false});
        await f.docs.openTray(doc.mapId);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.docs.objectEdit(doc, [{type: 'author', id: row.id, value: {version: 2, kind: 'ordinary'}}]);
        const branch = f.service.branch.bind(f.service);
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));
        vi.spyOn(f.service, 'branch').mockImplementationOnce(async (...args) => {
            const result = await branch(...args);
            await gate;
            return result;
        });
        const edit = f.tools.editTarget(doc.mapId, row.id);
        await f.tools.pause();
        release();
        await edit;
        expect(f.tools.active).toBe(false);
        expect(f.tools.editing).toBeUndefined();
    });

    it('allows an explicit edit selection to transfer input between working documents', async () => {
        const f = toolFixture();
        const first = await f.docs.create('geojson', 'First', geo('1 2 first'), true, {openEditor: false});
        const second = await f.docs.create('geojson', 'Second', geo('3 4 second'), true, {openEditor: false});
        await f.docs.openTray(first.mapId);
        for (const doc of [first, second]) {
            const row = (await f.service.rows(doc.mapId, 0, 1))[0];
            await f.docs.objectEdit(doc, [
                {type: 'author', id: row.id, value: {version: 2, kind: 'ordinary'}}
            ]);
            const editing = f.tools.editTarget(doc.mapId, row.id);
            if (doc === second) await saveAndSwitch(f.docs, editing);
            else await editing;
            expect(f.tools.active).toBe(true);
            expect(f.tools.editing?.mapId).toBe(doc.mapId);
        }
    });

    it('keeps implicit sources hidden through recovery and a failed Save, then reveals the same source', async () => {
        const f = toolFixture();
        await f.tools.select('distance');
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!,
            source = f.service.sources.get(doc.mapId)!;
        expect(doc.implicit).toBe(true);
        expect(source.hidden).toBe(true);
        expect(source.preview).toBe(false);
        expect(
            f.maps.registerVirtualSource.mock.calls.find(([metadata]) => metadata.mapId === doc.mapId)![0]
        ).toMatchObject({transient: true});
        const restored = documentFixture();
        await restored.docs.restore();
        expect(restored.service.sources.get(doc.mapId)?.hidden).toBe(true);
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('Storage full');
        });
        expect(await f.docs.save(doc)).toBe(false);
        expect(source.hidden).toBe(true);
        expect(f.maps.revealVirtualSource).not.toHaveBeenCalled();
        write.mockRestore();
        expect(await f.docs.save(doc)).toBe(true);
        expect(source.hidden).toBe(false);
        expect(f.service.sources.get(doc.mapId)).toBe(source);
        expect(f.maps.revealVirtualSource).toHaveBeenCalledExactlyOnceWith(doc.mapId);
        expect(
            new DrawingStorageService().load().documents.find(record => record.mapId === doc.mapId)?.saved
        ).toBe(true);
    });

    it('reveals one implicit document only after a durable save', async () => {
        const f = toolFixture();
        f.tools.start();
        await vi.waitFor(() => expect(f.tools.preparing).toBe(false));
        f.input.click(f.view, [0, 0]);
        f.input.click(f.view, [0.001, 0]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!;
        expect(f.service.sources.get(doc.mapId)?.hidden).toBe(true);
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Full', 'QuotaExceededError');
        });
        expect(await f.docs.save(doc)).toBe(false);
        expect(f.service.sources.get(doc.mapId)?.hidden).toBe(true);
        write.mockRestore();
        expect(await f.docs.save(doc)).toBe(true);
        expect(f.docs.activeId).toBe(doc.mapId);
        expect(f.service.sources.get(doc.mapId)?.hidden).toBe(false);
        expect(new DrawingStorageService().load().documents).toHaveLength(1);
    });
});

describe('Drawing browser persistence', () => {
    it('restores unified GeoJSON documents and joined polygons with their local-save baselines', async () => {
        const first = documentFixture();
        const coordinates = '\ufeff0\t0\t12.5\t"café"\r\n1 0 second\n1 1 third\r\n';
        const geojson =
            '{"type":"Feature","id":9007199254740993,"geometry":{"type":"Point","coordinates":[2,3]},"properties":{"name":"Original"}}\r\n';
        await first.docs.create('coordinates', 'points.txt', coordinates, true);
        await first.docs.create('geojson', 'data.geojson', geojson, true);
        const [points, feature] = [...first.docs.documents.values()];
        expect(points.name).toBe('points.geojson');
        expect(first.service.sources.get(points.mapId)?.text).toBe(geo(coordinates));
        await first.docs.edit(points, {
            type: 'description',
            mapId: points.mapId,
            id: (await first.service.rows(points.mapId, 0, 1))[0].id,
            description: 'edited café'
        });
        await first.docs.edit(points, {
            type: 'join',
            mapId: points.mapId,
            ids: (await first.service.rows(points.mapId, 0, 3)).map(row => row.id)
        });
        expect(points.notice).toBe('Saved locally.');
        expect(first.service.sources.get(points.mapId)?.summary.joined).toBe(true);
        const stored = new DrawingStorageService().load().documents;
        expect(stored).toHaveLength(2);
        expect(stored.every(record => record.schemaVersion === 3 && !('kind' in record))).toBe(true);
        expect(stored.find(row => row.mapId === feature.mapId)?.source).toBe(feature.draft);
        expect(feature.draft).toContain('9007199254740993');
        expect(JSON.parse(feature.draft).geometry.coordinates).toEqual([2, 3, 0]);
        expect(stored.find(row => row.mapId === feature.mapId)?.baseline).toBeUndefined();
        const second = documentFixture();
        await second.docs.restore();
        await second.docs.restore();
        expect(second.docs.documents.size).toBe(2);
        const restored = second.docs.documents.get(points.mapId)!;
        expect(restored.draft).toBe(points.draft);
        expect(restored.baseline).toBe(points.draft);
        expect(second.docs.dirty(restored)).toBe(false);
        expect(second.docs.dirty(second.docs.documents.get(feature.mapId)!)).toBe(false);
        expect(second.service.sources.get(points.mapId)?.summary.joined).toBe(true);
        expect(second.workspace.open).not.toHaveBeenCalled();
        expect(await second.docs.discard(restored)).toBe(true);
        expect(second.service.sources.has(points.mapId)).toBe(true);
        expect(second.docs.unloadUnsafe).toBe(false);
    });

    it('flushes an unvalidated invalid draft while retaining accepted geometry and disk baseline across reload', async () => {
        const first = documentFixture();
        await first.docs.create('coordinates', 'draft.txt', '0 0 baseline\n', true);
        const original = [...first.docs.documents.values()][0];
        first.editors.updateSessionSource(original.sessionId, geo('1 1 accepted\n'));
        await first.docs.validate(original);
        first.editors.updateSessionSource(original.sessionId, 'unfinished draft');
        expect(original.storagePending).toBe(true);
        first.docs.flushPersistence();
        expect(first.docs.unloadUnsafe).toBe(false);
        first.docs.ngOnDestroy();
        const second = toolFixture();
        await second.docs.restore();
        const restored = second.docs.documents.get(original.mapId)!;
        expect(restored.draft).toBe('unfinished draft');
        expect(second.tools.workspaceOpen).toBe(true);
        expect(second.docs.activeId).toBe(original.mapId);
        expect(restored.baseline).toBe(geo('0 0 baseline\n'));
        expect(restored.error).not.toBe('');
        expect((await second.service.rows(restored.mapId, 0, 1))[0].description).toBe('accepted');
        expect(second.service.sources.get(restored.mapId)?.text).toBe(geo('1 1 accepted\n'));
        expect(second.docs.unloadUnsafe).toBe(false);
    });

    it('retains the previous stored revision on quota failure and allows a retry without losing live work', async () => {
        const {docs, editors, service} = documentFixture();
        await docs.create('coordinates', 'quota.txt', '0 0 original\n', true);
        const doc = [...docs.documents.values()][0];
        const key = 'drawingDocumentData:' + doc.mapId,
            original = localStorage.getItem(key);
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Storage full', 'QuotaExceededError');
        });
        editors.updateSessionSource(doc.sessionId, geo('1 1 edited\n'));
        await docs.validate(doc);
        expect(doc.draft).toBe(geo('1 1 edited\n'));
        expect(service.sources.get(doc.mapId)?.text).toBe(doc.draft);
        expect(localStorage.getItem(key)).toBe(original);
        expect(doc.storageError).toContain('Browser copy not updated');
        expect(docs.unloadUnsafe).toBe(true);
        setItem.mockRestore();
        docs.persist(doc);
        expect(doc.storageError).toBe('');
        expect(docs.unloadUnsafe).toBe(false);
        expect(JSON.parse(localStorage.getItem(key)!).source).toBe(doc.draft);
    });

    it('keeps a document visible when storage deletion fails and never restores a successfully removed map', async () => {
        const first = documentFixture();
        await first.docs.create('coordinates', 'remove.txt', '0 0 original\n', true);
        const doc = [...first.docs.documents.values()][0];
        // The UI uses a managed confirmation; false below represents its confirmed command.
        const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
            throw new Error('Storage unavailable');
        });
        await first.docs.remove(doc.mapId, false);
        expect(first.docs.documents.has(doc.mapId)).toBe(true);
        expect(doc.storageError).toContain('Could not remove');
        remove.mockRestore();
        await first.docs.remove(doc.mapId, false);
        expect(first.docs.documents.size).toBe(0);
        const second = documentFixture();
        await second.docs.restore();
        expect(second.docs.documents.size).toBe(0);
    });

    it('isolates malformed, unsupported and native-invalid records without overwriting their browser copies', async () => {
        const first = documentFixture();
        await first.docs.create('coordinates', 'valid.txt', '0 0 valid\n', true);
        const [valid] = new DrawingStorageService().load().documents;
        const invalid = {
            ...valid,
            mapId: 'drawing-' + crypto.randomUUID(),
            name: 'invalid.txt',
            source: 'bad source'
        };
        const unsupported = {...valid, mapId: 'drawing-' + crypto.randomUUID(), schemaVersion: 1};
        localStorage.setItem('drawingDocumentData:broken', '{broken');
        localStorage.setItem('drawingDocumentData:' + invalid.mapId, JSON.stringify(invalid));
        localStorage.setItem('drawingDocumentData:' + unsupported.mapId, JSON.stringify(unsupported));
        const second = documentFixture();
        await second.docs.restore();
        expect(second.docs.documents.size).toBe(1);
        expect(second.docs.restoreErrors).toHaveLength(3);
        expect(localStorage.getItem('drawingDocumentData:broken')).toBe('{broken');
        expect(localStorage.getItem('drawingDocumentData:' + invalid.mapId)).toBe(JSON.stringify(invalid));
        expect(localStorage.getItem('drawingDocumentData:' + unsupported.mapId)).toBe(
            JSON.stringify(unsupported)
        );
    });

    it('detects already stored changes from another tab and preserves its unrelated imports', async () => {
        const first = documentFixture();
        await first.docs.create('coordinates', 'shared.txt', '0 0 original\n', true);
        const original = [...first.docs.documents.values()][0];
        const second = documentFixture();
        await second.docs.restore();
        const newer = second.docs.documents.get(original.mapId)!;
        await second.docs.openTray(newer.mapId);
        second.editors.updateSessionSource(newer.sessionId, geo('2 2 other tab\n'));
        await second.docs.validate(newer);
        await saveAndSwitch(second.docs, second.docs.create('geojson', 'other.geojson'));
        // Flush text without calling the first page's replaced worker transport.
        first.editors.updateSessionSource(original.sessionId, geo('1 1 this tab\n'));
        first.docs.flushPersistence();
        expect(original.storageError).toContain('another tab');
        expect(new DrawingStorageService().load().documents).toHaveLength(2);
        expect(JSON.parse(localStorage.getItem('drawingDocumentData:' + original.mapId)!).source).toBe(
            geo('2 2 other tab\n')
        );
        first.docs.ngOnDestroy();
    });

    it('guards reload while a submitted structured edit has not yet returned its source text', async () => {
        const {docs, service} = documentFixture();
        await docs.create('coordinates', 'pending.txt', '0 0 original\n', true, {openEditor: false});
        await docs.selectDocument([...docs.documents.keys()][0]);
        const doc = [...docs.documents.values()][0],
            change = service.change.bind(service);
        let release!: () => void;
        const wait = new Promise<void>(resolve => {
            release = resolve;
        });
        vi.spyOn(service, 'change').mockImplementationOnce(async (...args) => {
            await wait;
            return change(...args);
        });
        const edit = docs.edit(doc, {
            type: 'description',
            mapId: doc.mapId,
            id: (await service.rows(doc.mapId, 0, 1))[0].id,
            description: 'pending edit'
        });
        docs.flushPersistence();
        expect(docs.unloadUnsafe).toBe(true);
        release();
        await edit;
        expect(docs.unloadUnsafe).toBe(false);
        expect(new DrawingStorageService().load().documents[0].source).toContain('pending edit');
    });

    it.each(['{"type":"Point","coordinates":[2,2]}', 'unfinished newer draft'])(
        'does not overwrite a newer raw draft when an older structured operation returns: %s',
        async draft => {
            const {docs, service, editors} = documentFixture();
            await docs.create('coordinates', 'race.txt', '0 0 original\n', true, {openEditor: false});
            await docs.selectDocument([...docs.documents.keys()][0]);
            const doc = [...docs.documents.values()][0],
                change = service.change.bind(service);
            let release!: () => void;
            const wait = new Promise<void>(resolve => {
                release = resolve;
            });
            vi.spyOn(service, 'change').mockImplementationOnce(async (...args) => {
                await wait;
                return change(...args);
            });
            const edit = docs.edit(doc, {
                type: 'description',
                mapId: doc.mapId,
                id: (await service.rows(doc.mapId, 0, 1))[0].id,
                description: 'structured edit'
            });
            editors.updateSessionSource(doc.sessionId, draft);
            release();
            await expect(edit).rejects.toThrow(/changed during editing|newer raw draft/);
            const accepted = draft.startsWith('unfinished') ? draft : service.sources.get(doc.mapId)!.text;
            if (!draft.startsWith('unfinished')) expect(JSON.parse(accepted).coordinates).toEqual([2, 2, 0]);
            expect(doc.draft).toBe(accepted);
            expect(doc.busy).toBe(false);
            expect(editors.getSessionSource(doc.sessionId)).toBe(accepted);
            const stored = new DrawingStorageService().load().documents[0];
            expect(stored.draft ?? stored.source).toBe(accepted);
            expect(!!doc.error).toBe(draft.startsWith('unfinished'));
            expect(docs.unloadUnsafe).toBe(false);
        }
    );
});

describe('Measurement GeoJSON documents', () => {
    it('retains and restores completed geometry, stops input before editing, and deletes stored results', async () => {
        const first = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(
            first.owners.drawing,
            first.service,
            first.docs,
            views,
            first.owners.viewSettings
        );
        disposers.push(() => tools.ngOnDestroy());
        await tools.select('distance');
        const view = first.owners.viewSettings.viewIdAt(0);
        views.drawingInput!.click(view, [179, 0]);
        views.drawingInput!.click(view, [-179, 0]);
        await tools.close(); // Includes the latest queued click before detaching the producer.
        expect(first.docs.documents.size).toBe(1);
        const doc = [...first.docs.documents.values()][0];
        expect(doc.name).toBe('Untitled');
        expect(first.docs.closeDialog).toBe(true);
        expect(tools.workspaceOpen).toBe(true);
        first.docs.cancelSave();
        const geojson = JSON.parse(doc.draft);
        expect(geojson.type).toBe('FeatureCollection');
        expect(geojson.features).toHaveLength(1);
        expect(geojson.features[0]['erdblick:drawing'].measurements).toEqual({enabled: true});
        expect(geojson.features[0].geometry).toBeNull();
        expect((await first.service.rows(doc.mapId, 0, 1))[0].geometryType).toBe('MultiLineString');
        expect(first.service.sources.has(doc.mapId)).toBe(true);
        const second = documentFixture();
        await second.docs.restore();
        expect(second.docs.documents.get(doc.mapId)?.draft).toBe(doc.draft);
        // A new active measurement relinquishes its producer before the same Editor opens.
        const secondTools = new DrawingToolsService(
            second.owners.drawing,
            second.service,
            second.docs,
            views,
            second.owners.viewSettings
        );
        disposers.push(() => secondTools.ngOnDestroy());
        const fresh = await second.docs.create('geojson', 'New drawing', EMPTY_DRAWING, false, {
            openEditor: false
        });
        await saveAndSwitch(second.docs, second.docs.openTray(fresh.mapId));
        await secondTools.select('point');
        views.drawingInput!.click(view, [0, 0]);
        await secondTools.pause();
        await vi.waitFor(() => expect(second.docs.documents.size).toBe(2));
        const active = [...second.docs.documents.values()].find(item => item.mapId !== doc.mapId)!;
        await second.docs.open(active.mapId);
        expect(secondTools.active).toBe(false);
        expect(secondTools.workspaceOpen).toBe(true);
        expect(active.stopInput).toBeDefined();
        expect(await second.service.rows(active.mapId, 0, 10)).toHaveLength(1);
        await second.docs.edit(active, {
            type: 'description',
            mapId: active.mapId,
            id: (await second.service.rows(active.mapId, 0, 1))[0].id,
            description: 'measured point'
        });
        expect(JSON.parse(active.draft).features[0].properties.description).toBe('measured point');
        // The UI uses a managed confirmation; false below represents its confirmed command.
        await second.docs.remove(doc.mapId, false);
        expect(localStorage.getItem('drawingDocumentData:' + doc.mapId)).toBeNull();
        expect(second.service.sources.has(doc.mapId)).toBe(false);
    });
});

describe('Local document deletion ownership', () => {
    it('waits for a submitted description edit before honoring confirmed deletion', async () => {
        const {docs, service} = documentFixture();
        const doc = await docs.create('coordinates', 'delete.txt', '0 0 point\n');
        const change = service.change.bind(service);
        let release!: () => void;
        const wait = new Promise<void>(resolve => {
            release = resolve;
        });
        vi.spyOn(service, 'change').mockImplementationOnce(async (...args) => {
            await wait;
            return change(...args);
        });
        const edit = docs.edit(doc, {
            type: 'description',
            mapId: doc.mapId,
            id: (await service.rows(doc.mapId, 0, 1))[0].id,
            description: 'updated'
        });
        // The UI uses a managed confirmation; false below represents its confirmed command.
        const remove = docs.remove(doc.mapId, false);
        expect(docs.documents.has(doc.mapId)).toBe(true);
        release();
        await edit;
        await remove;
        expect(docs.documents.has(doc.mapId)).toBe(false);
        expect(service.sources.has(doc.mapId)).toBe(false);
        expect(localStorage.getItem('drawingDocumentData:' + doc.mapId)).toBeNull();
    });

    it('drains a pending Clear before opening the active measurement document', async () => {
        const {docs, service, owners} = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(owners.drawing, service, docs, views, owners.viewSettings);
        disposers.push(() => tools.ngOnDestroy());
        await tools.select('point');
        views.drawingInput!.click(owners.viewSettings.viewIdAt(0), [0, 0]);
        await vi.waitFor(() =>
            expect(JSON.parse([...docs.documents.values()][0]?.draft ?? '{}').features).toHaveLength(1)
        );
        const doc = [...docs.documents.values()][0];
        const edit = docs.edit.bind(docs);
        let entered!: () => void, release!: () => void;
        const started = new Promise<void>(resolve => {
            entered = resolve;
        });
        const wait = new Promise<void>(resolve => {
            release = resolve;
        });
        vi.spyOn(docs, 'edit').mockImplementationOnce(async (...args) => {
            entered();
            await wait;
            return edit(...args);
        });
        const clear = tools.clear();
        await started;
        let opened = false;
        const open = docs.open(doc.mapId).then(() => {
            opened = true;
        });
        await Promise.resolve();
        expect(opened).toBe(false);
        expect(tools.pendingUpdates).toBe(true);
        release();
        await clear;
        await open;
        expect(tools.active).toBe(false);
        expect(tools.pendingUpdates).toBe(false);
        expect(JSON.parse(doc.draft).features).toEqual([]);
        expect(doc.stopInput).toBeDefined();
    });
});

describe('Deletion while raw validation advances', () => {
    it('drains newly queued validation before closing the already-confirmed Editor', async () => {
        const {docs, service, editors, workspace} = documentFixture();
        const doc = await docs.create('coordinates', 'queued.txt', '0 0 point\n');
        workspace.entries.push({descriptor: {target: doc.mapId}});
        workspace.requestClose.mockImplementation(() => {
            expect(doc.busy).toBe(false);
        });
        const change = service.change.bind(service);
        let firstRelease!: () => void, secondRelease!: () => void, secondStarted!: () => void;
        const firstWait = new Promise<void>(resolve => {
            firstRelease = resolve;
        });
        const secondWait = new Promise<void>(resolve => {
            secondRelease = resolve;
        });
        const secondEntered = new Promise<void>(resolve => {
            secondStarted = resolve;
        });
        vi.spyOn(service, 'change')
            .mockImplementationOnce(async operation => {
                await firstWait;
                return change(operation);
            })
            .mockImplementationOnce(async operation => {
                secondStarted();
                await secondWait;
                return change(operation);
            });
        editors.updateSessionSource(doc.sessionId, geo('1 1 first\n'));
        const firstValidation = docs.validate(doc);
        await Promise.resolve();
        // The UI uses a managed confirmation; false below represents its confirmed command.
        const removal = docs.remove(doc.mapId, false);
        await Promise.resolve();
        editors.updateSessionSource(doc.sessionId, geo('2 2 second\n'));
        const secondValidation = docs.validate(doc);
        firstRelease();
        await secondEntered;
        expect(workspace.requestClose).not.toHaveBeenCalled();
        secondRelease();
        await Promise.all([firstValidation, secondValidation, removal]);
        expect(workspace.requestClose).toHaveBeenCalledTimes(1);
        expect(docs.documents.has(doc.mapId)).toBe(false);
    });
});

describe('Drawing tool geometry', () => {
    it('snaps the live cursor and committed endpoint identically, and retains segment/total labels and color', async () => {
        const {docs, service, owners} = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(owners.drawing, service, docs, views, owners.viewSettings);
        disposers.push(() => tools.ngOnDestroy());
        await tools.select('distance');
        tools.setColor('#123abc');
        const view = owners.viewSettings.viewIdAt(0);
        views.drawingInput!.click(view, [0, 0]);
        views.drawingInput!.move(view, [1, 0.8], true);
        const snapped = tools.cursor!;
        expect(snapped).not.toEqual([1, 0.8]);
        tools.setShift(false);
        expect(tools.cursor).toEqual([1, 0.8]);
        views.drawingInput!.click(view, [1, 0.8], true);
        expect(tools.points[1]).toEqual(snapped);
        await tools.close();
        const features = JSON.parse([...docs.documents.values()][0].draft).features;
        expect(features.every((f: {properties: {color: string}}) => f.properties.color === '#123abc')).toBe(
            true
        );
        expect(features).toHaveLength(1);
        expect(features[0]['erdblick:drawing'].measurements).toEqual({enabled: true});
        const evaluated = JSON.parse(
            coreLib.drawingEvaluate(JSON.stringify({authoring: features[0]['erdblick:drawing']}))
        );
        expect(evaluated.decorations).toHaveLength(1);
    });

    it('measures area and angles, then captures a freehand stroke without taking clicks in another view', async () => {
        const {docs, service, owners} = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(owners.drawing, service, docs, views, owners.viewSettings);
        disposers.push(() => tools.ngOnDestroy());
        const view = owners.viewSettings.viewIdAt(0);
        await tools.select('area');
        for (const point of [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1]
        ] as [number, number][])
            views.drawingInput!.click(view, point);
        await vi.waitFor(() => expect(tools.areaSquareMeters).toBeCloseTo(12308778361.46945, 1));
        owners.drawing.unit.next('miles');
        expect(tools.formatArea(tools.areaSquareMeters)).toContain('mi²');
        await tools.select('angle');
        for (const point of [
            [0, 1],
            [0, 0],
            [1, 0]
        ] as [number, number][])
            views.drawingInput!.click(view, point);
        await vi.waitFor(() => expect(tools.angleDegrees).toBe(90));
        expect(tools.active).toBe(false);
        await tools.select('pen');
        expect(views.drawingInput!.down('other-view', [0, 0])).toBe(false);
        expect(views.drawingInput!.down(view, [0, 0])).toBe(true);
        views.drawingInput!.move(view, [1, 1]);
        await new Promise(resolve => requestAnimationFrame(resolve));
        views.drawingInput!.up(view, [2, 1]);
        expect(tools.points).toHaveLength(3);
        expect(tools.active).toBe(false);
        await tools.close();
        expect(docs.documents.size).toBe(1);
        const pen = [...docs.documents.values()][0];
        expect(JSON.parse(pen.draft).features).toHaveLength(3);
        expect(JSON.parse(pen.draft).features[2].geometry).toBeNull();
        expect((await service.rows(pen.mapId, 0, 3))[2].geometryType).toBe('LineString');
    });
});

it('does not clear a failed committed shape diagnostic when its cursor preview succeeds', async () => {
    const {docs, service, owners} = documentFixture();
    const views = {
        drawingChanged: new Subject(),
        drawingViewGeometry: new Map(),
        drawingViewBounds: new Map(),
        viewStateChanged: new Subject(),
        setMapLayerVisibility: vi.fn()
    } as unknown as MapViewService;
    const tools = new DrawingToolsService(owners.drawing, service, docs, views, owners.viewSettings);
    disposers.push(() => tools.ngOnDestroy());
    const view = owners.viewSettings.viewIdAt(0);
    tools.start();
    views.drawingInput!.click(view, [0, 0]);
    await vi.waitFor(() => expect(tools.pendingUpdates).toBe(false));
    vi.spyOn(docs, 'edit').mockRejectedValueOnce(new Error('Document update failed'));
    views.drawingInput!.click(view, [0, 1]);
    await vi.waitFor(() => expect(tools.error).toBe('Document update failed'));
    views.drawingInput!.move(view, [1, 1]);
    await vi.waitFor(() =>
        expect(
            [...service.sources.values()].some(source => source.preview && source.summary.rowCount > 0)
        ).toBe(true)
    );
    expect(tools.error).toBe('Document update failed');
    views.drawingInput!.click(view, [1, 1]);
    await vi.waitFor(() => expect(tools.error).toBe(''));
});

it('keeps completed angle and ellipse input stopped when reopening the palette', async () => {
    const {docs, service, owners} = documentFixture();
    const views = {
        drawingChanged: new Subject(),
        drawingViewGeometry: new Map(),
        drawingViewBounds: new Map(),
        viewStateChanged: new Subject(),
        setMapLayerVisibility: vi.fn()
    } as unknown as MapViewService;
    const tools = new DrawingToolsService(owners.drawing, service, docs, views, owners.viewSettings);
    disposers.push(() => tools.ngOnDestroy());
    const view = owners.viewSettings.viewIdAt(0);
    for (const mode of ['angle', 'ellipse'] as const) {
        await tools.select(mode);
        for (const point of (mode === 'angle'
            ? [
                  [0, 1],
                  [0, 0],
                  [1, 0]
              ]
            : [
                  [0, 0],
                  [1, 1]
              ]) as [number, number][])
            views.drawingInput!.click(view, point);
        const count = tools.points.length;
        tools.start();
        expect(tools.workspaceOpen).toBe(true);
        expect(tools.active).toBe(false);
        expect(views.drawingInput!.click(view, [2, 2])).toBe(false);
        expect(tools.points).toHaveLength(count);
        tools.backspace();
        tools.start();
        expect(tools.active).toBe(true);
        await tools.clear();
    }
    await tools.close();
});

describe('Phase 0+ working sets and domain dispatch', () => {
    it('recovers an incomplete draft separately from valid GeoJSON and discards it without a saved copy', async () => {
        const first = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(
            first.owners.drawing,
            first.service,
            first.docs,
            views,
            first.owners.viewSettings
        );
        disposers.push(() => tools.ngOnDestroy());
        tools.start();
        views.drawingInput!.click(first.owners.viewSettings.viewIdAt(0), [10, 20]);
        await tools.pause();
        first.docs.flushPersistence();
        const doc = first.docs.activeDocument!;
        expect(JSON.parse(doc.draft).features).toEqual([]);
        expect(doc.pendingObject?.authoring.points).toEqual([[10, 20, 0]]);
        const restored = documentFixture();
        await restored.docs.restore();
        const resumed = new DrawingToolsService(
            restored.owners.drawing,
            restored.service,
            restored.docs,
            views,
            restored.owners.viewSettings
        );
        disposers.push(() => resumed.ngOnDestroy());
        resumed.start();
        await vi.waitFor(() => expect(resumed.points).toEqual([[10, 20, 0]]));
        expect(await restored.docs.save(restored.docs.activeDocument!)).toBe(false);
        await restored.docs.discardCurrent();
        expect(new DrawingStorageService().load().documents).toEqual([]);
    });
    it('saves on confirmation before switch and releases inactive histories', async () => {
        const f = documentFixture();
        const first = await f.docs.create('geojson', 'First', geo('1 1 a\n2 2 b\n'));
        await f.docs.objectEdit(first, [{type: 'set', id: '1', path: '/properties/name', value: 'Edited'}]);
        expect(f.docs.canHistory('undo')).toBe(true);
        const second = await saveAndSwitch(f.docs, f.docs.create('geojson', 'Second', geo('3 3 c\n')));
        expect(first.saved).toBe(true);
        expect(f.docs.dirty(first)).toBe(false);
        expect(f.editors.hasSession(first.sessionId)).toBe(false);
        expect(f.editors.hasSession(second.sessionId)).toBe(true);
        await saveAndSwitch(f.docs, f.docs.openTray(first.mapId));
        expect(second.saved).toBe(true);
        expect(f.editors.hasSession(second.sessionId)).toBe(false);
        expect(f.docs.canHistory('undo')).toBe(false);
        expect(JSON.parse(first.draft).features).toHaveLength(2);
        expect(JSON.parse(first.draft).features[0].properties.name).toBe('Edited');
        const restored = documentFixture();
        await restored.docs.restore();
        expect(restored.docs.activeId).toBe('');
        expect(JSON.parse(restored.docs.documents.get(first.mapId)!.draft).features).toHaveLength(2);
        expect(
            [...restored.docs.documents.values()].filter(d => restored.editors.hasSession(d.sessionId))
        ).toHaveLength(0);
    });
    it('uses actual registry and MCP dispatch for revisions, edits, undo, staged transfer and cancellation', async () => {
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const {McpActionService} = await import('../../../app/action/mcp-action.service');
        const f = documentFixture(),
            registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.docs]);
        const zone = {run: (fn: () => unknown) => fn(), runOutsideAngular: (fn: () => unknown) => fn()};
        const mcp = new McpActionService(
            f.persistence,
            registry,
            zone as never,
            {} as never,
            {clear: vi.fn()} as never,
            {snapshot: {mcpEnabled: true}} as never
        );
        const call = (name: string, args: Record<string, unknown>) =>
            mcp.invokeLocal(name, args, new AbortController().signal) as Promise<any>;
        const workspace = await call('viewer_drawing_workspace', {action: 'new'}),
            mapId = workspace.activeId;
        const first = await call('viewer_drawing_objects', {mapId});
        await call('viewer_drawing_edit', {
            mapId,
            revision: first.revision,
            operations: [
                {
                    type: 'insert',
                    feature: {
                        type: 'Feature',
                        geometry: null,
                        properties: {name: 'Label'},
                        'erdblick:object': 'stable',
                        'erdblick:drawing': {
                            version: 2,
                            kind: 'annotation',
                            points: [[0, 0]],
                            text: 'Plain <b>text</b>'
                        }
                    }
                }
            ]
        });
        const rows = await call('viewer_drawing_objects', {mapId});
        expect(rows.total).toBe(1);
        await expect(
            call('viewer_drawing_edit', {
                mapId,
                revision: first.revision,
                operations: [{type: 'delete', id: rows.rows[0].id}]
            })
        ).rejects.toThrow();
        await call('viewer_drawing_edit', {
            mapId,
            revision: rows.revision,
            operations: [{type: 'delete', id: rows.rows[0].id}]
        });
        await call('viewer_drawing_history', {
            mapId,
            revision: (await call('viewer_drawing_objects', {mapId})).revision,
            direction: 'undo'
        });
        expect((await call('viewer_drawing_objects', {mapId})).rows[0].id).toBe(rows.rows[0].id);
        const text = geo('10 10 imported\n'),
            staged = await call('viewer_drawing_transfer', {
                action: 'begin',
                name: 'Import',
                total: text.length
            });
        await call('viewer_drawing_transfer', {
            action: 'append',
            transferId: staged.transferId,
            offset: 0,
            text
        });
        const imported = await call('viewer_drawing_transfer', {
            action: 'commit',
            transferId: staged.transferId
        });
        expect((await call('viewer_drawing_read', {mapId: imported.mapId})).text).toBe(text);
        const abort = new AbortController();
        abort.abort();
        expect(() => registry.execute('viewer_drawing_workspace', {action: 'new'}, abort.signal)).toThrow();
        mcp.ngOnDestroy();
    });
    it('rejects a transfer with unavailable storage, releases its source and allows retry', async () => {
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const f = documentFixture(),
            registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.docs]);
        const active = await f.docs.create('geojson', 'Current', geo('1 1 current\n'), true);
        const call = (input: Record<string, unknown>) =>
            registry.execute('viewer_drawing_transfer', input) as Promise<any>;
        const text = geo('2 2 imported\n'),
            transfer = await call({action: 'begin', name: 'Imported', total: text.length});
        await call({action: 'append', transferId: transfer.transferId, offset: 0, text});
        const failure = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('Storage unavailable');
        });
        await expect(call({action: 'commit', transferId: transfer.transferId})).rejects.toThrow(
            'Browser copy not updated'
        );
        failure.mockRestore();
        expect(f.docs.activeId).toBe(active.mapId);
        expect(f.docs.documents.size).toBe(1);
        expect(f.service.sources.size).toBe(1);
        expect((await call({action: 'status', transferId: transfer.transferId})).outcome).toBe('staged');
        const imported = await call({action: 'commit', transferId: transfer.transferId});
        expect(imported.outcome).toBe('applied');
        expect(f.docs.activeId).toBe(active.mapId);
        expect(JSON.parse(localStorage.getItem('drawingDocumentData:' + imported.mapId)!).saved).toBe(true);
    });
    it('adds and saves every object in the same standalone document', async () => {
        const f = documentFixture(),
            doc = await f.docs.create('geojson', 'Drawing', geo('1 1 a\n2 2 b\n'));
        await f.docs.objectEdit(doc, [
            {
                type: 'insert',
                feature: {
                    type: 'Feature',
                    geometry: {type: 'Point', coordinates: [3, 3]},
                    properties: {name: 'Third'}
                }
            }
        ]);
        expect(await f.docs.save(doc)).toBe(true);
        expect(f.docs.documents.size).toBe(1);
        const restored = documentFixture();
        await restored.docs.restore();
        expect(restored.docs.activeId).toBe('');
        expect(JSON.parse(restored.docs.documents.get(doc.mapId)!.draft).features).toHaveLength(3);
        expect(Object.keys(localStorage).filter(key => key.startsWith('drawingCollectionData:'))).toEqual([]);
    });
    it('does not append the committed ellipse handle again to its cursor preview', async () => {
        const f = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(
            f.owners.drawing,
            f.service,
            f.docs,
            views,
            f.owners.viewSettings
        );
        disposers.push(() => tools.ngOnDestroy());
        const notice = vi.spyOn(f.docs, 'notify');
        await tools.select('ellipse');
        const view = f.owners.viewSettings.viewIdAt(0);
        views.drawingInput!.click(view, [0, 0]);
        await tools.pause();
        tools.start();
        views.drawingInput!.move(view, [1, 1]);
        await vi.waitFor(() =>
            expect(
                [...f.service.sources.values()].some(source => source.preview && source.summary.rowCount > 0)
            ).toBe(true)
        );
        views.drawingInput!.click(view, [1, 1]);
        await tools.pause();
        expect(tools.error).toBe('');
        expect(notice.mock.calls.filter(([scope, text]) => scope === 'preview' && !!text)).toEqual([]);
    });
});

it('preserves imported altitude during a 2D drag and removes stale handles after deletion', async () => {
    const f = documentFixture();
    const views = {
        drawingChanged: new Subject(),
        drawingViewGeometry: new Map(),
        drawingViewBounds: new Map(),
        viewStateChanged: new Subject(),
        setMapLayerVisibility: vi.fn()
    } as unknown as MapViewService;
    const tools = new DrawingToolsService(f.owners.drawing, f.service, f.docs, views, f.owners.viewSettings);
    disposers.push(() => tools.ngOnDestroy());
    const doc = await f.docs.create(
        'geojson',
        'Height',
        JSON.stringify({type: 'Feature', geometry: {type: 'Point', coordinates: [1, 2, 123]}, properties: {}})
    );
    await f.docs.openTray(doc.mapId);
    const row = (await f.service.rows(doc.mapId, 0, 1))[0];
    await f.docs.objectEdit(doc, [{type: 'author', id: row.id, value: {version: 2, kind: 'ordinary'}}]);
    await tools.editTarget(doc.mapId, row.id);
    const view = f.owners.viewSettings.viewIdAt(0),
        path = tools.handles[0].path;
    expect(
        views.drawingInput!.down(
            view,
            [1, 2, 0],
            false,
            tools.handles.find(handle => handle.path === path)
        )
    ).toBe(true);
    views.drawingInput!.move(view, [3, 4, 0]);
    views.drawingInput!.up(view, [3, 4, 0]);
    await vi.waitFor(() =>
        expect(JSON.parse(doc.draft).features[0].geometry.coordinates).toEqual([3, 4, 123])
    );
    await f.docs.history('undo');
    expect(JSON.parse(doc.draft).features[0].geometry.coordinates).toEqual([1, 2, 123]);
    await f.docs.objectEdit(doc, [{type: 'delete', id: row.id}]);
    await vi.waitFor(() => expect(tools.handles).toEqual([]));
    expect(tools.editing).toBeUndefined();
});

it('cancels prepared native edits before publication without consuming identities', async () => {
    const f = fixture();
    await f.service.create('drawing-test', geo('0 0 retained\n'), 'Retained');
    const original = f.service.sources.get('drawing-test')!.text,
        controller = new AbortController();
    let release!: () => void, prepared!: () => void;
    const waiting = new Promise<void>(resolve => (prepared = resolve)),
        gate = new Promise<void>(resolve => (release = resolve));
    f.request.mockImplementation(async operation => {
        const reply = f.run(operation);
        if (operation.type === 'prepare') {
            prepared();
            await gate;
        }
        return reply;
    });
    const mutation = f.service.change(
        {type: 'append', mapId: 'drawing-test', longitude: 1, latitude: 1, description: 'Cancelled'},
        controller.signal
    );
    await waiting;
    controller.abort();
    release();
    await expect(mutation).rejects.toMatchObject({name: 'AbortError'});
    expect(f.service.sources.get('drawing-test')!.text).toBe(original);
    expect(await f.service.rows('drawing-test', 0, 5)).toHaveLength(1);
    await f.service.change({
        type: 'append',
        mapId: 'drawing-test',
        longitude: 2,
        latitude: 2,
        description: 'Committed'
    });
    expect((await f.service.rows('drawing-test', 0, 5))[1].id).toBe('2');
});

it('rejects stale document targets after confirmed save and switching', async () => {
    const f = documentFixture(),
        first = await f.docs.create('geojson', 'First', geo('0 0 a\n'));
    const target = f.docs.captureTarget()!;
    const second = await saveAndSwitch(f.docs, f.docs.create('geojson', 'Second', geo('1 1 b\n')));
    expect(first.saved).toBe(true);
    expect(f.docs.activeId).toBe(second.mapId);
    expect(() => f.docs.assertTarget({...target, revision: 0})).toThrow();
    await expect(f.docs.history('undo', first.mapId)).rejects.toThrow('active drawing');
    await f.docs.selectObject(second.mapId, '1');
    await f.docs.objectEdit(second, [{type: 'delete', id: '1'}]);
    await f.docs.history('undo');
    expect(await f.service.rows(second.mapId, 0, 5)).toHaveLength(1);
});

it('keeps the active document and continuation when a switch save fails', async () => {
    const f = toolFixture();
    f.tools.start();
    await vi.waitFor(() => expect(f.tools.preparing).toBe(false));
    f.input.click(f.view, [0, 0]);
    f.input.click(f.view, [0.001, 0]);
    await f.tools.pause();
    f.tools.start();
    const first = f.docs.activeDocument!,
        second = await f.docs.create('geojson', 'Second', geo('2 2 b\n'), true, {openEditor: false});
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Full', 'QuotaExceededError');
    });
    const switching = f.docs.openTray(second.mapId);
    await vi.waitFor(() => expect(f.docs.closeDialog).toBe(true));
    await f.docs.saveWorkspace();
    f.docs.saveName = 'First';
    expect(await f.docs.confirmSave()).toBe(false);
    f.docs.cancelSave();
    await expect(switching).rejects.toThrow();
    expect(f.docs.activeId).toBe(first.mapId);
    expect(f.tools.points).toHaveLength(2);
    expect(f.tools.active).toBe(true);
    expect(f.editors.hasSession(second.sessionId)).toBe(false);
    write.mockRestore();
    await saveAndSwitch(f.docs, f.docs.openTray(second.mapId));
    expect(first.saved).toBe(true);
    expect(f.editors.hasSession(first.sessionId)).toBe(false);
});

it('enforces transfer Unicode, encoded-frame and cumulative UTF-8 limits without changing selection', async () => {
    const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
    const f = documentFixture(),
        registry = new AppActionRegistry(f.persistence);
    registry.registerContributors([f.docs]);
    const call = (input: Record<string, unknown>) =>
        registry.execute('viewer_drawing_transfer', input) as Promise<any>;
    const begun = await call({action: 'begin', total: 12_000_000});
    await expect(
        call({action: 'append', transferId: begun.transferId, offset: 0, text: '\ud800'})
    ).rejects.toThrow('Unicode');
    await expect(
        call({action: 'append', transferId: begun.transferId, offset: 0, text: '\u0000'.repeat(16000)})
    ).rejects.toThrow('byte budget');
    const chunk = '界'.repeat(15000);
    let offset = 0;
    while ((offset + chunk.length) * 3 <= 32 * 1024 * 1024) {
        const next = await call({action: 'append', transferId: begun.transferId, offset, text: chunk});
        offset = next.offset;
    }
    await expect(call({action: 'append', transferId: begun.transferId, offset, text: chunk})).rejects.toThrow(
        'byte budget'
    );
    const status = await call({action: 'status', transferId: begun.transferId});
    expect(status.bytes).toBe(offset * 3);
    expect(status.offset).toBeLessThan(12_000_000);
    expect((await call({action: 'cancel', transferId: begun.transferId})).outcome).toBe('not_applied');
    expect(f.docs.activeId).toBe('');
    expect(f.docs.documents.size).toBe(0);
});

it.each([true, false])(
    'moves a selected vertex by destination click with preview hit %s, preserves height and shared history',
    async previewHit => {
        const f = documentFixture();
        const views = {
            drawingChanged: new Subject(),
            drawingViewGeometry: new Map(),
            drawingViewBounds: new Map(),
            viewStateChanged: new Subject(),
            setMapLayerVisibility: vi.fn()
        } as unknown as MapViewService;
        const tools = new DrawingToolsService(
            f.owners.drawing,
            f.service,
            f.docs,
            views,
            f.owners.viewSettings
        );
        disposers.push(() => tools.ngOnDestroy());
        const doc = await f.docs.create(
            'geojson',
            'Click placement',
            JSON.stringify({
                type: 'Feature',
                geometry: {type: 'Point', coordinates: [1, 2, 123]},
                properties: {}
            })
        );
        await f.docs.openTray(doc.mapId);
        const row = (await f.service.rows(doc.mapId, 0, 1))[0];
        await f.docs.objectEdit(doc, [{type: 'author', id: row.id, value: {version: 2, kind: 'ordinary'}}]);
        await tools.editTarget(doc.mapId, row.id);
        const view = f.owners.viewSettings.viewIdAt(0),
            path = tools.handles[0].path;
        await f.docs.selectObject(doc.mapId, row.id, path);
        tools.placeSelectedVertex();
        expect(tools.placingVertex).toBe(true);
        expect(tools.canDeleteFocusedVertex).toBe(false);
        views.drawingInput!.move(view, [3, 4, 0]);
        tools.cancelGesture();
        expect(JSON.parse(doc.draft).features[0].geometry.coordinates).toEqual([1, 2, 123]);
        tools.placeSelectedVertex();
        expect(views.drawingInput!.configuration(view)?.placing).toBe(true);
        if (previewHit) {
            views.drawingInput!.move(view, [3, 4, 0]);
            // The preview handle follows the pointer and can win hit testing at its destination.
            expect(
                views.drawingInput!.down(
                    view,
                    [3, 4, 0],
                    false,
                    tools.handles.find(handle => handle.path === path)
                )
            ).toBe(true);
            views.drawingInput!.up(view, [3, 4, 0]);
        } else expect(views.drawingInput!.click(view, [3, 4, 0])).toBe(true);
        await vi.waitFor(() =>
            expect(JSON.parse(doc.draft).features[0].geometry.coordinates).toEqual([3, 4, 123])
        );
        await vi.waitFor(() =>
            expect(tools.editing?.object.revision).toBe(f.service.sources.get(doc.mapId)!.summary.revision)
        );
        views.drawingInput!.down(
            view,
            [3, 4, 123],
            false,
            tools.handles.find(handle => handle.path === path)
        );
        views.drawingInput!.up(view, [3, 4, 123]);
        await vi.waitFor(() => expect(tools.canDeleteFocusedVertex).toBe(true));
        await tools.deleteSelectedVertex();
        expect(await f.service.rows(doc.mapId, 0, 5)).toEqual([]);
        await f.docs.history('undo');
        expect(await f.service.rows(doc.mapId, 0, 5)).toHaveLength(1);
    }
);

it('edits imported XYZ vertices in either projection without rewriting on view changes', async () => {
    const f = toolFixture();
    const coordinates = [
        [0, 0, 0],
        [0.001, 0, 10],
        [0, 0.001, 20],
        [0, 0, 0]
    ];
    const doc = await f.docs.create(
        'geojson',
        'Tilted import',
        JSON.stringify({
            type: 'Feature',
            geometry: {type: 'Polygon', coordinates: [coordinates]},
            properties: {}
        })
    );
    await f.tools.editTarget(doc.mapId, '1');
    const before = doc.draft;
    expect(f.tools.active).toBe(true);
    f.owners.viewSettings.mode2dState.next(0, false);
    expect(f.tools.compatibleView).toBe(true);
    expect(doc.draft).toBe(before);
    const handle = f.tools.handles[1];
    f.input.down(f.view, handle.position, false, handle);
    f.input.move(f.view, [0.002, 0, 10]);
    await f.input.up(f.view, [0.002, 0, 10]);
    await f.tools.pause();
    expect(JSON.parse(doc.draft).features[0].geometry.coordinates[0][1]).toEqual([0.002, 0, 10]);
});

it('edits one vertex height provisionally and continues the same free 3D polygon', async () => {
    const f = documentFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    const views = {
        drawingChanged: new Subject(),
        drawingViewGeometry: new Map(),
        drawingViewBounds: new Map(),
        viewStateChanged: new Subject(),
        setMapLayerVisibility: vi.fn()
    } as unknown as MapViewService;
    const tools = new DrawingToolsService(f.owners.drawing, f.service, f.docs, views, f.owners.viewSettings);
    disposers.push(() => tools.ngOnDestroy());
    await tools.select('polygon');
    const view = f.owners.viewSettings.viewIdAt(0);
    const points: [[number, number, number], [number, number, number], [number, number, number]] = [
        [11, 48, 125],
        [11.001, 48, 132],
        [11.001, 48.001, 120]
    ];
    for (const p of points) views.drawingInput!.click(view, p);
    await vi.waitFor(() => expect(tools.pendingUpdates).toBe(false));
    const doc = f.docs.activeDocument!,
        before = doc.draft,
        id = JSON.parse(doc.draft).features[0]['erdblick:objectId'];
    expect(f.service.sources.get(doc.mapId)?.hidden).toBe(true);
    expect(tools.points).toEqual(points);
    const handle = tools.handles.find(item => item.path === '/erdblick:drawing/points/1')!;
    views.drawingInput!.down(view, handle.position, false, handle);
    views.drawingInput!.up(view, handle.position);
    tools.beginHeightEdit();
    tools.previewHeight(150);
    expect(doc.draft).toBe(before);
    tools.cancelHeightEdit();
    expect(tools.points).toEqual(points);
    tools.beginHeightEdit();
    tools.previewHeight(147);
    await tools.applyHeightEdit();
    expect(tools.points).toEqual([points[0], [11.001, 48, 147], points[2]]);
    views.drawingInput!.click(view, [11, 48.001, 140]);
    await tools.pause();
    const feature = JSON.parse(doc.draft).features[0];
    expect(feature['erdblick:objectId']).toBe(id);
    expect(feature['erdblick:drawing'].points).toHaveLength(4);
    expect(feature['erdblick:drawing'].surface).toBeUndefined();
    expect(
        JSON.parse(coreLib.drawingEvaluate(JSON.stringify({authoring: feature['erdblick:drawing']}))).surface
            .triangles.length
    ).toBeGreaterThan(0);
    expect(tools.areaSquareMeters).toBeGreaterThan(0);
    expect(await f.docs.save(f.docs.activeDocument!)).toBe(true);
    expect(f.service.sources.get(doc.mapId)?.hidden).toBe(false);
});

it('centers accepted geometry while cancelling only a provisional height edit and keeping continuation', async () => {
    const f = toolFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    const move = vi.fn();
    f.views.moveToRectangleTopic.subscribe(move);
    await f.tools.select('polyline');
    f.input.click(f.view, [11, 48, 125]);
    f.input.click(f.view, [11.001, 48, 130]);
    await vi.waitFor(() => expect(f.tools.pendingUpdates).toBe(false));
    const doc = f.docs.activeDocument!,
        before = doc.draft,
        id = (await f.service.rows(doc.mapId, 0, 1))[0].id;
    f.tools.beginHeightEdit();
    f.tools.previewHeight(200);
    expect(f.tools.heightEdit).toBeDefined();
    await f.tools.fitObject(doc.mapId, id, f.view);
    expect(move).toHaveBeenCalledOnce();
    expect(f.tools.heightEdit).toBeUndefined();
    expect(f.tools.active).toBe(true);
    expect(doc.draft).toBe(before);
    f.input.click(f.view, [11.002, 48, 140]);
    await f.tools.pause();
    expect((await f.service.rows(doc.mapId, 0, 1))[0].id).toBe(id);
    expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].points).toHaveLength(3);
});

it('recovers incomplete XYZ controls without placement preset state', async () => {
    const f = toolFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    await f.tools.select('polygon');
    f.input.click(f.view, [11, 48, 125]);
    f.input.click(f.view, [11.001, 48, 132]);
    await f.tools.pause();
    f.docs.flushPersistence();
    const pending = f.docs.activeDocument!.pendingObject!;
    expect(pending.authoring.points).toHaveLength(2);
    expect(pending).not.toHaveProperty('placement');
    const restored = toolFixture();
    restored.owners.viewSettings.mode2dState.next(0, false);
    await restored.docs.restore();
    restored.tools.start();
    await vi.waitFor(() => expect(restored.tools.points).toHaveLength(2));
    restored.input.click(restored.view, [11, 48.001, 140]);
    await restored.tools.pause();
    const author = JSON.parse(restored.docs.activeDocument!.draft).features[0]['erdblick:drawing'];
    expect(author.points).toEqual([
        [11, 48, 125],
        [11.001, 48, 132],
        [11, 48.001, 140]
    ]);
    expect(author.plane).toBeUndefined();
    expect(author.space).toBeUndefined();
});

it('rejects removed placement and plane API fields', async () => {
    const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
    const f = toolFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    const registry = new AppActionRegistry(f.persistence);
    registry.registerContributors([f.tools]);
    await registry.execute('viewer_drawing_tool', {action: 'start', mode: 'polygon', viewId: f.view});
    f.input.click(f.view, [11, 48, 125]);
    await f.tools.pause();
    expect(() => registry.execute('viewer_drawing_tool', {action: 'configure', elevation: 147})).toThrow();
    expect(() =>
        registry.execute('viewer_drawing_tool', {
            action: 'configure',
            plane: {method: 'horizontal', origin: [11, 48, 0]}
        })
    ).toThrow();
    expect(f.tools.points).toEqual([[11, 48, 125]]);
});

describe('Independent native preview publication', () => {
    const request = (cursor: number, visible = true) =>
        JSON.stringify({
            authoring: {version: 2, kind: 'polyline', points: [[11, 48, 100]]},
            cursor: [cursor, 48, 100],
            visible,
            color: '#2266cc',
            toleranceMeters: 20
        });

    it('delivers preview and commit subsets in their mutation reply without a filter round trip', async () => {
        const f = fixture();
        for (const preview of [true, false]) {
            const mapId = preview ? 'preview' : 'document';
            await f.service.create(mapId, EMPTY_DRAWING, mapId, preview);
            const deliveries: TileSubsetDelivery[] = [];
            const ref = f.service.subscribe({...definition, mapId}, coverage, {
                onTile: tile => {
                    deliveries.push(tile);
                    return {status: 'accepted', valueVersion: deliveries.length};
                }
            });
            await vi.waitFor(() => expect(deliveries).toHaveLength(1));
            f.request.mockClear();
            for (let i = 0; i < 2; ++i) {
                if (preview) await f.service.updatePreview(mapId, request(12 + i), () => true);
                else await f.service.change({type: 'replace', mapId, text: geo(`${i} 0 point`)});
                expect(deliveries).toHaveLength(2 + i);
                expect(deliveries.at(-1)!.generation).toBe(ref.generation);
                expect(ref.pendingPartitionCount).toBe(0);
                const tile = uint8ArrayToWasmOrThrow(
                    bytes => f.parser.readTileSubsetLayer(bytes),
                    deliveries.at(-1)!.blob
                );
                expect(tile.numEntries()).toBeGreaterThan(0);
                tile.delete();
            }
            expect(f.request.mock.calls.some(([operation]) => operation.type === 'filter')).toBe(false);
        }
    });

    it.each(['replace', 'release', 'suspend'] as const)(
        'rejects batched subsets after subscription %s',
        async change => {
            const f = fixture();
            await f.service.create('preview', EMPTY_DRAWING, 'Preview', true);
            const deliveries: TileSubsetDelivery[] = [];
            const ref = f.service.subscribe({...definition, mapId: 'preview'}, coverage, {
                onTile: tile => {
                    deliveries.push(tile);
                    return {status: 'accepted', valueVersion: deliveries.length};
                }
            });
            await vi.waitFor(() => expect(deliveries).toHaveLength(1));
            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });
            f.request.mockImplementationOnce(async operation => {
                const reply = f.run(operation);
                await gate;
                return reply;
            });
            const pending = f.service.updatePreview('preview', request(12), () => true);
            if (change === 'replace')
                ref.replace(
                    {
                        ...definition,
                        mapId: 'preview',
                        channels: [
                            {
                                ...definition.channels[0],
                                featureFilter: 'false'
                            }
                        ]
                    },
                    coverage
                );
            else ref[change]();
            release();
            await pending;
            if (change === 'replace') {
                await vi.waitFor(() => expect(deliveries.length).toBeGreaterThan(1));
                for (const delivery of deliveries.slice(1)) expect(delivery.numEntries).toBe(0);
            } else expect(deliveries).toHaveLength(1);
        }
    );

    it('rejects retired worker results before refreshing subscriptions or readouts', async () => {
        const f = fixture();
        const source = await f.service.create('preview', EMPTY_DRAWING, 'Preview', true);
        await f.service.updatePreview('preview', request(12), () => true);
        const accepted = source.summary,
            dictionaryCalls = f.maps.installVirtualDictionary.mock.calls.length;
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        f.request.mockImplementationOnce(async operation => {
            const reply = f.run(operation);
            await gate;
            return reply;
        });
        let current = true;
        const pending = f.service.updatePreview('preview', request(13), () => current);
        current = false;
        release();
        expect(await pending).toBeUndefined();
        expect(source.summary).toBe(accepted);
        expect(f.maps.installVirtualDictionary).toHaveBeenCalledTimes(dictionaryCalls);
        await f.service.updatePreview('preview', request(14, false), () => true);
        expect(source.summary.rowCount).toBe(0);
        expect(source.text).toBe(EMPTY_DRAWING);
    });

    it('restores a preview in its own worker and leaves accepted documents alone', async () => {
        const f = fixture();
        await f.service.create('document', geo('0 0 saved'), 'Document');
        await f.service.create('preview', EMPTY_DRAWING, 'Preview', true);
        await f.service.updatePreview('preview', request(12), () => true);
        f.request.mockImplementationOnce(async () => {
            f.crash(true);
            throw new DrawingWorkerStoppedError('stopped');
        });
        const reply = await f.service.updatePreview('preview', request(12.1), () => true);
        expect(reply?.metrics?.lengthMeters).toBeGreaterThan(70000);
        expect(f.maps.removeVirtualSource).toHaveBeenCalledWith('preview', true);
        expect(f.maps.removeVirtualSource).not.toHaveBeenCalledWith('document', true);
        expect(f.maps.registerVirtualSource.mock.calls.at(-1)![0]).toMatchObject({
            renderLane: 'drawing-preview',
            transient: true
        });
        expect((await f.service.rows('document', 0, 1))[0].description).toBe('saved');
    });

    it('never uses a preview update to replace an accepted GeoJSON document', async () => {
        const f = fixture();
        await f.service.create('document', EMPTY_DRAWING, 'Document');
        expect(() => f.run({type: 'preview', mapId: 'document', text: request(12)})).toThrow('transient');
    });

    it('does not restart a worker after its owner is destroyed during recovery', async () => {
        const f = fixture();
        await f.service.create('preview', EMPTY_DRAWING, 'Preview', true);
        await f.service.updatePreview('preview', request(12), () => true);
        let requestsAtClose = 0;
        f.service.recovered.subscribe(() => {
            f.service.ngOnDestroy();
            requestsAtClose = f.request.mock.calls.length;
        });
        f.request.mockImplementationOnce(async () => {
            f.crash(true);
            throw new DrawingWorkerStoppedError('stopped');
        });
        await expect(f.service.updatePreview('preview', request(13), () => true)).rejects.toThrow('closed');
        expect(f.request.mock.calls.length).toBe(requestsAtClose);
    });

    it.each(['Escape', 'mode change'])(
        'coalesces cursor work and rejects a delayed tail after %s',
        async reason => {
            const f = documentFixture();
            const views = {
                drawingChanged: new Subject(),
                drawingViewGeometry: new Map(),
                drawingViewBounds: new Map(),
                viewStateChanged: new Subject(),
                setMapLayerVisibility: vi.fn()
            } as unknown as MapViewService;
            const tools = new DrawingToolsService(
                f.owners.drawing,
                f.service,
                f.docs,
                views,
                f.owners.viewSettings
            );
            disposers.push(() => tools.ngOnDestroy());
            await tools.select('distance');
            const view = f.owners.viewSettings.viewIdAt(0);
            views.drawingInput!.click(view, [0, 0]);
            views.drawingInput!.click(view, [0.001, 0]);
            await tools.pause();
            tools.start();
            const evaluate = vi.spyOn(coreLib, 'drawingEvaluate');
            const handles = vi.fn();
            views.drawingChanged.subscribe(handles);
            const update = f.service.updatePreview.bind(f.service);
            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });
            const spy = vi.spyOn(f.service, 'updatePreview').mockImplementationOnce(async (...args) => {
                await gate;
                return update(...args);
            });
            for (let i = 0; i < 100; ++i) views.drawingInput!.move(view, [0.002 + i / 100000, 0]);
            await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
            expect(evaluate).not.toHaveBeenCalled();
            if (reason === 'Escape') tools.finish();
            else {
                f.owners.viewSettings.mode2dState.next(0, false);
                views.viewStateChanged.next(ViewRecalculationReason.Viewport);
            }
            release();
            await tools.pause();
            expect(tools.tailMeters).toBe(0);
            expect(tools.active).toBe(false);
            expect(evaluate.mock.calls).toHaveLength(reason === 'Escape' ? 0 : 1);
            expect(
                evaluate.mock.calls.every(
                    ([request]) => JSON.parse(String(request)).action === 'segment-handles'
                )
            ).toBe(true);
            expect(handles.mock.calls.length).toBeLessThan(10);
            expect([...f.service.sources.values()].find(source => source.preview)?.summary.rowCount).toBe(0);
            expect(tools.totalMeters).toBeGreaterThan(100);
        }
    );
});

/** Authored controls and ordinary imports deliberately coexist in one editing document. */
function helperSource(): string {
    const source: any = {
        type: 'FeatureCollection',
        foreign: 'exact-foreign-integer',
        features: [
            {
                type: 'Feature',
                properties: {name: 'Ring'},
                geometry: null,
                'erdblick:drawing': {
                    version: 2,
                    kind: 'polygon',
                    points: [
                        [0, 0, 10],
                        [0.001, 0, 20],
                        [0, 0.001, 30]
                    ]
                }
            },
            {
                type: 'Feature',
                properties: {name: 'Label'},
                geometry: null,
                'erdblick:drawing': {
                    version: 2,
                    kind: 'annotation',
                    text: 'Original label',
                    points: [[0.002, 0.002, 75]]
                }
            },
            {
                type: 'Feature',
                properties: {name: 'Imported'},
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        [
                            [0.01, 0, 1],
                            [0.02, 0, 2],
                            [0.02, 0.01, 3],
                            [0.01, 0, 1]
                        ]
                    ]
                }
            }
        ]
    };
    for (const feature of source.features)
        if (feature['erdblick:drawing']) {
            const result = JSON.parse(
                coreLib.drawingEvaluate(JSON.stringify({authoring: feature['erdblick:drawing']}))
            );
            feature.geometry = result.geometry;
            feature['erdblick:drawing'] = result.authoring;
        }
    return JSON.stringify(source).replace('"exact-foreign-integer"', '9223372036854775807');
}

describe('Shared drawing helpers and native control rows', () => {
    it('suppresses helpers across selections and Enter while retaining editing and annotation creation', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        await f.tools.editTarget(doc.mapId, '1');
        await f.tools.openSelectedHelpers();
        expect(f.tools.helpers.hasOpen).toBe(true);
        f.tools.setEditingPopovers(false);
        const focus = vi.fn(),
            subscription = f.tools.helpers.focusRequested.subscribe(focus),
            before = doc.draft;
        for (const target of [
            {mapId: doc.mapId, objectId: '1', kind: 'object' as const, path: ''},
            {mapId: doc.mapId, objectId: '1', kind: 'vertex' as const, path: '/erdblick:drawing/points/0'},
            {mapId: doc.mapId, objectId: '1', kind: 'segment' as const, path: 'segment/0'},
            {mapId: doc.mapId, objectId: '2', kind: 'annotation' as const, path: '/erdblick:drawing/text'}
        ]) {
            await f.docs.selectTarget(target);
            await f.tools.openSelectedHelpers();
            expect(f.tools.helpers.hasOpen).toBe(false);
            expect(f.tools.active).toBe(true);
            expect(f.tools.handles.length).toBeGreaterThan(0);
        }
        expect(focus).not.toHaveBeenCalled();
        expect(doc.draft).toBe(before);
        f.tools.setEditingPopovers(true);
        expect(f.tools.helpers.hasOpen).toBe(true);
        f.tools.setEditingPopovers(false);
        await f.tools.select('annotation');
        f.input.click(f.view, [11, 48, 0]);
        expect(f.tools.annotationPrompt).toBe(true);
        subscription.unsubscribe();
    });

    it('requires pending helper fields to be resolved before hiding popovers', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        await f.tools.editTarget(doc.mapId, '2');
        await f.tools.openSelectedHelpers();
        await vi.waitFor(() => expect(f.tools.helpers.helper?.loading).toBe(false));
        const helper = f.tools.helpers.helper!,
            row = helper.rows[0],
            before = doc.draft;
        f.tools.helpers.inputText(doc.mapId, '2', helper.revision, row, 'Unapplied label');
        expect(() => f.tools.setEditingPopovers(false)).toThrow('Apply or reset');
        expect(f.owners.drawing.editingPopovers.value).toBe(true);
        expect(f.tools.helpers.helper).toBe(helper);
        expect(doc.draft).toBe(before);
        expect(f.tools.helpers.draftText).toContain('Unapplied label');
        f.tools.helpers.cancel();
        f.tools.setEditingPopovers(false);
        expect(f.tools.helpers.hasOpen).toBe(false);
        await saveAndSwitch(f.docs, f.tools.newDocument());
        expect(f.owners.drawing.editingPopovers.value).toBe(false);
    });

    it('selects imported vertices into editing without inserting authoring metadata', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        const before = doc.draft;
        await f.tools.editTarget(doc.mapId, '3', {active: false});
        const handle = f.tools.handles[0];
        expect(handle.path).toBe('/geometry/coordinates/0/0');
        f.owners.drawing.trayCollapsed.next(true);
        f.input.down(f.view, handle.position, false, handle);
        f.input.move(f.view, [0.03, 0.03]);
        f.input.up(f.view, [0.03, 0.03]);
        await vi.waitFor(() => expect(f.docs.selectedPath).toBe(handle.path));
        await vi.waitFor(() => expect(f.owners.drawing.trayCollapsed.value).toBe(false));
        expect(f.tools.workspaceOpen).toBe(true);
        expect(doc.draft).toBe(before);
        expect(f.tools.active).toBe(true);
        expect(f.tools.helpers.hasOpen).toBe(true);
        expect(f.tools.editing?.readOnly).toBe(false);
        await f.tools.openSelectedHelpers();
        await vi.waitFor(() => expect(f.tools.helpers.helper!.rows.length).toBe(1));
        expect(f.tools.active).toBe(true);
        expect(doc.draft).toBe(before);
        expect(f.tools.editing?.readOnly).toBe(false);
        expect(JSON.parse(doc.draft).features[2]['erdblick:drawing']).toBeUndefined();
        f.tools.escape();
        expect(f.tools.helpers.hasOpen).toBe(false);
        expect(f.docs.selectedPath).toBe(handle.path);
        expect(f.tools.active).toBe(true);
        f.tools.escape();
        expect(f.tools.active).toBe(false);
        await f.tools.openSelectedHelpers();
        expect(f.tools.helpers.hasOpen).toBe(true);
    });

    it('replaces the object helper on a Shift vertex click and commits one exact field transaction', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        await f.tools.editTarget(doc.mapId, '1');
        await f.tools.openSelectedHelpers();
        const parent = f.tools.helpers.helper,
            vertex = f.tools.handles.find(handle => handle.path === '/erdblick:drawing/points/0')!;
        f.input.down(f.view, vertex.position, true, vertex);
        f.input.up(f.view, vertex.position);
        await vi.waitFor(() => expect(f.docs.selectedPath).toBe(vertex.path));
        await vi.waitFor(() => expect(f.tools.helpers.helper?.loading).toBe(false));
        const fields = f.tools.helpers,
            child = fields.helper!,
            row = child.rows[0],
            before = doc.draft,
            edit = vi.spyOn(f.docs, 'objectEdit');
        expect(child).not.toBe(parent);
        expect(child.target.kind).toBe('vertex');
        fields.input(doc.mapId, '1', child.revision, row, row.fields[0].path, 0, '0.000123456789012345');
        fields.input(doc.mapId, '1', child.revision, row, row.fields[0].path, 2, '-4.25');
        expect(doc.draft).toBe(before);
        await fields.apply();
        expect(edit).toHaveBeenCalledTimes(1);
        expect(doc.draft).toContain('9223372036854775807');
        expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].points[0]).toEqual([
            0.000123456789012345, 0, -4.25
        ]);
        await f.docs.history('undo');
        expect(doc.draft).toBe(before);
    });

    it('applies valid fields before Save/switch and retains invalid fields when switching fails', async () => {
        const f = documentFixture(),
            first = await f.docs.create('geojson', 'First', helperSource()),
            fields = new DrawingHelpersController(f.docs, () => true);
        disposers.push(() => fields.destroy());
        const second = await f.docs.create('geojson', 'Second', geo('2 3 second'), true, {openEditor: false});
        const page = await f.service.controls(first.mapId, {id: '2'}),
            row = page.entries[0];
        await f.docs.selectTarget({mapId: first.mapId, objectId: '2', kind: 'annotation', path: row.path});
        fields.openSelection();
        fields.inputText(first.mapId, '2', page.revision, row, 'Saved label');
        expect(f.docs.dirty(first)).toBe(true);
        expect(await f.docs.save(first)).toBe(true);
        expect(f.docs.dirty(first)).toBe(false);
        const next = await f.service.controls(first.mapId, {id: '2'});
        fields.input(first.mapId, '2', next.revision, next.entries[0], row.fields[0].path, 1, '-');
        await expect(f.docs.selectDocument(second.mapId)).rejects.toThrow('finite number');
        expect(f.docs.activeId).toBe(first.mapId);
        expect(fields.pending(first.mapId)).toBe(true);
        expect(fields.hasOpen).toBe(true);
        fields.input(first.mapId, '2', next.revision, next.entries[0], row.fields[0].path, 1, '0.004');
        await saveAndSwitch(f.docs, f.docs.selectDocument(second.mapId));
        expect(fields.hasOpen).toBe(false);
        expect(f.docs.activeId).toBe(second.mapId);
        expect(
            JSON.parse(f.service.sources.get(first.mapId)!.text).features[1]['erdblick:drawing'].points[0][1]
        ).toBe(0.004);
        expect(JSON.parse(localStorage.getItem('drawingDocumentData:' + first.mapId)!).source).toContain(
            'Saved label'
        );
    });

    it('retains invalid/stale drafts and never lets a conflicting operation silently discard them', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        await f.tools.editTarget(doc.mapId, '2');
        await f.tools.openSelectedHelpers();
        await vi.waitFor(() => expect(f.tools.helpers.helper!.rows).toHaveLength(1));
        const fields = f.tools.helpers,
            helper = fields.helper!,
            row = helper.rows[0];
        fields.inputText(doc.mapId, '2', helper.revision, row, '界'.repeat(1366));
        await expect(fields.apply()).rejects.toThrow('UTF-8');
        expect(f.input.down(f.view, [0.002, 0.002, 75], false, f.tools.handles[0])).toBe(true);
        expect(f.input.configuration(f.view)?.capturing).toBe(false);
        await expect(
            f.docs.objectEdit(doc, [{type: 'set', id: '2', path: '/properties/name', value: 'Conflicting'}])
        ).rejects.toThrow('pending fields');
        fields.inputText(doc.mapId, '2', helper.revision, row, 'Keep this correction');
        f.editors.updateSessionSource(
            doc.sessionId,
            doc.draft.replace('Original label', 'Externally edited')
        );
        await f.docs.validate(doc);
        await expect(fields.apply()).rejects.toThrow('changed');
        expect(fields.text(doc.mapId, '2', row)).toBe('Keep this correction');
        f.tools.helpers.dismiss();
        expect(fields.pending(doc.mapId)).toBe(false);
        expect(doc.draft).toContain('Externally edited');
    });

    it('adds closing polygon curves and safely invalidates changed child addresses', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        await f.tools.editTarget(doc.mapId, '1');
        await f.docs.selectTarget({mapId: doc.mapId, objectId: '1', kind: 'segment', path: 'segment/2'});
        await f.tools.openSelectedHelpers();
        await vi.waitFor(() => expect(f.tools.helpers.helper!.rows).toHaveLength(1));
        const helper = f.tools.helpers.helper!,
            row = helper.rows[0];
        expect(row.curve).toEqual({index: 2, enabled: false});
        await f.tools.helpers.action(doc.mapId, '1', helper.revision, row, 'curve');
        expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].curves['2']).toHaveLength(2);
        expect(f.docs.selection.primary).toMatchObject({kind: 'object', objectId: '1'});
        await f.docs.history('undo');
        expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].curves).toBeUndefined();
    });

    it('keeps one native transaction and immediate helper fields while the selected label is dragged', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource());
        await f.tools.editTarget(doc.mapId, '2');
        const label = f.tools.handles[0];
        await f.docs.selectTarget({mapId: doc.mapId, objectId: '2', kind: 'annotation', path: label.path});
        await f.tools.openSelectedHelpers();
        await vi.waitFor(() => expect(!f.tools.helpers.helper?.loading).toBe(true));
        const edits = vi.spyOn(f.docs, 'objectEdit'),
            requests = vi.spyOn(f.service, 'controls');
        f.input.down(f.view, label.position, false, label);
        f.input.move(f.view, [0.0025, 0.0025, 90]);
        f.input.up(f.view, [0.0025, 0.0025, 90]);
        await vi.waitFor(() =>
            expect(JSON.parse(doc.draft).features[1]['erdblick:drawing'].points[0]).toEqual([
                0.0025, 0.0025, 75
            ])
        );
        expect(edits).toHaveBeenCalledTimes(1);
        expect(f.docs.selection.primary?.kind).toBe('annotation');
        await vi.waitFor(() => expect(f.tools.pendingUpdates).toBe(false));
        const current = f.tools.handles[0];
        requests.mockClear();
        f.input.down(f.view, current.position, false, current);
        for (let i = 0; i < 20; i++) f.input.move(f.view, [0.0025 + i * 0.00001, 0.0025, 75]);
        await new Promise(resolve => requestAnimationFrame(resolve));
        const helper = f.tools.helpers.helper!,
            row = helper.rows[0];
        expect(Number(f.tools.helpers.values(doc.mapId, '2', row, row.fields[0].path)[0])).toBeCloseTo(
            0.00269,
            9
        );
        expect(requests).not.toHaveBeenCalled();
        f.tools.escape();
        expect(f.input.configuration(f.view)?.capturing).toBe(false);
        expect(f.docs.selection.primary?.kind).toBe('annotation');
    });

    it('uses the same typed selection and control descriptors through automation, including closure aliases', async () => {
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Helpers', helperSource()),
            registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.docs, f.tools]);
        const revision = f.service.sources.get(doc.mapId)!.summary.revision;
        const targets: DrawingTarget[] = [
            {mapId: doc.mapId, objectId: '3', kind: 'vertex', path: '/geometry/coordinates/0/3'},
            {mapId: doc.mapId, objectId: '2', kind: 'annotation', path: '/erdblick:drawing/text'}
        ];
        const result: any = await registry.execute('viewer_drawing_presentation', {
            action: 'select',
            viewId: f.view,
            revision,
            target: targets[0]
        });
        expect(result.selection.path).toBe('/geometry/coordinates/0/0');
        expect(result.active).toBe(true);
        expect(result.helperOpen).toBe(true);
        await registry.execute('viewer_drawing_presentation', {
            action: 'select',
            revision,
            target: targets[1]
        });
        expect(f.tools.helpers.helper?.target.kind).toBe('annotation');
        const controls: any = await registry.execute('viewer_drawing_branch', {
            mapId: doc.mapId,
            objectId: '1',
            revision,
            controls: true,
            count: 2
        });
        expect(controls.branch.entries).toHaveLength(2);
        expect(controls.branch.nextOffset).toBe(2);
        await expect(
            registry.execute('viewer_drawing_presentation', {
                action: 'select',
                revision: revision + 1,
                target: targets[0]
            })
        ).rejects.toThrow();
        expect(() =>
            registry.execute('viewer_drawing_presentation', {action: 'select', revision, targets})
        ).toThrow();
        expect(f.docs.selection.primary?.kind).toBe('annotation');
        expect(f.service.sources.get(doc.mapId)!.summary.revision).toBe(revision);
    });
});

it('discards unapplied fields through the direct Editor boundary even when accepted text already equals its saved baseline', async () => {
    const f = toolFixture(),
        doc = await f.docs.create('geojson', 'Saved', helperSource(), true);
    await f.tools.editTarget(doc.mapId, '2');
    await f.tools.openSelectedHelpers();
    await vi.waitFor(() => expect(f.tools.helpers.helper!.rows).toHaveLength(1));
    const helper = f.tools.helpers.helper!,
        row = helper.rows[0];
    f.tools.helpers.inputText(doc.mapId, '2', helper.revision, row, 'Do not save this');
    expect(f.docs.dirty(doc)).toBe(true);
    await f.docs.discard(doc);
    expect(f.tools.helpers.pending(doc.mapId)).toBe(false);
    expect(f.docs.dirty(doc)).toBe(false);
    expect(await f.docs.save(doc)).toBe(true);
    expect(doc.draft).not.toContain('Do not save this');
});

it('never applies a toolbar segment action to another object after a different helper becomes primary', async () => {
    const f = toolFixture(),
        doc = await f.docs.create('geojson', 'Helpers', helperSource());
    await f.docs.objectEdit(doc, [
        {
            type: 'insert',
            feature: {
                type: 'Feature',
                properties: {name: 'Second path'},
                geometry: null,
                'erdblick:drawing': {
                    version: 2,
                    kind: 'polyline',
                    points: [
                        [0.01, 0, 1],
                        [0.02, 0, 2]
                    ]
                }
            }
        }
    ]);
    const first: DrawingTarget = {mapId: doc.mapId, objectId: '1', kind: 'segment', path: 'segment/0'};
    await f.docs.selectTarget(first);
    await f.docs.selectTarget({mapId: doc.mapId, objectId: '4', kind: 'object', path: ''});
    await f.tools.openSelectedHelpers();
    expect(f.tools.editing?.object.id).toBe('4');
    await f.docs.selectTarget(first);
    const before = doc.draft;
    expect(f.tools.selectedSegment).toBeUndefined();
    await f.tools.curveSegment(true);
    expect(doc.draft).toBe(before);
});

it('previews a plain imported ring drag without writing authoring metadata', async () => {
    const f = toolFixture(),
        doc = await f.docs.create('geojson', 'Imported', helperSource());
    await f.tools.editTarget(doc.mapId, '3');
    const before = doc.draft,
        handle = f.tools.handles[0],
        notice = vi.spyOn(f.docs, 'notify');
    f.input.down(f.view, handle.position, false, handle);
    f.input.move(f.view, [0.009, 0.001, 1]);
    await vi.waitFor(() =>
        expect(
            [...f.service.sources.values()].some(source => source.preview && source.summary.rowCount > 0)
        ).toBe(true)
    );
    expect(doc.draft).toBe(before);
    expect(notice.mock.calls.filter(([scope, text]) => scope === 'preview' && !!text)).toEqual([]);
    f.input.up(f.view, [0.009, 0.001, 1]);
    await f.tools.pause();
    const feature = JSON.parse(doc.draft).features[2];
    expect(feature['erdblick:drawing']).toBeUndefined();
    expect(feature.geometry.coordinates[0][0]).toEqual([0.009, 0.001, 1]);
    expect(feature.geometry.coordinates[0].at(-1)).toEqual([0.009, 0.001, 1]);
});

it('changes ellipse height atomically from either shared control, including delta and undo', async () => {
    const f = toolFixture(),
        evaluated = JSON.parse(
            coreLib.drawingEvaluate(
                JSON.stringify({
                    authoring: {
                        version: 2,
                        kind: 'ellipse',
                        points: [
                            [0, 0, 20],
                            [0.001, 0.001, 20]
                        ]
                    }
                })
            )
        );
    const doc = await f.docs.create(
        'geojson',
        'Ellipse',
        JSON.stringify({
            type: 'Feature',
            properties: {},
            geometry: evaluated.geometry,
            'erdblick:drawing': evaluated.authoring
        })
    );
    const fields = f.tools.helpers,
        before = doc.draft,
        edits = vi.spyOn(f.docs, 'objectEdit');
    for (const index of [0, 1]) {
        const page = await f.service.controls(doc.mapId, {id: '1'}),
            row = page.entries[index];
        fields.inputDelta(doc.mapId, '1', page.revision, row, row.fields[0].path, '5.25');
        await fields.apply();
        expect(
            (await f.service.branch(doc.mapId, {id: '1', editing: true})).object!.feature[
                'erdblick:drawing'
            ]!.points!.map(point => point[2])
        ).toEqual([25.25, 25.25]);
        await f.docs.history('undo');
        expect(doc.draft).toBe(before);
    }
    expect(edits).toHaveBeenCalledTimes(2);
});

describe('Shared shape editing feedback', () => {
    it('can change tools after placing and editing a single point', async () => {
        const f = toolFixture();
        await f.tools.select('point');
        f.input.click(f.view, [0, 0]);
        await f.tools.pause();
        await f.tools.openSelectedHelpers();
        await f.tools.select('pen');
        expect(f.tools.mode).toBe('pen');
        expect(f.tools.active).toBe(true);
        expect(f.tools.points).toHaveLength(0);
        expect(await f.service.rows(f.docs.activeId, 0, 10)).toHaveLength(1);
    });
    for (const space of ['2d', '3d'])
        it.each(['point', 'polyline', 'ellipse'])(
            'edits %s controls with live fields, height and one undo in ' + space,
            async kind => {
                const f = toolFixture();
                f.owners.viewSettings.mode2dState.next(0, space === '2d');
                const points =
                    kind === 'point'
                        ? [[0, 0, 20]]
                        : kind === 'ellipse'
                          ? [
                                [0, 0, 20],
                                [0.001, 0.001, 20]
                            ]
                          : [
                                [0, 0, 20],
                                [0.001, 0, 30],
                                [0.002, 0.001, 35]
                            ];
                const evaluated = JSON.parse(
                    coreLib.drawingEvaluate(JSON.stringify({authoring: {version: 2, kind, points}}))
                );
                const doc = await f.docs.create(
                    'geojson',
                    'Shape',
                    JSON.stringify({
                        type: 'Feature',
                        properties: {},
                        geometry: evaluated.geometry,
                        'erdblick:drawing': evaluated.authoring
                    }),
                    true,
                    {openEditor: false}
                );
                const before = doc.draft;
                await f.tools.editTarget(doc.mapId, '1', {active: false});
                await f.tools.openSelectedHelpers();
                await vi.waitFor(() => expect(f.tools.helpers.helper?.loading).toBe(false));
                const helper = f.tools.helpers.helper!,
                    row = helper.rows[0],
                    handle = f.tools.handles[0];
                const edits = vi.spyOn(f.docs, 'objectEdit'),
                    reads = vi.spyOn(f.service, 'controls');
                f.input.down(f.view, handle.position, false, handle);
                f.input.move(f.view, [0.0001, 0.0002, 55]);
                await new Promise(resolve => requestAnimationFrame(resolve));
                const expected = [0.0001, 0.0002, space === '2d' ? 20 : 55];
                expect(f.tools.helpers.values(doc.mapId, '1', row, row.fields[0].path).map(Number)).toEqual(
                    expected
                );
                expect(reads).not.toHaveBeenCalled();
                expect(edits).not.toHaveBeenCalled();
                if (kind === 'ellipse') {
                    expect(f.tools.displayHandles[1].position[2]).toBe(expected[2]);
                    expect(
                        Number(
                            f.tools.helpers.values(
                                doc.mapId,
                                '1',
                                helper.rows[1],
                                helper.rows[1].fields[0].path
                            )[2]
                        )
                    ).toBe(expected[2]);
                }
                f.input.up(f.view, expected as [number, number, number]);
                await vi.waitFor(() =>
                    expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].points[0]).toEqual(expected)
                );
                expect(edits).toHaveBeenCalledTimes(1);
                await f.tools.pause();
                await f.docs.history('undo');
                expect(doc.draft).toBe(before);
                if (space === '3d') {
                    await f.tools.editTarget(doc.mapId, '1');
                    await f.docs.selectTarget({
                        mapId: doc.mapId,
                        objectId: '1',
                        kind: 'vertex',
                        path: handle.path
                    });
                    expect(f.tools.heightTarget?.path).toBe(handle.path);
                    f.tools.beginHeightEdit();
                    f.tools.previewHeight(80);
                    await vi.waitFor(() => expect(f.tools.heightEdit?.position[2]).toBe(80));
                    f.tools.cancelHeightEdit();
                    expect(doc.draft).toBe(before);
                }
            }
        );

    it('uses the central diamond helper for either individually selected curve control', async () => {
        const f = toolFixture(),
            doc = await f.docs.create(
                'geojson',
                'Curve',
                JSON.stringify({
                    type: 'Feature',
                    properties: {},
                    geometry: null,
                    'erdblick:drawing': {
                        version: 2,
                        kind: 'polyline',
                        points: [
                            [0, 0, 0],
                            [0.001, 0, 0]
                        ],
                        curves: {
                            '0': [
                                [0.0003, 0.0002, 0],
                                [0.0007, 0.0002, 0]
                            ]
                        }
                    }
                })
            );
        await f.tools.editTarget(doc.mapId, '1');
        const targets = f.tools.handles
            .filter(handle => handle.kind === 'curve')
            .map(handle => ({
                mapId: doc.mapId,
                objectId: '1',
                kind: 'curve' as const,
                path: handle.path,
                position: handle.position
            }));
        for (const target of targets) {
            await f.docs.selectTarget(target);
            await f.tools.openSelectedHelpers();
            await vi.waitFor(() => expect(f.tools.helpers.helper?.loading).toBe(false));
            const helpers = f.tools.helpers;
            expect(helpers.helper?.target.path).toBe('segment/0');
            expect(helpers.helper?.anchor).toEqual(
                f.tools.handles.find(handle => handle.kind === 'segment')!.position
            );
            expect(f.docs.selection.primary?.path).toBe(target.path);
            helpers.dismiss();
            expect(helpers.hasOpen).toBe(false);
            await f.tools.openSelectedHelpers();
            expect(helpers.hasOpen).toBe(true);
        }
    });

    it('opens a saved document for drawing without opening the raw Editor or allocating another source', async () => {
        const f = toolFixture(),
            doc = await f.docs.create('geojson', 'Map edit', geo('1 2 point'), true, {openEditor: false});
        const open = vi.spyOn(f.workspace, 'open'),
            count = f.docs.documents.size;
        await f.tools.openDocument(doc.mapId);
        expect(open).not.toHaveBeenCalled();
        expect(f.docs.documents.size).toBe(count);
        expect(f.tools.interaction).toBe('select');
        expect(f.tools.active).toBe(false);
        expect(f.tools.workspaceOpen).toBe(true);
    });
});

it('keeps Select passive, retains incomplete controls, and resumes only the chosen drawing tool', async () => {
    const f = toolFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    await f.tools.select('polygon');
    f.input.click(f.view, [11, 48, 125]);
    await f.tools.select('select');
    expect(f.tools.interaction).toBe('select');
    expect(f.input.configuration(f.view)?.active).toBe(false);
    expect(f.input.click(f.view, [12, 49, 150])).toBe(false);
    expect(f.docs.activeDocument?.pendingObject?.authoring.points).toEqual([[11, 48, 125]]);
    await f.tools.select('polygon');
    expect(f.tools.interaction).toBe('draw');
    expect(f.tools.points).toEqual([[11, 48, 125]]);
    f.input.click(f.view, [11.001, 48, 130]);
    f.input.click(f.view, [11, 48.001, 140]);
    await f.tools.select('select');
    const doc = f.docs.activeDocument!,
        source = doc.draft;
    await f.tools.select('polygon');
    expect(f.tools.points).toEqual([]);
    expect(doc.draft).toBe(source);
});

it('normal 3D editing adopts the resolved XYZ independently of creation height and 2D preserves it', async () => {
    const f = toolFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    const doc = await f.docs.create(
        'geojson',
        'XYZ',
        JSON.stringify({
            type: 'Feature',
            geometry: {type: 'Point', coordinates: [11, 48, 17]},
            properties: {}
        })
    );
    await f.tools.editTarget(doc.mapId, '1');
    expect(f.input.configuration(f.view)?.fallbackHeight).toBe(0);
    let handle = f.tools.handles[0];
    f.input.down(f.view, handle.position, false, handle);
    f.input.move(f.view, [11.001, 48.001, 31]);
    await f.input.up(f.view, [11.001, 48.001, 31]);
    await vi.waitFor(() =>
        expect(JSON.parse(doc.draft).features[0].geometry.coordinates).toEqual([11.001, 48.001, 31])
    );
    await vi.waitFor(() => expect(f.tools.handles[0].position[2]).toBe(31));
    f.owners.viewSettings.mode2dState.next(0, true);
    handle = f.tools.handles[0];
    f.input.down(f.view, handle.position, false, handle);
    f.input.move(f.view, [11.002, 48.002, 0]);
    await f.input.up(f.view, [11.002, 48.002, 0]);
    await vi.waitFor(() =>
        expect(JSON.parse(doc.draft).features[0].geometry.coordinates).toEqual([11.002, 48.002, 31])
    );
});

it('formats in the existing worker without rounding integers, saving, or replacing invalid drafts', async () => {
    const f = documentFixture(),
        raw =
            '{"type":"Feature","id":18446744073709551615,"geometry":{"type":"Point","coordinates":[11,48,0]},"properties":{"literal":1.2300e+04}}';
    const doc = await f.docs.create('geojson', 'Format', raw);
    expect(doc.draft).toContain('\n');
    expect(doc.draft).toContain('18446744073709551615');
    expect(doc.draft).toContain('1.2300e+04');
    f.editors.updateSessionSource(doc.sessionId, raw);
    await f.docs.format(doc);
    expect(doc.draft).toContain('\n');
    expect(doc.saved).toBe(false);
    f.editors.history(doc.sessionId, 'undo');
    expect(doc.draft).toBe(raw);
    f.editors.updateSessionSource(doc.sessionId, '{"unfinished":');
    await f.docs.format(doc);
    expect(doc.draft).toBe('{"unfinished":');
});

describe('Drawing MCP lifecycle and draft ownership', () => {
    it('returns a consistent document list and session even when queried during startup', async () => {
        const first = toolFixture();
        await first.tools.select('polyline');
        first.input.click(first.view, [1, 2]);
        await first.tools.pause();
        first.docs.flushPersistence();
        const f = toolFixture();
        const {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.docs, f.tools]);
        const recovery = f.docs.restore();
        expect(f.docs.restoring).toBe(true);
        const [list, state] = await Promise.all([
            registry.execute('viewer_drawing_list', {}),
            registry.execute('viewer_drawing_state', {})
        ]);
        expect(list).toMatchObject({total: 1, activeId: first.docs.activeId});
        expect(state).toMatchObject({visible: true, active: false, pendingObject: true});
        await recovery;
    });

    it('awaits implicit creation and placed-point history, while read-only status creates no document', async () => {
        const f = toolFixture(),
            {AppActionRegistry} = await import('../../../app/action/action-registry.service');
        const registry = new AppActionRegistry(f.persistence);
        registry.registerContributors([f.docs, f.tools]);
        expect(await registry.execute('viewer_drawing_state', {})).toMatchObject({
            active: false,
            activeTarget: null,
            pointCount: 0
        });
        expect(f.docs.documents.size).toBe(0);
        const start = (await registry.execute('viewer_drawing_tool', {
            action: 'start',
            mode: 'polyline',
            viewId: f.view
        })) as {activeTarget: unknown};
        expect(start.activeTarget).toBeTruthy();
        expect(f.docs.activeDocument?.implicit).toBe(true);
        await registry.execute('viewer_drawing_tool', {
            action: 'point',
            target: start.activeTarget,
            position: [1, 2, 5]
        });
        expect(f.tools.points).toEqual([[1, 2, 0]]);
        expect(f.docs.activeDocument?.pendingObject).toBeDefined();
        await expect(
            registry.execute('viewer_drawing_tool', {action: 'clear', target: start.activeTarget})
        ).rejects.toThrow(/revision/i);
        await registry.execute('viewer_drawing_tool', {
            action: 'point',
            target: f.docs.captureTarget(),
            position: [1.001, 2, 10]
        });
        expect(f.service.sources.get(f.docs.activeId)?.summary.rowCount).toBe(1);
        await expect(
            registry.execute('viewer_drawing_tool', {action: 'clear', target: start.activeTarget})
        ).rejects.toThrow(/revision/i);
        expect(f.tools.points).toHaveLength(2);
        for (let i = 0; i < 2; i++)
            await registry.execute('viewer_drawing_tool', {
                action: 'backspace',
                target: f.docs.captureTarget()
            });
        expect(f.tools.points).toEqual([]);
        expect(f.docs.activeDocument?.pendingObject).toBeUndefined();
        expect(f.service.sources.get(f.docs.activeId)?.summary.rowCount).toBe(0);
    });
    it('retains invalid raw drafts, refuses stale replacement and permits repair without discarding accepted geometry', async () => {
        const f = documentFixture(),
            doc = await f.docs.newDocument();
        const before = f.service.sources.get(doc.mapId)!.text,
            target = f.docs.captureTarget()!;
        await f.docs.replaceDraft(target, '{"broken":');
        expect(doc.error).toBeTruthy();
        expect(doc.draft).toBe('{"broken":');
        expect(f.service.sources.get(doc.mapId)!.text).toBe(before);
        await expect(f.docs.replaceDraft(target, EMPTY_DRAWING)).rejects.toThrow(/revision/i);
        await expect(f.docs.format(doc, false)).rejects.toThrow();
        await f.docs.replaceDraft(f.docs.captureTarget()!, geo('1 2 repaired'));
        expect(doc.error).toBe('');
        expect((await f.service.rows(doc.mapId, 0, 1))[0].description).toBe('repaired');
        await expect(
            f.docs.history('undo', doc.mapId, f.service.sources.get(doc.mapId)!.summary.revision)
        ).rejects.toMatchObject({detail: {outcome: 'applied', reason: 'invalid_draft'}});
        expect(doc.draft).toBe('{"broken":');
        expect(doc.error).toBeTruthy();
    });
    it('does not report successful formatting when a newer draft wins the worker race', async () => {
        const f = documentFixture(),
            doc = await f.docs.newDocument();
        let complete!: (value: DrawingReply) => void;
        vi.spyOn(f.service, 'format').mockImplementationOnce(
            () => new Promise(resolve => (complete = resolve))
        );
        const formatting = f.docs.format(doc, false);
        await Promise.resolve();
        f.editors.updateSessionSource(doc.sessionId, '{"newer":');
        complete({text: EMPTY_DRAWING});
        await expect(formatting).rejects.toThrow(/changed during formatting/);
        expect(doc.draft).toBe('{"newer":');
    });
    it('does not publish formatting after cancellation and rechecks the active writer after waiting', async () => {
        const f = documentFixture(),
            first = await f.docs.newDocument();
        let complete!: (value: DrawingReply) => void;
        vi.spyOn(f.service, 'format').mockImplementationOnce(
            () => new Promise(resolve => (complete = resolve))
        );
        const abort = new AbortController(),
            before = first.draft,
            formatting = f.docs.format(first, false, abort.signal);
        await Promise.resolve();
        abort.abort();
        complete({text: 'different'});
        await expect(formatting).rejects.toMatchObject({name: 'AbortError'});
        expect(first.draft).toBe(before);
        await f.docs.save(first);
        const second = await f.docs.create('geojson', 'Second', EMPTY_DRAWING, true, {openEditor: false});
        let release!: () => void;
        first.stopInput = () => new Promise<void>(resolve => (release = resolve));
        const replace = f.docs.replaceDraft(f.docs.captureTarget(first.mapId)!, geo('1 2 must-not-publish'));
        first.stopInput = undefined;
        await f.docs.selectDocument(second.mapId);
        release();
        await expect(replace).rejects.toThrow(/active drawing changed/);
        expect(f.service.sources.get(first.mapId)!.text).toBe(before);
    });
});

describe('Final drawing workspace contracts', () => {
    it.each([false, true])(
        'continues one document after removing the focused view: %s',
        async removeFocused => {
            const f = toolFixture(),
                views = f.owners.viewSettings;
            const second = views.addView(f.view),
                release = vi.fn();
            f.views.drawingViewGeometry.set(f.view, {releaseInput: release} as never);
            await f.tools.select('polyline');
            f.input.click(f.view, [0, 0]);
            await vi.waitFor(() => expect(f.tools.pendingUpdates).toBe(false));
            const doc = f.docs.activeDocument!;
            views.focusedViewIdState.next(second);
            expect(release).toHaveBeenCalled();
            expect(f.tools.viewId).toBe(second);
            expect(f.input.configuration(f.view)).toBeUndefined();
            f.input.click(second, [0.001, 0]);
            await vi.waitFor(() => expect(f.tools.pendingUpdates).toBe(false));
            const survivor = removeFocused ? f.view : second,
                retired = removeFocused ? second : f.view;
            views.viewIdsState.next([survivor]);
            f.input.cancel(retired); // A retired canvas cannot cancel the survivor.
            expect(f.tools.viewId).toBe(survivor);
            expect(f.tools.active).toBe(true);
            f.input.click(survivor, [0.002, 0]);
            await f.tools.pause();
            expect(f.docs.activeDocument).toBe(doc);
            expect(JSON.parse(doc.draft).features[0]['erdblick:drawing'].points).toHaveLength(3);
        }
    );
    it('discards only raw-editor changes while preserving fresh drawing identity and earlier undo', async () => {
        const f = toolFixture();
        await f.tools.select('polyline');
        f.input.click(f.view, [1, 2]);
        f.input.click(f.view, [1.001, 2]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!,
            before = doc.draft,
            id = (await f.service.rows(doc.mapId, 0, 1))[0].id;
        await f.docs.open(doc.mapId);
        expect(f.docs.editorDirty(doc)).toBe(false);
        expect(await f.docs.discardEditor(doc)).toBe(true);
        expect(doc.draft).toBe(before);
        f.editors.updateSessionSource(doc.sessionId, '{"type":"Point","coordinates":[3,4,99]}');
        await f.docs.validate(doc);
        expect(f.docs.editorDirty(doc)).toBe(true);
        expect(await f.docs.closeEditor(doc, 'discard')).toBe(true);
        expect(doc.draft).toBe(before);
        expect(doc.saved).toBe(false);
        expect((await f.service.rows(doc.mapId, 0, 1))[0].id).toBe(id);
        await f.docs.history('undo');
        expect(await f.service.rows(doc.mapId, 0, 1)).toHaveLength(0);
        await f.docs.history('redo');
        expect(doc.draft).toBe(before);
    });
    it('prompts on close for fresh work and releases saved editing ownership after discard', async () => {
        const f = toolFixture();
        await f.tools.select('point');
        f.input.click(f.view, [1, 2]);
        await f.tools.pause();
        const doc = f.docs.activeDocument!;
        await f.tools.close();
        expect(f.docs.closeDialog).toBe(true);
        f.docs.cancelSave();
        expect(f.tools.workspaceOpen).toBe(true);
        expect(f.docs.activeDocument).toBe(doc);
        expect(doc.saved).toBe(false);
        await f.tools.openDocument(doc.mapId);
        expect(await f.docs.save(doc)).toBe(true);
        const id = (await f.service.rows(doc.mapId, 0, 1))[0].id;
        await f.docs.objectEdit(doc, [{type: 'set', id, path: '/properties/name', value: 'Changed'}]);
        await expect(f.docs.releaseWorkspace()).rejects.toThrow('Save or discard');
        expect(await f.docs.discardCurrent()).toBe(true);
        await f.docs.releaseWorkspace();
        expect(f.docs.activeId).toBe('');
        expect(f.tools.workspaceOpen).toBe(false);
        expect(f.editors.hasSession(doc.sessionId)).toBe(false);
    });
});

it('keeps the object when a tray deletion is cancelled at the raw-editor boundary', async () => {
    const f = toolFixture();
    const doc = await f.docs.create(
        'geojson',
        'Cancel edit',
        JSON.stringify({type: 'Feature', properties: {}, geometry: {type: 'Point', coordinates: [11, 48, 3]}})
    );
    const [row] = await f.service.rows(doc.mapId, 0, 1),
        before = doc.draft;
    const tray = new DrawingTrayComponent(f.docs, f.tools, {
        markForCheck: vi.fn(),
        detectChanges: vi.fn()
    } as never);
    disposers.push(() => tray.ngOnDestroy());
    vi.spyOn(f.docs, 'leaveEditor').mockResolvedValue(false);
    await tray.remove({key: 'cancel', index: 0, mapId: doc.mapId, name: doc.name, row});
    expect(doc.draft).toBe(before);
    expect(await f.service.rows(doc.mapId, 0, 2)).toHaveLength(1);
});

it('uses the clicked height grip instead of the selected or last vertex', async () => {
    const f = toolFixture();
    f.owners.viewSettings.mode2dState.next(0, false);
    await f.tools.select('polyline');
    f.input.click(f.view, [11, 48, 125]);
    f.input.click(f.view, [11.001, 48, 130]);
    await vi.waitFor(() => expect(f.tools.pendingUpdates).toBe(false));
    const config = f.input.configuration(f.view)!;
    expect(config.heightHandles).toBe(true);
    const first = config.handles.find(h => h.path === '/erdblick:drawing/points/0')!;
    expect(f.input.down(f.view, first.position, false, {...first, kind: 'height'})).toBe(true);
    f.tools.previewHeight(160);
    await f.tools.applyHeightEdit();
    expect(f.tools.points.map(point => point[2])).toEqual([160, 130]);
    f.owners.viewSettings.mode2dState.next(0, true);
    expect(f.input.configuration(f.view)?.heightHandles).toBe(false);
});

it('keeps NDS input local until applied and never quantizes the other axes', async () => {
    const f = toolFixture();
    const doc = await f.docs.create('geojson', 'Coordinates', geo('1.000000001 2.000000002 here'), true);
    const fields = f.tools.helpers;
    const page = await f.service.controls(doc.mapId, {id: '1'});
    const row = page.entries[0], field = row.fields[0];
    const values = () => fields.values(doc.mapId, '1', row, field.path);
    const input = (value: string) => fields.input(doc.mapId, '1', page.revision, row, field.path, 0, value);
    fields.setCoordinateMode('NDS');
    expect(values()[0]).toBe(String(Math.floor(Number(field.values[0]) * 2**32 / 360)));
    input('2147483648');
    expect(fields.draftError).toContain('NDS');
    input('-12345678');
    fields.setCoordinateMode('WGS');
    expect(values()[0]).toBe(String(-12345678 * 360 / 2**32));
    expect(values().slice(1)).toEqual(field.values.slice(1));
    expect(fields.draftError).toBe('');
    await fields.apply();
    expect(JSON.parse(doc.draft).features[0].geometry.coordinates[1]).toBe(2.000000002);
});
