import {z} from 'zod';
import {DrawingAuthoring, DrawingMeasurements} from './drawing.model';

/** Geometry applicability is internal; the menu and remembered preferences never change shape. */
export type DrawingMeasurementFamily = 'line' | 'area';
export const drawingMeasurementSchema = z.strictObject({
    enabled: z.boolean().optional(),
    distances: z.boolean().optional(),
    angles: z.boolean().optional(),
    area: z.boolean().optional(),
    perimeter: z.boolean().optional(),
    ground: z.boolean().optional(),
    physical: z.boolean().optional(),
    heightDelta: z.boolean().optional(),
    total: z.boolean().optional(),
    ticks: z.boolean().optional(),
    intervalMeters: z.number().finite().positive().optional(),
    marker: z.enum(['point', 'tick']).optional()
});
export const drawingMeasurementPreferencesSchema = drawingMeasurementSchema.required();
export type DrawingMeasurementPreferences = z.infer<typeof drawingMeasurementPreferencesSchema>;
export const DEFAULT_DRAWING_MEASUREMENTS: DrawingMeasurementPreferences = {
    enabled: true,
    distances: true,
    angles: true,
    area: true,
    perimeter: true,
    ground: true,
    physical: true,
    heightDelta: true,
    total: true,
    ticks: false,
    intervalMeters: 100,
    marker: 'point'
};
export const DRAWING_MEASUREMENT_OPTIONS = [
    {key: 'distances', label: 'Distances'},
    {key: 'angles', label: 'Angles'},
    {key: 'area', label: 'Area'},
    {key: 'perimeter', label: 'Perimeter'},
    {key: 'ground', label: '2D'},
    {key: 'physical', label: '3D'},
    {key: 'heightDelta', label: 'Height delta'},
    {key: 'total', label: 'Add total'},
    {key: 'ticks', label: 'Interval markers'}
] as const;

/** Ordinary geometry keeps its path semantics; classification only determines applicable values. */
export function drawingMeasurementFamily(
    kind?: DrawingAuthoring['kind'],
    geometryType = ''
): DrawingMeasurementFamily | undefined {
    if (kind === 'polygon' || kind === 'ellipse' || geometryType.includes('Polygon')) return 'area';
    if (kind === 'polyline' || geometryType.includes('LineString')) return 'line';
    return undefined;
}

/** Master visibility does not overwrite choices, and imports with no settings stay undecorated. */
export function effectiveDrawingMeasurements(
    value: DrawingMeasurements,
    family?: DrawingMeasurementFamily
): DrawingMeasurements {
    const enabled = !!family && Object.keys(value).length > 0 && value.enabled !== false;
    return {
        ...value,
        enabled,
        distances: enabled && !!value.distances,
        angles: enabled && !!value.angles,
        area: enabled && family === 'area' && !!value.area,
        perimeter: enabled && family === 'area' && !!value.perimeter,
        ticks: enabled && !!value.ticks,
        heightDelta: enabled && value.heightDelta !== false,
        ground: enabled && value.ground !== false,
        physical: enabled && value.physical !== false,
        total: enabled && value.total !== false
    };
}

/** Explicit patches preserve off choices; the shared defaults initialize previously unconfigured objects. */
export function configureDrawingMeasurements(
    current: DrawingMeasurements,
    patch: DrawingMeasurements,
    fallback: DrawingMeasurements = DEFAULT_DRAWING_MEASUREMENTS
): DrawingMeasurements {
    drawingMeasurementSchema.parse(patch);
    return {...DEFAULT_DRAWING_MEASUREMENTS, ...fallback, ...current, ...patch};
}
