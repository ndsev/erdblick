import {FirstPersonViewport, type PickingInfo, type Viewport, WebMercatorViewport} from '@deck.gl/core';
import {ScatterplotLayer} from '@deck.gl/layers';
import {addMetersToLngLat} from '@math.gl/web-mercator';
import {describe, expect, it, vi} from 'vitest';
import {DeckPicking, type GeometryPickOptions} from '../../../../app/mapview/deck/deck-picking.controller';
import {ErdblickVectorLayer} from '../../../../app/mapview/deck/erdblick-vector.layer';
import {DrawingLayer} from '../../../../app/mapview/deck/drawing.layer';
import {DeckGltfNodeLayer} from '../../../../app/mapview/deck/deck-gltf-node.layer';
import {
    pickedSurfacePosition,
    type GeometryPosition,
    type SourceGeometry
} from '../../../../app/mapview/deck/deck-geometry.util';
import {
    DECK_MAP_FOV_DEGREES,
    DECK_MAP_NEAR_Z_MULTIPLIER,
    DECK_MAP_FAR_Z_MULTIPLIER
} from '../../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter';

/** A per-view picker with real projection and controlled GPU/worker boundaries. */
function fixture() {
    let viewport = new WebMercatorViewport({
        width: 1000,
        height: 700,
        longitude: 11,
        latitude: 48,
        zoom: 17,
        pitch: 65,
        bearing: 30
    });
    const owners = new Map<number, object>([
        [1, {}],
        [2, {}]
    ]);
    const source: SourceGeometry = {parts: [], surface: true, surfaceHasHeight: true};
    const scene = {
        resolvePick: vi.fn((index: number) => [{mapTileKey: 'tile', featureId: String(index)}]),
        pickOrder: vi.fn(),
        rememberLocatedPick: vi.fn(),
        showOccludedVertices: true,
        snapGeometry: vi.fn(() => JSON.stringify(source)),
        snapGeometryOwner: (index: number) => owners.get(index),
        cloudSampleStores: vi.fn<() => {key: bigint; first: number; end: number}[]>(() => []),
        cloudSample: vi.fn<() => Promise<[number, number, number] | undefined>>(async () => [11, 48, 100])
    };
    const layer = new ErdblickVectorLayer({
        id: 'geometry',
        data: [],
        scene: scene as never,
        flattenZ: false,
        geometryPickEligible: 'surface',
        navigationAnchorEligible: true
    });
    const suppressed = new Set<number>();
    vi.spyOn(layer, 'disablePickingIndex').mockImplementation(index => {
        suppressed.add(index);
    });
    vi.spyOn(layer, 'restorePickingColors').mockImplementation(() => suppressed.clear());
    vi.spyOn(layer, 'setSamplePick').mockImplementation(() => {});
    const deck = {
        props: {layers: [layer] as unknown[]},
        pickMultipleObjects: vi.fn<() => PickingInfo[]>(() => []),
        pickObject: vi.fn<() => PickingInfo | null>(() => null),
        pickObjectAsync: vi.fn(async () => null),
        pickObjectsAsync: vi.fn(async () => []),
        setProps: vi.fn(),
        getCanvas: () => document.createElement('canvas'),
        isInitialized: true,
        getViewports: vi.fn<() => Viewport[]>(() => [viewport])
    };
    const picker = new DeckPicking(
        {
            deck: () => deck,
            scene: () => scene,
            viewport: () => viewport,
            cachedFeaturePicks: () => [],
            resolveFeaturePicks: async () => []
        },
        () => ({radius: 10, maxObjects: 32, navigationAnchors: true}),
        () => {},
        () => {}
    );
    const options: GeometryPickOptions = {
        radius: 10,
        flattenZ: false,
        current: () => true,
        accept: () => true
    };
    const hit = (index = 1, coordinate = [11, 48, 100]): PickingInfo => ({
        layer,
        sourceLayer: layer,
        index,
        object: {globalPickIndex: index},
        color: null,
        picked: true,
        x: 500,
        y: 350,
        pixelRatio: 1,
        coordinate,
        viewport
    });
    return {
        picker,
        deck,
        scene,
        layer,
        source,
        owners,
        options,
        hit,
        suppressed,
        get viewport() {
            return viewport;
        },
        setViewport: (value: WebMercatorViewport) => {
            viewport = value;
        }
    };
}

