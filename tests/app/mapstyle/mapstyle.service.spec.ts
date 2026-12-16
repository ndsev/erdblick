import { MapStyleState } from "../../../app/mapstyle/mapstyle.state";
import "@angular/compiler";
import { testPersistence } from "../../support/state-owners";
import {
    describe,
    it,
    expect,
    beforeEach,
    afterEach,
    vi
} from 'vitest';
import { of, BehaviorSubject, Subject } from 'rxjs';

import { MapStyleService } from '../../../app/mapstyle/mapstyle.service';

class HttpClientStub {
    get = vi.fn();
    put = vi.fn();
}

class InfoMessageServiceStub {
    showError = vi.fn();
    showSuccess = vi.fn();
}

class ConfigServiceStub {
    snapshot: any = { styles: [] };
}

const createService = (config: any = { styles: [] }) => {
    const httpClient = new HttpClientStub();
    const stateService = testPersistence();
    stateService.ready.next(true);
    const infoService = new InfoMessageServiceStub();
    const configService = new ConfigServiceStub();
    configService.snapshot = config;
    const service = new MapStyleService(httpClient as any, stateService as any, infoService as any, configService as any, undefined, new MapStyleState(stateService as any));
    return { service, httpClient, stateService, infoService, configService };
};

describe('MapStyleService', () => {
    it('keeps imported styles opt-in across presentation scenes without deleting them', () => {
        const { service, stateService } = createService();
        const parse = vi.spyOn(service as any, 'parseWasmStyle').mockReturnValue([
            { name: () => 'Demo Road', defaultEnabled: () => true }, []
        ]);
        (service as any).initializeStyle('name: Demo Road', '', undefined, false, true);
        service.state.removeStyleVisibility('Demo Road');
        service.reconcilePresentationStyles();
        expect(service.styles.get('Demo Road')?.visible).toBe(false);
        expect(service.styles.has('Demo Road')).toBe(true);
        service.state.setStyleVisibility('Demo Road', true);
        service.reconcilePresentationStyles();
        expect(service.styles.get('Demo Road')?.visible).toBe(true);
        parse.mockRestore();
    });
    beforeEach(() => {
        localStorage.clear();
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('initializes builtin styles from config and YAML sources', async () => {
        const config = {
            styles: [
                { id: 's1', url: 'base.yaml' },
            ],
        };
        const { service, httpClient, stateService } = createService(config);

        httpClient.get.mockImplementation((url: string, options: any) => {
            if (url === '/static-config/styles/base.yaml') {
                return of('name: TestStyle');
            }
            throw new Error(`Unexpected URL ${url}`);
        });

        const featureLayerStyleStub = {
            name: () => 'TestStyle',
            defaultEnabled: () => true,
            delete: vi.fn(),
        } as any;
        const parseSpy = vi.spyOn(service as any, 'parseWasmStyle').mockReturnValue([featureLayerStyleStub, []]);
        const reapplySpy = vi.spyOn(service, 'reapplyStyles');

        await service.initializeStyles();

        expect(parseSpy).toHaveBeenCalled();
        expect(service.styleUrls).toEqual([{ id: 's1', url: '/static-config/styles/base.yaml' }]);
        expect(service.styles.size).toBe(1);
        const style = service.styles.get('TestStyle')!;
        expect(style.id).toBe('TestStyle');
        expect(style.imported).toBe(false);
        expect(style.visible).toBe(service.state.getStyleVisibility('TestStyle', true));
        expect(service.builtinStylesCount).toBe(1);
        expect(reapplySpy).toHaveBeenCalledWith(['TestStyle']);
    });

    it('persists source-backed styles and adopts the saved source as the new baseline', async () => {
        const config = {
            styles: [{ url: 'base.yaml' }],
            serverConfig: {
                styleEditingEnabled: true,
                styleEditingDirectory: '/workspace/config/styles'
            }
        };
        const { service, httpClient } = createService(config);
        httpClient.get.mockReturnValue(of('name: TestStyle\nrules: []'));
        httpClient.put.mockReturnValue(of('Static file updated.'));
        vi.spyOn(service as any, 'parseWasmStyle').mockImplementation((
            ...args: unknown[]
        ) => {
            const source = String(args[0] ?? '');
            return [{
                name: () => source.match(/^name:\s*(.*)$/m)?.[1] ?? 'TestStyle',
                defaultEnabled: () => true,
                delete: vi.fn(),
            } as any, []];
        });
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });

        await service.initializeStyles();
        service.setStyleSource('TestStyle', 'name: TestStyle\nrules:\n  - geometry: [line]');

        expect(service.canSaveStyleToSource('TestStyle')).toBe(true);
        expect(await service.saveStyleToSource('TestStyle')).toBe(true);
        expect(httpClient.put).toHaveBeenCalledWith(
            '/static-config/styles/base.yaml',
            'name: TestStyle\nrules:\n  - geometry: [line]',
            { responseType: 'text' });
        expect(service.styles.get('TestStyle')?.modified).toBe(false);
        expect(service.getBuiltinBaselineSource('TestStyle')).toBe(
            'name: TestStyle\nrules:\n  - geometry: [line]');
        expect(JSON.parse(localStorage.getItem('builtinStyleData') ?? '[]')).toEqual([]);
    });

    it('acknowledges only the submitted source when a newer edit appears during PUT', async () => {
        const {service, httpClient} = createService({styles: [{url: 'base.yaml'}], serverConfig: {
            styleEditingEnabled: true, styleEditingDirectory: '/styles'
        }});
        const response = new Subject<string>();
        httpClient.get.mockReturnValue(of('name: TestStyle'));
        httpClient.put.mockReturnValue(response);
        vi.spyOn(service as any, 'parseWasmStyle').mockReturnValue([{
            name: () => 'TestStyle', defaultEnabled: () => true, delete: vi.fn()
        }, []]);
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => {});
        await service.initializeStyles();
        const submitted = 'name: TestStyle\nrules: []';
        const newer = submitted + '\n# newer edit';
        service.setStyleSource('TestStyle', submitted);
        const saving = service.saveStyleToSource('TestStyle');
        service.setStyleSource('TestStyle', newer);
        response.next('Saved'); response.complete();
        expect(await saving).toBe(true);
        expect(httpClient.put.mock.calls[0][1]).toBe(submitted);
        expect(service.getBuiltinBaselineSource('TestStyle')).toBe(submitted);
        expect(service.styles.get('TestStyle')?.source).toBe(newer);
        expect(service.styles.get('TestStyle')?.modified).toBe(true);
    });

    it('keeps embedded layer presets with their owning style lifecycle', async () => {
        const source = `
name: TestStyle
presets:
  - id: focused
    name: Focused
    values: [{optionId: show, value: true}]
rules: [{geometry: [point]}]
`;
        const { service, httpClient } = createService({ styles: [{ url: 'base.yaml' }] });
        httpClient.get.mockReturnValue(of(source));
        vi.spyOn(service as any, 'parseWasmStyle').mockReturnValue([{
            name: () => 'TestStyle',
            defaultEnabled: () => true,
            delete: vi.fn(),
        } as any, [{
            id: 'show', label: 'Show', type: 'Bool', defaultValue: false,
            description: '', internal: false
        }], [{
            id: 'focused',
            name: 'Focused',
            values: [{ optionId: 'show', value: true }]
        }]]);

        await service.initializeStyles();

        expect(service.styles.get('TestStyle')?.presets).toEqual([{
            id: 'focused',
            name: 'Focused',
            values: [{ optionId: 'show', value: true }]
        }]);
    });

    it('keeps root-relative configured style URLs unchanged', async () => {
        const config = {
            styles: [
                { id: 'custom', url: '/custom-styles/customer.yaml' },
            ],
        };
        const { service, httpClient } = createService(config);

        httpClient.get.mockImplementation((url: string) => {
            if (url === '/custom-styles/customer.yaml') {
                return of('name: CustomerStyle');
            }
            throw new Error(`Unexpected URL ${url}`);
        });

        vi.spyOn(service as any, 'parseWasmStyle').mockReturnValue([{
            name: () => 'CustomerStyle',
            defaultEnabled: () => true,
            delete: vi.fn(),
        } as any, []]);

        await service.initializeStyles();

        expect(service.styleUrls).toEqual([{ id: 'custom', url: '/custom-styles/customer.yaml' }]);
        expect(service.styles.get('CustomerStyle')?.url).toBe('/custom-styles/customer.yaml');
    });

    it('keeps an additional style active when it collides with a base style', async () => {
        const baseSource = 'name: SharedStyle\nrules:\n  - base';
        const additionalSource = 'name: SharedStyle\nrules:\n  - additional';
        const { service, httpClient } = createService({
            styles: [
                { id: 'base', url: 'base.yaml' },
                { id: 'additional', url: '/custom-styles/shared.yaml', additional: true },
            ],
        });

        httpClient.get.mockImplementation((url: string) => {
            if (url === '/static-config/styles/base.yaml') {
                return of(baseSource);
            }
            if (url === '/custom-styles/shared.yaml') {
                return of(additionalSource);
            }
            throw new Error(`Unexpected URL ${url}`);
        });
        vi.spyOn(service as any, 'parseWasmStyle').mockImplementation((...args: unknown[]) => {
            const source = args[0] as string;
            return [{
                name: () => source.match(/^name:\s*(.*)$/m)?.[1] ?? 'SharedStyle',
                defaultEnabled: () => true,
                delete: vi.fn(),
            } as any, []];
        });
        const deleteStyleSpy = vi.spyOn(service, 'deleteStyle');

        await service.initializeStyles();

        expect(deleteStyleSpy).not.toHaveBeenCalled();
        expect(service.styles.size).toBe(1);
        const style = service.styles.get('SharedStyle')!;
        expect(style.source).toBe(additionalSource);
        expect(style.additional).toBe(true);
        expect(style.overridesBaseStyle).toEqual({
            id: 'SharedStyle',
            url: '/static-config/styles/base.yaml',
            source: baseSource
        });
        expect(service.getOverriddenBaseStyleSource('SharedStyle')).toBe(baseSource);
        expect(service.getBuiltinBaselineSource('SharedStyle')).toBe(additionalSource);
        expect(service.builtinStylesCount).toBe(2);
    });

    it('resets a modified additional style to its additional baseline instead of the base style', async () => {
        const baseSource = 'name: SharedStyle\nrules:\n  - base';
        const additionalSource = 'name: SharedStyle\nrules:\n  - additional';
        const modifiedAdditionalSource = 'name: SharedStyle\nrules:\n  - modified-additional';
        const additionalUrl = '/custom-styles/shared.yaml';
        const { service, httpClient } = createService({
            styles: [
                { id: 'base', url: 'base.yaml' },
                { id: 'additional', url: additionalUrl, additional: true },
            ],
        });

        httpClient.get.mockImplementation((url: string) => {
            if (url === '/static-config/styles/base.yaml') {
                return of(baseSource);
            }
            if (url === additionalUrl) {
                return of(additionalSource);
            }
            throw new Error(`Unexpected URL ${url}`);
        });
        vi.spyOn(service as any, 'parseWasmStyle').mockImplementation((...args: unknown[]) => {
            const source = args[0] as string;
            return [{
                name: () => source.match(/^name:\s*(.*)$/m)?.[1] ?? 'SharedStyle',
                defaultEnabled: () => true,
                delete: vi.fn(),
            } as any, []];
        });
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });

        await service.initializeStyles();

        const modifiedStyleId = service.setStyleSource('SharedStyle', modifiedAdditionalSource);
        expect(modifiedStyleId).toBe('SharedStyle');
        expect(service.styles.get('SharedStyle')?.source).toBe(modifiedAdditionalSource);
        expect(service.styles.get('SharedStyle')?.modified).toBe(true);
        expect(service.styles.get('SharedStyle')?.additional).toBe(true);
        expect(service.getOverriddenBaseStyleSource('SharedStyle')).toBe(baseSource);
        expect(service.styleHashes.get(additionalUrl)?.isModified).toBe(true);

        const restoredStyleId = service.resetModifiedBuiltinStyle('SharedStyle');

        expect(restoredStyleId).toBe('SharedStyle');
        const restoredStyle = service.styles.get('SharedStyle')!;
        expect(restoredStyle.source).toBe(additionalSource);
        expect(restoredStyle.source).not.toBe(baseSource);
        expect(restoredStyle.modified).toBe(false);
        expect(restoredStyle.additional).toBe(true);
        expect(service.getOverriddenBaseStyleSource('SharedStyle')).toBe(baseSource);
        expect(service.styleHashes.get(additionalUrl)?.isModified).toBe(false);
    });

    it('handles missing styles configuration without throwing and without populating styles', async () => {
        const { service } = createService({});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => { });

        await service.initializeStyles();

        expect(service.styleUrls).toEqual([]);
        expect(service.styles.size).toBe(0);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
    });

    it('persists and reloads imported styles via localStorage', () => {
        const { service } = createService();

        const featureLayerStyleStub = {
            name: () => 'ImportedStyle',
            defaultEnabled: () => true,
            delete: vi.fn(),
        } as any;
        service.styles.set('ImportedStyle', {
            id: 'ImportedStyle',
            modified: false,
            imported: true,
            source: 'name: ImportedStyle',
            featureLayerStyle: featureLayerStyleStub,
            options: [],
            shortId: 'IMP1',
            visible: true,
            url: '',
        } as any);

        service.saveImportedStyles();

        const stored = localStorage.getItem('importedStyleData');
        expect(JSON.parse(stored!)).toEqual({
            schemaVersion: 2,
            sources: ['name: ImportedStyle']
        });

        // Clear in-memory state and reload from storage.
        service.styles.clear();
        service.importedStylesCount = 0;
        const initSpy = vi.spyOn(service as any, 'initializeStyle').mockReturnValue('ImportedStyle');

        service.loadImportedStyles();

        expect(initSpy).toHaveBeenCalled();
        expect(service.importedStylesCount).toBe(1);
    });

    it('registers category-search YAML directly in the ordinary imported collection', () => {
        const { service, stateService } = createService();
        const source = 'name: Team/Search\ncategory: search\nversion: 2\nrules:\n  - geometry: [line]';
        vi.spyOn(service, 'validateStyleSource').mockReturnValue({
            source: { styleName: 'Team/Search', sourceKind: 'imported' },
            valid: true,
            loadable: true,
            loadedRuleCount: 1,
            skippedRuleCount: 0,
            failedWholeStyleSheet: false,
            issues: []
        });
        vi.spyOn(service as any, 'initializeStyle').mockImplementation(() => {
            service.styles.set('Team/Search', {
                id: 'Team/Search', imported: true, category: 'search', source,
                visible: true, featureLayerStyle: {}, options: [], shortId: 'S',
                modified: false, additional: false, url: '', sourceRef: { sourceKind: 'imported' }
            } as any);
            return 'Team/Search';
        });
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });

        expect(service.importStyleYamlSource(source, false)).toBe('Team/Search');
        expect(service.styles.get('Team/Search')).toMatchObject({ category: 'search', imported: true, visible: false });
        expect(service.state.getStyleVisibility('Team/Search', true)).toBe(false);
        expect(JSON.parse(localStorage.getItem('importedStyleData')!)).toEqual({ schemaVersion: 2, sources: [source] });
    });

    it('checks exact style names before configured URLs when resolving import collisions', () => {
        const { service } = createService();
        const byName = { id: 'Roads', imported: true, url: '' } as any;
        const byUrl = { id: 'Configured', imported: false, url: 'bundle/styles/roads.yaml' } as any;
        service.styles.set('Roads', byName);
        service.styles.set('Configured', byUrl);

        expect(service.styleIdentityConflict('Roads')).toBe(byName);
        expect(service.styleIdentityConflict('bundle/styles/roads.yaml')).toBe(byUrl);
        expect(service.styleIdentityConflict('roads')).toBeUndefined();
    });

    it('rolls back a new imported style when browser persistence fails', () => {
        const { service, stateService, infoService } = createService();
        const source = 'name: Team/Search\ncategory: search\nversion: 2\nrules:\n  - geometry: [line]';
        const wasmStyle = { delete: vi.fn(), defaultEnabled: () => false };
        vi.spyOn(service, 'validateStyleSource').mockReturnValue({
            source: { styleName: 'Team/Search', sourceKind: 'imported' },
            valid: true,
            loadable: true,
            loadedRuleCount: 1,
            skippedRuleCount: 0,
            failedWholeStyleSheet: false,
            issues: []
        });
        vi.spyOn(service as any, 'initializeStyle').mockImplementation(() => {
            service.styles.set('Team/Search', {
                id: 'Team/Search', imported: true, category: 'search', source,
                visible: false, featureLayerStyle: wasmStyle, options: [], shortId: 'S',
                modified: false, additional: false, url: '', sourceRef: { sourceKind: 'imported' }
            } as any);
            return 'Team/Search';
        });
        const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError');
        vi.spyOn(service, 'saveImportedStyles').mockImplementation(() => {
            throw quotaError;
        });
        vi.spyOn(console, 'error').mockImplementation(() => { });
        const reapply = vi.spyOn(service, 'reapplyStyle');

        expect(service.importStyleYamlSource(source, false)).toBeUndefined();
        expect(service.styles.has('Team/Search')).toBe(false);
        expect(service.importedStylesCount).toBe(0);
        expect(service.state.getStyleVisibility('Team/Search', true)).toBe(true);
        expect(wasmStyle.delete).toHaveBeenCalledOnce();
        expect(reapply).not.toHaveBeenCalled();
        expect(infoService.showError).toHaveBeenCalledWith(
            expect.stringContaining('No style was created'),
            {cause: quotaError}
        );
    });

    it('ignores the retired imported-style persistence envelope', () => {
        const { service } = createService();
        localStorage.setItem('importedStyleData', JSON.stringify([
            ['Legacy', { source: 'name: Legacy' }]
        ]));
        const initialize = vi.spyOn(service as any, 'initializeStyle');

        service.loadImportedStyles();

        expect(initialize).not.toHaveBeenCalled();
        expect(service.importedStylesCount).toBe(0);
    });

    it('imports a YAML file as an imported style and re-applies it', async () => {
        const { service } = createService();

        const fileContent = 'name: UploadedStyle';
        const file = new File([fileContent], 'uploaded.yaml', { type: 'application/x-yaml' });

        const originalFileReader = (globalThis as any).FileReader;
        class MockFileReader {
            result: string | ArrayBuffer | null = null;
            onload: ((this: FileReader, ev: ProgressEvent<FileReader>) => any) | null = null;
            onerror: ((this: FileReader, ev: ProgressEvent<FileReader>) => any) | null = null;
            readAsText(_file: File) {
                this.result = fileContent;
                if (this.onload) {
                    this.onload.call(this as any, {} as any);
                }
            }
        }
        (globalThis as any).FileReader = MockFileReader as any;

        const initSpy = vi.spyOn(service as any, 'initializeStyle').mockReturnValue('UploadedStyle');
        vi.spyOn(service, 'validateStyleSource').mockReturnValue({
            source: { styleName: 'UploadedStyle', sourceKind: 'imported' },
            valid: true,
            loadable: true,
            loadedRuleCount: 1,
            skippedRuleCount: 0,
            failedWholeStyleSheet: false,
            issues: []
        });
        const saveImportedSpy = vi.spyOn(service, 'saveImportedStyles');
        const reapplySpy = vi.spyOn(service, 'reapplyStyle');

        const result = await service.importStyleYamlFile(file);

        (globalThis as any).FileReader = originalFileReader;

        expect(result).toBe(true);
        expect(initSpy).toHaveBeenCalledWith(fileContent, '', undefined, false, true);
        expect(service.importedStylesCount).toBe(1);
        expect(saveImportedSpy).toHaveBeenCalled();
        expect(reapplySpy).toHaveBeenCalledWith('UploadedStyle');
    });

    it('deletes a modified imported style with optional export and restores builtin if available', async () => {
        const { service } = createService();

        const removedIds: string[] = [];
        service.styleRemovedForId.subscribe(id => removedIds.push(id));

        const featureLayerStyleStub = {
            name: () => 'ImportStyle',
            defaultEnabled: () => true,
            delete: vi.fn(),
        } as any;
        service.styles.set('ImportStyle', {
            id: 'ImportStyle',
            modified: true,
            imported: true,
            source: 'name: ImportStyle',
            featureLayerStyle: featureLayerStyleStub,
            options: [],
            shortId: 'IMP1',
            visible: true,
            url: '',
        } as any);
        service.importedStylesCount = 1;
        service.styleUrls = [{ id: 'ImportStyle', url: '/static-config/styles/import.yaml' } as any];
        service.styleGroups.next(service.computeStyleGroups());

        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
        const exportSpy = vi.spyOn(service, 'exportStyleYamlFile').mockReturnValue(true);
        const fetchSpy = vi.spyOn(service, 'fetchStylesYamlSources').mockResolvedValue(new Map<string, string>([
            ['/static-config/styles/import.yaml', 'name: BuiltinStyle'],
        ]));
        const initSpy = vi.spyOn(service as any, 'initializeStyle').mockReturnValue('BuiltinStyle');
        const reapplySpy = vi.spyOn(service, 'reapplyStyle');

        service.deleteStyle('ImportStyle');
        expect(service.styleGroups.getValue().every((style: any) => style.id !== 'ImportStyle')).toBe(true);
        await Promise.resolve();

        expect(confirmSpy).toHaveBeenCalled();
        expect(exportSpy).toHaveBeenCalledWith('ImportStyle');
        expect(featureLayerStyleStub.delete).toHaveBeenCalled();
        expect(service.styles.has('ImportStyle')).toBe(false);
        expect(service.importedStylesCount).toBe(0);
        expect(removedIds).toContain('ImportStyle');
        expect(fetchSpy).toHaveBeenCalled();
        expect(initSpy).toHaveBeenCalledWith('name: BuiltinStyle', '/static-config/styles/import.yaml', 'ImportStyle', false, false, false);
        expect(reapplySpy).toHaveBeenCalledWith('BuiltinStyle');
    });

    it('saves and updates style hash statuses in localStorage', () => {
        const { service } = createService();

        const hashes = (service as any).styleHashes as Map<string, { id: string, sha256: string, isModified: boolean, isUpdated: boolean }>;
        hashes.set('/static-config/styles/s1.yaml', {
            id: 's1',
            sha256: 'abc',
            isModified: false,
            isUpdated: true,
        });

        service.updateStyleHashes();

        const stored = localStorage.getItem('styleHashes');
        expect(stored).not.toBeNull();
        expect(JSON.parse(stored!)).toEqual([['/static-config/styles/s1.yaml', 'abc']]);
        expect(hashes.size).toBe(1);
        expect(hashes.get('/static-config/styles/s1.yaml')?.isUpdated).toBe(false);
    });

    it('clears storage keys for imported and builtin styles', () => {
        const { service } = createService();

        localStorage.setItem('importedStyleData', 'x');
        localStorage.setItem('builtinStyleData', 'y');

        service.clearStorageForImportedStyles();
        service.clearStorageForBuiltinStyles();

        expect(localStorage.getItem('importedStyleData')).toBeNull();
        expect(localStorage.getItem('builtinStyleData')).toBeNull();
    });

    it('reloads a style by fetching YAML via its URL and reapplies it', async () => {
        const { service } = createService();

        service.styles.set('StyleOne', {
            id: 'StyleOne',
            url: '/static-config/styles/style-one.yaml',
            visible: true,
        } as any);

        const fetchSpy = vi.spyOn(service, 'fetchStylesYamlSources').mockResolvedValue(
            new Map<string, string>([['/static-config/styles/style-one.yaml', 'name: ReloadedStyle']]),
        );
        const initSpy = vi.spyOn(service as any, 'initializeStyle').mockReturnValue('ReloadedStyle');
        const reapplySpy = vi.spyOn(service, 'reapplyStyle');

        await service.syncStyleYamlData('StyleOne');

        expect(fetchSpy).toHaveBeenCalledWith([{ id: 'StyleOne', url: '/static-config/styles/style-one.yaml' }]);
        expect(initSpy).toHaveBeenCalledWith('name: ReloadedStyle', '/static-config/styles/style-one.yaml', 'StyleOne', false, false, false);
        expect(reapplySpy).toHaveBeenCalledWith('ReloadedStyle');
    });

    it('clears stored modified builtin entry when reloading a style', async () => {
        const { service } = createService();

        service.styles.set('StyleOne', {
            id: 'StyleOne',
            url: '/static-config/styles/style-one.yaml',
            visible: true,
            imported: false,
            modified: true,
        } as any);
        service.saveModifiedBuiltinStyles();
        expect(localStorage.getItem('builtinStyleData')).not.toBeNull();

        vi.spyOn(service, 'fetchStylesYamlSources').mockResolvedValue(
            new Map<string, string>([['/static-config/styles/style-one.yaml', 'name: StyleOne']]),
        );
        vi.spyOn(service as any, 'initializeStyle').mockImplementation((_: unknown, styleUrl: unknown) => {
            const url = styleUrl as string;
            service.styles.set('StyleOne', {
                id: 'StyleOne',
                url: url,
                source: 'name: StyleOne',
                visible: true,
                imported: false,
                modified: false,
            } as any);
            return 'StyleOne';
        });
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });

        await service.syncStyleYamlData('StyleOne');

        const stored = localStorage.getItem('builtinStyleData');
        expect(stored).toBeTruthy();
        expect(JSON.parse(stored!)).toEqual([]);
        expect(service.styles.get('StyleOne')?.modified).toBe(false);
    });

    it('reloads modified builtin styles by matching builtin URL, not insertion order', () => {
        const { service } = createService();

        service.styles.set('StyleA', {
            id: 'StyleA',
            url: '/static-config/styles/a.yaml',
            source: 'name: StyleA',
            imported: false,
            modified: false,
            visible: true,
        } as any);
        service.styles.set('StyleB', {
            id: 'StyleB',
            url: '/static-config/styles/b.yaml',
            source: 'name: StyleB',
            imported: false,
            modified: false,
            visible: true,
        } as any);

        localStorage.setItem('builtinStyleData', JSON.stringify([
            ['StyleB', {
                id: 'StyleB',
                url: '/static-config/styles/b.yaml',
                source: 'name: StyleB\nlayers: []',
                imported: false,
            }],
        ]));

        const initSpy = vi.spyOn(service as any, 'initializeStyle').mockReturnValue('StyleB');

        service.loadModifiedBuiltinStyles();

        expect(initSpy).toHaveBeenCalledWith(
            'name: StyleB\nlayers: []',
            '/static-config/styles/b.yaml',
            'StyleB',
            true,
            false,
            false
        );
    });

    it('persists visibility before delayed reapply so toggles do not bounce back', () => {
        const { service, stateService } = createService();

        service.styles.set('StyleOne', {
            id: 'StyleOne',
            url: '/static-config/styles/style-one.yaml',
            source: 'name: StyleOne',
            imported: false,
            modified: false,
            visible: true,
            featureLayerStyle: {
                defaultEnabled: () => true,
            },
            options: [],
            shortId: 'S1',
        } as any);

        service.toggleStyle('StyleOne', false, true);

        expect(service.state.getStyleVisibility('StyleOne', true)).toBe(false);
        expect(service.styles.get('StyleOne')?.visible).toBe(false);
    });

    it('keeps builtin baseline source when modified local override is loaded', async () => {
        const { service, httpClient } = createService({ styles: [{ id: 'builtin', url: 'base.yaml' }] });
        localStorage.setItem('builtinStyleData', JSON.stringify([
            ['BuiltinStyle', {
                id: 'BuiltinStyle',
                url: '/static-config/styles/base.yaml',
                source: 'name: BuiltinStyle\nrules:\n  - color: "#ff00ff"',
                imported: false,
            }],
        ]));
        httpClient.get.mockImplementation((url: string) => {
            if (url === '/static-config/styles/base.yaml') {
                return of('name: BuiltinStyle\nrules:\n  - color: "#0000ff"');
            }
            throw new Error(`Unexpected URL ${url}`);
        });
        vi.spyOn(service as any, 'parseWasmStyle').mockImplementation((...args: unknown[]) => {
            const [source] = args as [string];
            const match = source.match(/^\s*name\s*:\s*([^\n]+)/m);
            const styleName = (match?.[1] ?? 'BuiltinStyle').trim();
            return [{
                name: () => styleName,
                defaultEnabled: () => true,
                delete: vi.fn(),
            }, []];
        });

        await service.initializeStyles();

        expect(service.getBuiltinBaselineSource('BuiltinStyle')).toBe('name: BuiltinStyle\nrules:\n  - color: "#0000ff"');
        expect(service.styles.get('BuiltinStyle')?.source).toBe('name: BuiltinStyle\nrules:\n  - color: "#ff00ff"');
        expect(service.styleHashes.get('/static-config/styles/base.yaml')?.isModified).toBe(true);
    });

    it('synchronizes lifecycle modified flag when style source is edited', () => {
        const { service } = createService();
        service.styleUrls = [{ id: 'StyleOne', url: '/static-config/styles/style-one.yaml' } as any];
        service.styleHashes.set('/static-config/styles/style-one.yaml', {
            id: 'StyleOne',
            sha256: 'server',
            isModified: false,
            isUpdated: false
        });
        service.styles.set('StyleOne', {
            id: 'StyleOne',
            url: '/static-config/styles/style-one.yaml',
            source: 'name: StyleOne',
            imported: false,
            modified: false,
            visible: true,
        } as any);
        vi.spyOn(service as any, 'initializeStyle').mockImplementation((...args: unknown[]) => {
            const [, styleUrl] = args as [string, string];
            service.styles.set('StyleOne', {
                id: 'StyleOne',
                url: styleUrl,
                source: 'name: StyleOne\nrules: []',
                imported: false,
                modified: true,
                visible: true,
            } as any);
            return 'StyleOne';
        });
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });

        const newStyleId = service.setStyleSource('StyleOne', 'name: StyleOne\nrules: []', true);

        expect(newStyleId).toBe('StyleOne');
        expect(service.styleHashes.get('/static-config/styles/style-one.yaml')?.isModified).toBe(true);
    });

    it('clears the retired visibility identity when an imported style is renamed', () => {
        const { service, stateService } = createService();
        service.state.setStyleVisibility('Old', true);
        service.styles.set('Old', {
            id: 'Old',
            url: '',
            source: 'name: Old',
            imported: true,
            additional: false,
            modified: false,
            visible: true
        } as any);
        vi.spyOn(service as any, 'initializeStyle').mockImplementation(() => {
            service.styles.delete('Old');
            service.styles.set('New', {
                id: 'New',
                url: '',
                source: 'name: New',
                imported: true,
                additional: false,
                modified: true,
                visible: true
            } as any);
            return 'New';
        });
        vi.spyOn(service, 'saveImportedStyles').mockImplementation(() => { });
        vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });
        const removeVisibility = vi.spyOn(service.state, 'removeStyleVisibility');

        expect(service.setStyleSource('Old', 'name: New')).toBe('New');
        expect(removeVisibility).toHaveBeenCalledWith('Old');
        expect(service.state.getStyleVisibility('Old', false)).toBe(false);
    });

    it('resets one modified builtin style to cached baseline and clears override state', () => {
        const { service } = createService();
        const builtinUrl = '/static-config/styles/style-one.yaml';
        service.styleUrls = [{ id: 'StyleOne', url: builtinUrl } as any];
        service.styles.set('StyleOne', {
            id: 'StyleOne',
            url: builtinUrl,
            source: 'name: StyleOne\nrules:\n  - modified',
            imported: false,
            modified: true,
            visible: true,
        } as any);
        (service as any).builtinStyleBaselines.set(builtinUrl, {
            id: 'StyleOne',
            source: 'name: StyleOne\nrules:\n  - original'
        });
        service.styleHashes.set(builtinUrl, {
            id: 'StyleOne',
            sha256: 'server-hash',
            isModified: true,
            isUpdated: true
        });
        vi.spyOn(service as any, 'initializeStyle').mockImplementation((...args: unknown[]) => {
            const [source, styleUrl] = args as [string, string];
            service.styles.set('StyleOne', {
                id: 'StyleOne',
                url: styleUrl,
                source,
                imported: false,
                modified: false,
                visible: true,
            } as any);
            return 'StyleOne';
        });
        const reapplySpy = vi.spyOn(service, 'reapplyStyle').mockImplementation(() => { });

        const restoredStyleId = service.resetModifiedBuiltinStyle('StyleOne');

        expect(restoredStyleId).toBe('StyleOne');
        expect(reapplySpy).toHaveBeenCalledWith('StyleOne');
        expect(service.styleHashes.get(builtinUrl)?.isModified).toBe(false);
        expect(service.styleHashes.get(builtinUrl)?.isUpdated).toBe(true);
        const stored = localStorage.getItem('builtinStyleData');
        expect(stored).toBeTruthy();
        expect(JSON.parse(stored!)).toEqual([]);
    });
});
