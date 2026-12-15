import '@angular/compiler';
import {describe, expect, it, vi} from 'vitest';
import {Subject} from 'rxjs';
import {AppStateService} from '../../../app/appstate/appstate.service';
import {stateOwners, testPersistence} from '../../support/state-owners';
import {coreLib} from '../../../app/integrations/wasm.adapter';

/** Verify that local catalogs use the ordinary tree state API without persistent identities. */
describe('Drawing state isolation', () => {
    it('accepts configured units before preference hydration', () => {
        const persistence = testPersistence(), {drawing} = stateOwners(persistence);
        expect(persistence.seedConfigDefaultState({measurementUnit: 'miles'}, 'drawing-units')).toEqual([]);
        expect(drawing.unit.value).toBe('miles');
        persistence.ngOnDestroy();
    });
    it('keeps toolbar presentation and placement out of shared snapshots and URLs', () => {
        const persistence = testPersistence(), {drawing, url} = stateOwners(persistence);
        expect(drawing.compactToolbar.value).toBe(false);
        drawing.compactToolbar.next(true);
        expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawingCompactToolbar');
        expect(JSON.stringify(url.serialize({}))).not.toContain('drawingCompactToolbar');
        expect(drawing.compactToolbar.configDefault).toBe(false);
        expect(drawing.toolbarPosition.value).toBeNull();
        drawing.toolbarPosition.next({left: 400, top: 150});
        drawing.traySize.next({width: 860, height: 330});
        expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawingTraySize');
        expect(JSON.stringify(url.serialize({}))).not.toContain('drawingTraySize');
        expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawingToolbarPosition');
        expect(JSON.stringify(url.serialize({}))).not.toContain('drawingToolbarPosition');
        expect(drawing.toolbarPosition.configDefault).toBe(false);
        persistence.ngOnDestroy();
    });
    it('round-trips measurement defaults locally without importing them through shared state', () => {
        const persistence=testPersistence(),{drawing,url}=stateOwners(persistence);
        const preferred={...drawing.measurementPreferences.value,enabled:true,distances:true,angles:true,ticks:true,intervalMeters:125,marker:'tick' as const};
        drawing.measurementPreferences.next(preferred);
        const stored=drawing.measurementPreferences.serialize(false)!;
        const restored=testPersistence(),other=stateOwners(restored);
        other.drawing.measurementPreferences.deserialize(stored['drawingMeasurementPreferences']!);
        expect(other.drawing.measurementPreferences.value).toEqual(preferred);
        expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawingMeasurementPreferences');
        expect(JSON.stringify(url.serialize({}))).not.toContain('drawingMeasurementPreferences');
        expect(drawing.measurementPreferences.configDefault).toBe(false);
        persistence.ngOnDestroy();restored.ngOnDestroy();
    });
    it('reports a failed preference write and retains the live choice and previous browser copy',async()=>{
        const key='drawingMeasurementPreferences';localStorage.removeItem(key);
        const messages={showError:vi.fn()},router={events:new Subject(),routerState:{snapshot:{root:{queryParams:{}}}},navigate:vi.fn().mockResolvedValue(true)};
        const persistence=new AppStateService(router as never,messages as never),{drawing}=stateOwners(persistence);
        persistence.initializePersistence();drawing.measurementPreferences.next({...drawing.measurementPreferences.value,enabled:true});
        await vi.waitFor(()=>expect(JSON.parse(localStorage.getItem(key)!).enabled).toBe(true));
        const stored=localStorage.getItem(key),write=Storage.prototype.setItem;
        const spy=vi.spyOn(Storage.prototype,'setItem').mockImplementation(function(this:Storage,key,value){if(key==='drawingMeasurementPreferences')throw new Error('test quota');write.call(this,key,value);});
        try {
            drawing.measurementPreferences.next({...drawing.measurementPreferences.value,enabled:false});
            await vi.waitFor(()=>expect(messages.showError).toHaveBeenCalledWith(expect.stringContaining('Could not remember browser preferences'),{scope:'state-storage:drawingMeasurementPreferences'}));
            expect(drawing.measurementPreferences.value.enabled).toBe(false);expect(localStorage.getItem(key)).toBe(stored);
        } finally {spy.mockRestore();persistence.ngOnDestroy();localStorage.removeItem(key);}
    });
    it('keeps virtual visibility and options separate from snapshots and layer dictionaries', () => {
        const persistence = testPersistence(), {layerState: state, viewSettings} = stateOwners(persistence);
        state.registerVirtualMap('drawing-a');
        state.hasAuthoritativeUrlLayerList = true;
        expect(state.materializeLayerDefaults('drawing-a', 'Drawing')[0].visible).toBe(true);
        state.setMapLayerConfig('drawing-a', 'Drawing', [{visible: false, autoLevel: true, level: 0}]);
        state.setStyleOptionValues('drawing-a', 'Drawing', 'Drawing', 'color', ['red']);
        expect(state.mapLayerConfig('drawing-a', 'Drawing')[0].visible).toBe(false);
        expect(state.styleOptionValues('drawing-a', 'Drawing', 'Drawing', 'color', 'string', 'blue')).toEqual(['red']);
        expect(state.layerNames).toEqual([]);
        expect(state.styles.size).toBe(0);
        expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawing-a');
        state.removeVirtualMap('drawing-a');
        state.registerVirtualMap('drawing-a');
        expect(state.mapLayerConfig('drawing-a', 'Drawing')[0].visible).toBe(true);
        expect(viewSettings.viewIds).toHaveLength(1);
        persistence.ngOnDestroy();
    });

    it('excludes local inspection references from both snapshot and URL dictionaries', () => {
        const persistence = testPersistence(), owners = stateOwners(persistence), state = owners.inspectionState.state;
        state.registerSessionMap('drawing-local');
        const local = coreLib.createMapTileKey('Features', 'drawing-local', 'Drawing', 'object/0');
        const remote = coreLib.createMapTileKey('Features', 'Remote', 'Road', 'object/0');
        state.selection = [{id: 1, locked: false, size: [20, 20], color: '#fff314', undocked: false,
            features: [{mapTileKey: local, featureId: 'DrawingFeature.1'}, {mapTileKey: remote, featureId: 'Road.1'}]}];
        const url = owners.url.serialize({});
        expect(JSON.stringify(url)).not.toContain('drawing-local');
        expect(JSON.stringify(url)).toContain('Remote');
        expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawing-local');
        expect(state.selection[0].features).toHaveLength(2);
        persistence.ngOnDestroy();
    });
});