describe('Shared physical geometry acquisition', () => {
    it.each([1, 1.5, 2])(
        'agrees with navigation on the winning device pixel at rendering ratio %s',
        async ratio => {
            const h = fixture();
            h.setViewport(
                new WebMercatorViewport({
                    x: 40,
                    y: 60,
                    width: 1000,
                    height: 700,
                    longitude: 11,
                    latitude: 48,
                    zoom: 17,
                    pitch: 65,
                    bearing: 30
                })
            );
            const view = h.viewport,
                bufferHeight = 1800,
                devicePixel: [number, number] = [995, 900];
            const pixel = [
                (devicePixel[0] + 0.5) / ratio - view.x,
                (bufferHeight - devicePixel[1] - 0.5) / ratio - view.y
            ];
            const expected = view.unproject(pixel, {targetZ: 120});
            const requested: [number, number] = [pixel[0] - 2, pixel[1] + 1];
            const hit = {
                ...h.hit(),
                viewport: view,
                devicePixel,
                pixelRatio: ratio,
                coordinate: view.unproject([...requested, view.project(expected)[2]])
            };
            Object.defineProperty(h.layer, 'context', {
                value: {device: {canvasContext: {getDrawingBufferSize: () => [2400, bufferHeight]}}}
            });
            h.deck.pickMultipleObjects.mockReturnValue([hit]);
            h.deck.pickObject.mockReturnValue(hit);
            const screen: [number, number] = [requested[0] + view.x, requested[1] + view.y];
            const result = await h.picker.pickGeometry(screen, h.options);
            const navigation = h.picker.pickControllerNavigationTarget({viewport: view} as never, requested);
            const explicit = h.picker.pickNavigationTarget({x: screen[0], y: screen[1]});
            expect(result.candidate?.position).toEqual(navigation?.position);
            expect(explicit?.position).toEqual(navigation?.position);
            expect(explicit?.featureIds).toEqual([{mapTileKey: 'tile', featureId: '1'}]);
            expect(result.candidate?.position[2]).toBeCloseTo(120, 1);
            expect(view.project(result.candidate!.position as number[])[0]).toBeCloseTo(pixel[0], 3);
            expect(h.deck.pickMultipleObjects).toHaveBeenCalledWith(
                expect.objectContaining({unproject3D: false, layerIds: ['geometry']})
            );
            expect(h.deck.pickObject).toHaveBeenCalledTimes(3); // one per caller, never per candidate
            expect(h.deck.pickMultipleObjects).toHaveBeenCalledOnce(); // only drawing's identity pass
            expect(h.deck.pickObject).toHaveBeenLastCalledWith({
                x: screen[0],
                y: screen[1],
                radius: 10,
                layerIds: ['geometry'],
                unproject3D: true
            });
        }
    );

    it('does not convert an identity-only or nonfinite coordinate into a physical surface', () => {
        const h = fixture();
        expect(pickedSurfacePosition(h.hit(1, [11, 48]))).toBeNull();
        expect(pickedSurfacePosition(h.hit(1, [11, 48, NaN]))).toBeNull();
    });

    it('peels an excluded foreground draft for the selected surface and always restores suppression', async () => {
        const h = fixture();
        h.deck.pickMultipleObjects.mockReturnValue([h.hit(1), h.hit(2)]);
        h.options.accept = targets => targets[0].featureId !== '1';
        h.deck.pickObject.mockImplementation(() => {
            expect(h.suppressed.has(1)).toBe(true);
            return h.hit(2, [11, 48, 135]);
        });
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate?.position[2]).toBe(135);
        expect(h.deck.pickObject).toHaveBeenCalledOnce();
        expect(h.suppressed.size).toBe(0);
        h.deck.pickObject.mockImplementation(() => {
            throw Error('device lost');
        });
        await expect(h.picker.pickGeometry([500, 350], h.options)).rejects.toThrow('device lost');
        expect(h.suppressed.size).toBe(0);
    });

    it('rejects a surface readback that no longer names the chosen object', async () => {
        const h = fixture();
        h.deck.pickMultipleObjects.mockReturnValue([h.hit(1)]);
        h.deck.pickObject.mockReturnValue(h.hit(2));
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate).toBeUndefined();
    });

    it('refines source lines before surfaces with no depth query, preserving XYZ and 2D display semantics', async () => {
        const h = fixture();
        h.source.parts = [
            {
                points: [
                    [11, 48, 50],
                    [11.001, 48, 150]
                ],
                line: true,
                closed: false
            }
        ];
        h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
        const position = [11.0005, 48, 100],
            pixel = h.viewport.project(position);
        const result = await h.picker.pickGeometry([pixel[0], pixel[1]], h.options);
        expect(result.candidate?.key).toContain(':s0');
        expect(result.candidate?.position[2]).toBeCloseTo(100, 1);
        const ground = h.viewport.project([position[0], position[1], 0]);
        expect(
            (await h.picker.pickGeometry([ground[0], ground[1]], {...h.options, flattenZ: true})).candidate
                ?.position[2]
        ).toBe(0);
        expect(h.deck.pickObject).not.toHaveBeenCalled();
    });

    it('refines geometry in the actual first-person viewport rather than the retained map camera', async () => {
        const h = fixture();
        const view = new FirstPersonViewport({
            width: 1000,
            height: 700,
            longitude: 11,
            latitude: 48,
            position: [0, 0, 100],
            pitch: 0,
            bearing: 0
        });
        const position: [number, number, number] = [11, 48.0005, 100],
            pixel = view.project(position);
        h.deck.getViewports.mockReturnValue([view]);
        h.source.parts = [{points: [position], line: false, closed: false}];
        h.deck.pickMultipleObjects.mockReturnValue([{...h.hit(), viewport: view}]);
        expect((await h.picker.pickGeometry([pixel[0], pixel[1]], h.options)).candidate?.position).toEqual(
            position
        );
        expect(h.deck.pickObject).not.toHaveBeenCalled();
    });

    it('refines a source line whose other endpoint lies behind the camera', async () => {
        const h = fixture();
        h.setViewport(
            new WebMercatorViewport({
                width: 1555,
                height: 1391,
                longitude: 11.625705744539573,
                latitude: 48.231868116614734,
                zoom: 16.173423152264448,
                pitch: 68.44308175262151,
                bearing: 350.39624489258654,
                fovy: DECK_MAP_FOV_DEGREES,
                nearZMultiplier: DECK_MAP_NEAR_Z_MULTIPLIER,
                farZMultiplier: DECK_MAP_FAR_Z_MULTIPLIER
            })
        );
        const points = [
            [361.51239013671875, -6038.67333984375, 536.7999877929688],
            [375.9411926269531, -5995.0078125, 536.75]
        ].map(offset => addMetersToLngLat([11.62353515625, 48.27392578125, 0], offset) as GeometryPosition);
        h.source.parts = [{points, line: true, closed: false, vertices: false}];
        h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
        const cursor = h.viewport.project(points[1] as number[]);
        const result = await h.picker.pickGeometry([cursor[0], cursor[1]], h.options);
        expect(result.candidate?.key).toContain(':s0');
        const projected = h.viewport.project(result.candidate!.position as number[]);
        expect(Math.hypot(projected[0] - cursor[0], projected[1] - cursor[1])).toBeLessThan(4);
        expect(projected[2]).toBeGreaterThan(0);
        expect(projected[2]).toBeLessThan(1);
        expect(h.deck.pickObject).not.toHaveBeenCalled();
    });

    it('caches by installed source owner and refreshes only when that owner changes', async () => {
        const h = fixture();
        h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
        h.deck.pickObject.mockReturnValue(h.hit());
        await h.picker.pickGeometry([500, 350], h.options);
        h.owners.set(2, {});
        await h.picker.pickGeometry([500, 350], h.options);
        expect(h.scene.snapGeometry).toHaveBeenCalledOnce();
        h.owners.set(1, {});
        await h.picker.pickGeometry([500, 350], h.options);
        expect(h.scene.snapGeometry).toHaveBeenCalledTimes(2);
    });

    it('retains surface availability when source refinement reaches its point budget', async () => {
        const h = fixture();
        h.source.parts = null;
        h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
        h.deck.pickObject.mockReturnValue(h.hit());
        const result = await h.picker.pickGeometry([500, 350], h.options);
        expect(result.limited).toBe(true);
        expect(result.candidate?.key).toBe('1:surface');
    });

    it('stops source exports when the per-request refinement budget is exhausted', async () => {
        const h = fixture();
        h.source.parts = [
            {points: Array.from({length: 20000}, () => [0, -80, 0]), line: false, closed: false}
        ];
        const hits = Array.from({length: 32}, (_, i) => {
            h.owners.set(i, {});
            return h.hit(i);
        });
        h.deck.pickMultipleObjects.mockReturnValue(hits);
        h.deck.pickObject.mockReturnValue(hits[0]);
        expect((await h.picker.pickGeometry([500, 350], h.options)).limited).toBe(true);
        expect(h.scene.snapGeometry.mock.calls.length).toBeLessThanOrEqual(3);
        expect(h.deck.pickObject).toHaveBeenCalledOnce();
    });

    it('does not invent height for a surface without provenance', async () => {
        const h = fixture();
        h.source.surfaceHasHeight = false;
        h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
        h.deck.pickObject.mockReturnValue(h.hit());
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate).toBeUndefined();
        expect(h.deck.pickObject).not.toHaveBeenCalled();
        expect(
            (await h.picker.pickGeometry([500, 350], {...h.options, flattenZ: true})).candidate?.position[2]
        ).toBe(0);
    });

    it('accepts a semantic/composite hit by capability and its forwarded global identity', async () => {
        const h = fixture();
        const composite = new ScatterplotLayer({id: 'semantic', data: [], geometryPickEligible: 'surface'});
        h.deck.props.layers = [[composite], new ScatterplotLayer({id: 'labels', data: []})];
        const hit = {...h.hit(), layer: composite, sourceLayer: composite};
        h.deck.pickMultipleObjects.mockReturnValue([hit]);
        h.deck.pickObject.mockReturnValue(hit);
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate?.key).toBe('1:surface');
        expect(h.deck.pickMultipleObjects).toHaveBeenCalledWith(
            expect.objectContaining({layerIds: ['semantic']})
        );
        expect(h.deck.pickObject).toHaveBeenCalledWith(expect.objectContaining({layerIds: ['semantic']}));
    });

    it('never promotes a wide ribbon or icon to the native mesh surface behind its shared identity', async () => {
        const h = fixture();
        const layer = new ErdblickVectorLayer({
            id: 'ribbon',
            data: [],
            scene: h.scene as never,
            flattenZ: false,
            geometryPickEligible: 'source'
        });
        h.deck.props.layers = [layer];
        h.deck.pickMultipleObjects.mockReturnValue([{...h.hit(), layer, sourceLayer: layer}]);
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate).toBeUndefined();
        expect(h.deck.pickObject).not.toHaveBeenCalled();
    });

    it('can reach a surface covered by a wide ribbon with the same scene identity', async () => {
        const h = fixture();
        const ribbon = new ErdblickVectorLayer({
            id: 'ribbon',
            data: [],
            scene: h.scene as never,
            flattenZ: false,
            geometryPickEligible: 'source'
        });
        h.deck.props.layers = [h.layer, ribbon];
        // All vector passes share suppression: peeling the ribbon also removes
        // its surface. The final depth query must retain that face without
        // querying the ribbon as a physical surface.
        h.deck.pickMultipleObjects.mockReturnValue([{...h.hit(), layer: ribbon, sourceLayer: ribbon}]);
        h.deck.pickObject.mockReturnValue(h.hit());
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate?.key).toBe('1:surface');
        expect(h.deck.pickObject).toHaveBeenCalledOnce();
        expect(h.deck.pickMultipleObjects).toHaveBeenCalledOnce();
        expect(h.deck.pickObject).toHaveBeenCalledWith(
            expect.objectContaining({layerIds: ['geometry'], unproject3D: true})
        );
        h.deck.pickObject.mockReturnValue(null); // outside the actual face, but still inside the ribbon
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate).toBeUndefined();
    });

    it('restricts drawing composites to their surface child and preserves composite pick identities', async () => {
        const h = fixture();
        const composite = new DrawingLayer({
            id: 'drawing',
            data: [],
            scene: h.scene as never,
            flattenZ: false,
            drawingPass: 'geometry',
            disabledPickIndices: new Set(),
            drillPickEligible: true,
            navigationAnchorEligible: false,
            geometryPickEligible: 'source'
        });
        const ribbon = new ErdblickVectorLayer({
            id: 'drawing-vectors',
            data: [],
            scene: h.scene as never,
            flattenZ: false,
            geometryPickEligible: 'source'
        });
        vi.spyOn(composite, 'getSubLayers').mockReturnValue([h.layer, ribbon]);
        h.deck.props.layers = [composite];
        h.deck.pickMultipleObjects.mockReturnValue([{...h.hit(), layer: composite, sourceLayer: ribbon}]);
        h.deck.pickObject.mockReturnValue({...h.hit(), layer: composite});
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate?.key).toBe('1:surface');
        expect(h.deck.pickObject).toHaveBeenCalledWith(expect.objectContaining({layerIds: ['geometry']}));
    });

    it('uses the front actual face among admitted identities rather than the front painted ribbon', async () => {
        const h = fixture();
        const ribbon = new ErdblickVectorLayer({
            id: 'ribbon',
            data: [],
            scene: h.scene as never,
            flattenZ: false,
            geometryPickEligible: 'source'
        });
        h.deck.props.layers = [h.layer, ribbon];
        h.deck.pickMultipleObjects.mockReturnValue([
            {...h.hit(1), layer: ribbon, sourceLayer: ribbon},
            h.hit(2)
        ]);
        h.deck.pickObject.mockImplementation(() => {
            expect(h.suppressed.size).toBe(0);
            return h.hit(2);
        });
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate?.key).toBe('2:surface');
    });

    it('uses the rendered GLTF surface identity without treating its local index as a scene index', async () => {
        const h = fixture(),
            layer = new DeckGltfNodeLayer({id: 'mesh', geometryPickEligible: 'surface'} as never);
        vi.spyOn(layer, 'resolveSurfaceFeatures').mockReturnValue([
            {mapTileKey: 'gltf', featureId: 'building'}
        ]);
        h.deck.props.layers = [layer];
        const hit = {...h.hit(99), layer, sourceLayer: layer, object: undefined};
        h.deck.pickMultipleObjects.mockReturnValue([hit]);
        h.deck.pickObject.mockReturnValue(hit);
        expect((await h.picker.pickGeometry([500, 350], h.options)).candidate?.key).toBe('mesh:99:surface');
        expect(h.deck.pickMultipleObjects).not.toHaveBeenCalled();
        expect(h.deck.pickObject).toHaveBeenCalledOnce();
        expect(h.deck.pickObject).toHaveBeenCalledWith(
            expect.objectContaining({layerIds: ['mesh'], unproject3D: true})
        );
        expect(h.scene.snapGeometry).not.toHaveBeenCalled();
        expect(h.scene.resolvePick).not.toHaveBeenCalled();

        h.deck.props.layers = [layer, h.layer];
        h.deck.pickMultipleObjects.mockReturnValue([]);
        const rejected = await h.picker.pickGeometry([500, 350], {...h.options, accept: () => false});
        expect(h.deck.pickMultipleObjects).toHaveBeenCalledWith(
            expect.objectContaining({layerIds: ['geometry']})
        );
        expect(rejected.candidate).toBeUndefined();
    });

    it.each(['source', 'camera', 'origin', 'caller', 'view'])(
        'rejects a cloud lookup after its %s lifetime changes',
        async change => {
            const h = fixture();
            let active = true;
            h.options.current = () => active;
            let finish!: (value: [number, number, number]) => void;
            h.scene.cloudSampleStores.mockReturnValue([{key: 7n, first: 0, end: 10}]);
            h.scene.cloudSample.mockReturnValue(
                new Promise(resolve => {
                    finish = resolve;
                })
            );
            h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
            h.deck.pickObject.mockReturnValue(h.hit(3));
            const pixel = h.viewport.project([11, 48, 100]);
            const request = h.picker.pickGeometry([pixel[0], pixel[1]], h.options);
            expect(h.layer.setSamplePick).toHaveBeenLastCalledWith();
            if (change === 'source') h.owners.set(1, {});
            if (change === 'camera')
                h.setViewport(
                    new WebMercatorViewport({width: 1000, height: 700, longitude: 12, latitude: 48, zoom: 17})
                );
            if (change === 'origin')
                h.setViewport(
                    new WebMercatorViewport({
                        x: 40,
                        y: 60,
                        width: 1000,
                        height: 700,
                        longitude: 11,
                        latitude: 48,
                        zoom: 17,
                        pitch: 65,
                        bearing: 30
                    })
                );
            if (change === 'caller') active = false;
            if (change === 'view') h.picker.destroy();
            finish([11, 48, 100]);
            expect((await request).candidate).toBeUndefined();
        }
    );

    it.each(['earlier', 'later', 'excluded'])('handles a recycled %s pick index during a cloud lookup', async order => {
        const h = fixture();
        h.source.parts = [{points: [[11, 48, 100]], line: false, closed: false}];
        if (order === 'excluded') h.options.accept = targets => targets[0].featureId !== '1';
        h.scene.cloudSampleStores.mockImplementation((...args: unknown[]) =>
            args[0] === 2 ? [{key: 7n, first: 0, end: 10}] : []
        );
        let finish!: (value: [number, number, number]) => void;
        h.scene.cloudSample.mockReturnValue(
            new Promise(resolve => {
                finish = resolve;
            })
        );
        const vertex = h.hit(1), cloud = h.hit(2);
        h.deck.pickMultipleObjects.mockReturnValue(order === 'earlier' ? [vertex, cloud] : [cloud, vertex]);
        h.deck.pickObject.mockReturnValue(h.hit(3));
        const p = h.viewport.project([11, 48, 100]),
            request = h.picker.pickGeometry([p[0], p[1]], h.options);
        expect(h.scene.cloudSample).toHaveBeenCalledOnce();
        h.owners.set(1, {});
        finish([11, 48, 100]);
        const result = await request;
        if (order === 'excluded') expect(result.candidate?.key).toBe('2:cloud');
        else expect(result).toEqual({cancelled: true});
        if (order !== 'earlier') expect(h.scene.snapGeometry).not.toHaveBeenCalled();
        expect(h.deck.pickMultipleObjects).toHaveBeenCalledOnce();
        expect(h.deck.pickObject).toHaveBeenCalledOnce();
    });

    it('returns an exact cloud sample and restores ordinal picking even when a readback fails', async () => {
        const h = fixture(),
            sample: [number, number, number] = [11, 48, 123.456789];
        h.scene.cloudSampleStores.mockReturnValue([{key: 7n, first: 0, end: 10}]);
        h.scene.cloudSample.mockResolvedValue(sample);
        h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
        h.deck.pickObject.mockReturnValue(h.hit(3));
        const p = h.viewport.project(sample);
        expect((await h.picker.pickGeometry([p[0], p[1]], h.options)).candidate?.position).toEqual(sample);
        expect(h.scene.cloudSample).toHaveBeenCalledWith(1, 7n, 3);
        expect(h.scene.cloudSampleStores).toHaveBeenCalledOnce();
        expect(h.scene.cloudSampleStores).toHaveBeenCalledWith(1);
        expect(h.deck.pickObject).toHaveBeenCalledWith(expect.objectContaining({unproject3D: false}));
        expect(h.scene.snapGeometry).not.toHaveBeenCalled();
        h.deck.pickObject.mockImplementation(() => {
            throw Error('readback');
        });
        await expect(h.picker.pickGeometry([p[0], p[1]], h.options)).rejects.toThrow('readback');
        expect(h.layer.setSamplePick).toHaveBeenLastCalledWith();
    });

    it('keeps acquisition independent across views', async () => {
        const a = fixture(),
            b = fixture();
        for (const h of [a, b]) {
            h.deck.pickMultipleObjects.mockReturnValue([h.hit()]);
            h.deck.pickObject.mockReturnValue(h.hit());
        }
        a.picker.destroy();
        expect((await a.picker.pickGeometry([500, 350], a.options)).candidate).toBeUndefined();
        expect((await b.picker.pickGeometry([500, 350], b.options)).candidate?.position[2]).toBe(100);
        expect(a.deck.pickObject).not.toHaveBeenCalled();
    });
});
