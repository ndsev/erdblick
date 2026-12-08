import {z} from 'zod';
import {DrawingAuthoring, DrawingMeasurements} from './drawing.model';

export type DrawingMeasurementFamily = 'line' | 'area';
export const drawingMeasurementSchema = z.strictObject({
    enabled:z.boolean().optional(), distances:z.boolean().optional(), angles:z.boolean().optional(),
    area:z.boolean().optional(), perimeter:z.boolean().optional(), ticks:z.boolean().optional(),
    intervalMeters:z.number().finite().positive().optional(), marker:z.enum(['point','tick']).optional()
});
export const drawingMeasurementPreferencesSchema = z.strictObject({
    enabled:z.boolean(), line:drawingMeasurementSchema, area:drawingMeasurementSchema
});
export type DrawingMeasurementPreferences = z.infer<typeof drawingMeasurementPreferencesSchema>;
export const DEFAULT_DRAWING_MEASUREMENTS: DrawingMeasurementPreferences = {
    enabled:false,
    line:{distances:true,angles:false,ticks:false,intervalMeters:100,marker:'point'},
    area:{area:true,perimeter:true,ticks:false,intervalMeters:100,marker:'point'}
};
export const DRAWING_MEASUREMENT_OPTIONS = [
    {key:'distances',label:'Distances'}, {key:'angles',label:'Angles'}, {key:'area',label:'Area'},
    {key:'perimeter',label:'Perimeter'}, {key:'ticks',label:'Interval markers'}
] as const;

/** Ordinary GeoJSON retains its path semantics; only its available display controls are classified. */
export function drawingMeasurementFamily(kind?: DrawingAuthoring['kind'], geometryType = ''): DrawingMeasurementFamily | undefined {
    if(kind==='polygon'||kind==='ellipse'||geometryType.includes('Polygon'))return 'area';
    if(kind==='polyline'||geometryType.includes('LineString'))return 'line';
    return undefined;
}

/** Share eligibility between toolbar, helpers, readouts and configuration validation. */
export function drawingMeasurementOptions(family?: DrawingMeasurementFamily) {
    return DRAWING_MEASUREMENT_OPTIONS.filter(item => family==='line'
        ? ['distances','angles','ticks'].includes(item.key) : family==='area' && ['area','perimeter','ticks'].includes(item.key));
}

/** The master display switch preserves the configured flags and physical interval. */
export function effectiveDrawingMeasurements(value: DrawingMeasurements, family?: DrawingMeasurementFamily): DrawingMeasurements {
    const effective: DrawingMeasurements = {...value};
    for(const {key} of DRAWING_MEASUREMENT_OPTIONS)
        effective[key] = value.enabled!==false && drawingMeasurementOptions(family).some(option=>option.key===key) && !!value[key];
    effective.enabled = DRAWING_MEASUREMENT_OPTIONS.some(({key})=>effective[key]);
    return effective;
}

/** Apply one explicit edit, restoring a meaningful profile only when enabling an empty object. */
export function configureDrawingMeasurements(current: DrawingMeasurements, patch: DrawingMeasurements,
    family: DrawingMeasurementFamily, fallback: DrawingMeasurements = DEFAULT_DRAWING_MEASUREMENTS[family]): DrawingMeasurements {
    drawingMeasurementSchema.parse(patch);
    const options=drawingMeasurementOptions(family);
    let result={...current,...patch};
    if(patch.enabled===true&&!options.some(({key})=>result[key])) {
        const profile=options.some(({key})=>fallback[key])?fallback:DEFAULT_DRAWING_MEASUREMENTS[family];
        result={...result,...Object.fromEntries(options.map(({key})=>[key,!!profile[key]]))};
    }
    if(!options.some(({key})=>result[key]))result.enabled=false;
    return result;
}
