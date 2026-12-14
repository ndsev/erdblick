import {z} from 'zod';
import {DRAWING_UNITS, DrawingAuthoring, DrawingMeasurements, DrawingUnit} from './drawing.model';

export const drawingUnitSchema = z.enum(Object.keys(DRAWING_UNITS) as DrawingUnit[]);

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
    showSurfaceTriangles: z.boolean().optional(),
    intervalMeters: z.number().finite().positive().optional(),
    marker: z.enum(['point', 'tick']).optional()
});
export const drawingMeasurementPreferencesSchema = drawingMeasurementSchema.required().extend({
    showSurfaceTriangles: z.boolean().default(false)
});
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
    showSurfaceTriangles: false,
    intervalMeters: 100,
    marker: 'point'
};
export const DRAWING_MEASUREMENT_GROUPS = [
    {label: 'Projection', options: [
        {key: 'ground', label: '2D'},
        {key: 'physical', label: '3D'}
    ]},
    {label: 'Measurements', options: [
        {key: 'distances', label: 'Distances'},
        {key: 'angles', label: 'Angles'},
        {key: 'area', label: 'Area'},
        {key: 'perimeter', label: 'Perimeter'},
        {key: 'heightDelta', label: 'Height delta'},
        {key: 'total', label: 'Add total'},
        {key: 'ticks', label: 'Interval markers'},
        {key: 'showSurfaceTriangles', label: 'Show surface triangles'}
    ]}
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
        showSurfaceTriangles: enabled && family === 'area' && !!value.showSurfaceTriangles,
        heightDelta: enabled && value.heightDelta !== false,
        ground: enabled && value.ground !== false,
        physical: enabled && value.physical !== false,
        total: enabled && value.total !== false
    };
}
