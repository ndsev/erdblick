import {Injectable} from '@angular/core';
import {z} from 'zod';
import {Boolish} from '../appstate/appstate.model';
import {AppStateService} from '../appstate/appstate.service';
import type {DrawingUnit} from './drawing.model';
import {DEFAULT_DRAWING_MEASUREMENTS, drawingMeasurementPreferencesSchema, drawingUnitSchema} from './drawing-measurements.util';

/** Display units and browser-local placement of the drawing toolbar. */
@Injectable({providedIn: 'root'})
export class DrawingState {
    readonly snapGeometry;
    readonly editingPopovers;
    readonly unit;
    readonly compactToolbar;
    readonly toolbarPosition;
    readonly traySize;
    readonly trayCollapsed;
    readonly measurementPreferences;
    /** Register before application hydration, including the headless catalog build. */
    constructor(state: AppStateService) {
        this.snapGeometry = state.registerState<boolean>({name:'drawingSnapGeometry',defaultValue:false,schema:Boolish,snapshotPersist:false,configDefault:false});
        this.editingPopovers = state.registerState<boolean>({name:'drawingEditingPopovers',defaultValue:true,schema:Boolish,snapshotPersist:false,configDefault:false});
        this.measurementPreferences = state.registerState({name:'drawingMeasurementPreferences',
            defaultValue:structuredClone(DEFAULT_DRAWING_MEASUREMENTS),schema:drawingMeasurementPreferencesSchema,
            // The shared API schema validates JSON booleans, so retain them in this local record.
            toStorage:value=>value,snapshotPersist:false,configDefault:false});
        this.unit = state.registerState<DrawingUnit>({name: 'measurementUnit', defaultValue: 'meters',
            schema: drawingUnitSchema, configDefault: true, snapshotPersist: true});
        this.trayCollapsed = state.registerState<boolean>({name:'drawingTrayCollapsed',defaultValue:false,schema:Boolish,snapshotPersist:false,configDefault:false});
        this.traySize = state.registerState<{width:number;height:number}>({name:'drawingTraySize',defaultValue:{width:420,height:320},schema:z.object({width:z.number().min(280).max(1600),height:z.number().min(160).max(1200)}),snapshotPersist:false,configDefault:false});
        this.compactToolbar = state.registerState<boolean>({
            name: 'drawingCompactToolbar', defaultValue: false, schema: Boolish,
            configDefault: false, snapshotPersist: false
        });
        this.toolbarPosition = state.registerState<{left: number; top: number} | null>({
            name: 'drawingToolbarPosition', defaultValue: null,
            schema: z.object({left: z.number().finite(), top: z.number().finite()}).nullable(),
            configDefault: false, snapshotPersist: false
        });
    }
}