it('snaps by default and remembers an explicit opt-out only on this device',()=>{
    const persistence=testPersistence(),{drawing,url}=stateOwners(persistence);
    expect(drawing.snapGeometry.value).toBe(true);
    drawing.snapGeometry.next(false);
    const stored=drawing.snapGeometry.serialize(false)!;
    const restored=testPersistence(),other=stateOwners(restored);
    other.drawing.snapGeometry.deserialize(stored['drawingSnapGeometry']!);
    expect(other.drawing.snapGeometry.value).toBe(false);
    expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawingSnapGeometry');
    expect(JSON.stringify(url.serialize({}))).not.toContain('drawingSnapGeometry');
    expect(drawing.snapGeometry.configDefault).toBe(false);
    persistence.ngOnDestroy();restored.ngOnDestroy();
});

it('remembers editing popovers locally without sharing or configuring the preference',()=>{
    const persistence=testPersistence(),{drawing,url}=stateOwners(persistence);
    expect(drawing.editingPopovers.value).toBe(true);
    drawing.editingPopovers.next(false);
    const restored=testPersistence(),other=stateOwners(restored);
    other.drawing.editingPopovers.deserialize(drawing.editingPopovers.serialize(false)!['drawingEditingPopovers']!);
    expect(other.drawing.editingPopovers.value).toBe(false);
    expect(JSON.stringify(persistence.exportSnapshot())).not.toContain('drawingEditingPopovers');
    expect(JSON.stringify(url.serialize({}))).not.toContain('drawingEditingPopovers');
    expect(drawing.editingPopovers.configDefault).toBe(false);
    persistence.ngOnDestroy();restored.ngOnDestroy();
});
