import {COORDINATE_SYSTEM, Deck, WebMercatorViewport} from '@deck.gl/core';
import {webgl2Adapter} from '@luma.gl/webgl';
import {IconLayer, PathLayer, TextLayer} from '@deck.gl/layers';
import {lngLatToWorld, unitsPerMeter, worldToLngLat} from '@math.gl/web-mercator';
import type {Device} from '@luma.gl/core';
import {createErdblickVectorLayers, ErdblickVectorLayer} from '../../../app/mapview/deck/erdblick-vector.layer';
import {GpuScene} from '../../../app/mapview/deck/gpu-scene.visualization';
import {navigationTargetFromPickingInfo} from '../../../app/mapview/deck/navigation/erdblick-navigation-anchor.util';
import {DeckContactShading} from '../../../app/mapview/deck/deck-contact-shading.visualization';
import {DeckLayerRegistry} from '../../../app/mapview/deck/deck-layer-registry.util';
import {
    DeckSemanticZIndex,
    isSemanticZIndexPassLayer,
    isSemanticZIndexPickingLayer
} from '../../../app/mapview/deck/deck-semantic-z-index.visualization';
import {DECK_MAP_DEFAULT_ALTITUDE, ErdblickMapView} from '../../../app/mapview/deck/navigation/web-mercator-feature-navigation.adapter';
import {ScreenSpaceSizeExtension} from '../../../app/mapview/deck/screen-space-size.extension';
import {
    GPU_PICK_RECORD_BYTES,
    GPU_RENDER_PACKET_ABI_VERSION,
    GPU_RENDER_PACKET_HEADER_BYTES,
    GpuMaterialFlag,
    GpuPrimitiveKind
} from '../../../app/mapview/deck/gpu-render-packet.model';

const ORIGIN: [number, number, number] = [11.94668514, 57.64600107, 0];
const WIDTH = 620;
const HEIGHT = 500;

/** Sample one raised stroke crossing a lower road and the clear background. */
export async function contactProfiles() {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const gl = canvas.getContext('webgl2', {alpha: true, antialias: false})!;
    const device = await webgl2Adapter.attach(gl);
    const shading = new DeckContactShading(device, gl);
    try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, shading.prepare()!.handle as WebGLFramebuffer);
        gl.clearColor(0, 0, 0, 0);
        gl.clearDepth(1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.clearColor(1, 1, 1, 1);
        gl.scissor(0, 16, 32, 8);
        gl.clearDepth(0.90);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.scissor(16, 0, 8, 32);
        gl.clearDepth(0.899);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        shading.render(new WebMercatorViewport({width: 32, height: 32}));

        // On white, a translucent black shadow and a darkened opaque stroke
        // lose the same amount of light (alpha minus premultiplied red).
        const profile = (y: number) => {
            const pixels = new Uint8Array(4 * 5);
            gl.readPixels(13, y, 5, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            return [0, 4, 8, 12, 16].map(i => pixels[i + 3] - pixels[i]);
        };
        return {background: profile(8), crossing: profile(20)};
    } finally {
        shading.destroy();
        device.destroy();
    }
}

/** Identical input geometry and styling for the two independent renderers. */
interface TestPath {
    points: number[][];
    width: number;
    color: [number, number, number, number];
    layout: 'simple' | 'compact' | 'full';
}

/** Allocate a fixture packet with one material stream and an optional shared pick ID. */
function primitivePacket(scene: GpuScene, index: number, kind: GpuPrimitiveKind, flags: number,
                         stride: number, count: number, selectable = false) {
    const reservation = scene.prepareRender('comparison', ORIGIN, [{
        identity: `path-${index}`, mapTileKey: 'Features:Comparison:Paths:1', styleOrder: 0, lod: 7
    }]);
    const contribution = reservation.contributions[0];
    const stream = GPU_RENDER_PACKET_HEADER_BYTES;
    const descriptor = stream + 48;
    const span = descriptor + 56;
    const pick = span + 16;
    const zIndex = pick + (selectable ? Math.ceil(GPU_PICK_RECORD_BYTES / 8) * 8 : 0);
    const records = zIndex + 16;
    const bytes = new Uint8Array(records + count * stride);
    const view = new DataView(bytes.buffer);
    const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
    const f32 = (offset: number, value: number) => view.setFloat32(offset, value, true);
    u32(0, 0x50475245);
    view.setUint16(4, GPU_RENDER_PACKET_ABI_VERSION, true);
    view.setUint16(6, GPU_RENDER_PACKET_HEADER_BYTES, true);
    u32(8, bytes.length);
    u32(12, 1);
    u32(16, reservation.sceneGeneration);
    u32(20, reservation.packetSequence);
    u32(32, reservation.origin.slot);
    u32(36, 1);
    view.setBigUint64(40, reservation.origin.key, true);
    ORIGIN.forEach((value, axis) => view.setFloat64(48 + axis * 8, value, true));
    for (const [header, offset, length] of [
        [72, stream, 1], [80, descriptor, 1], [88, span, 1],
        [96, pick, Number(selectable)], [104, zIndex, 0], [112, zIndex, 0],
        [120, zIndex, 0], [128, zIndex, 0], [144, zIndex, 0], [152, zIndex, 1]
    ]) {
        u32(header, offset);
        u32(header + 4, length);
    }
    view.setUint16(stream, kind, true);
    view.setUint16(stream + 2, flags, true);
    view.setBigUint64(stream + 4, BigInt(flags + 1), true);
    u32(stream + 12, stride);
    u32(stream + 16, count);
    u32(stream + 20, records);
    u32(stream + 24, count * stride);
    view.setBigUint64(descriptor, contribution.key, true);
    u32(descriptor + 8, contribution.revision);
    u32(descriptor + 12, contribution.slot);
    u32(descriptor + 16, contribution.activationToken);
    u32(descriptor + 24, 1);
    u32(descriptor + 48, 1);
    u32(span + 8, count);
    const semantic = flags & (GpuMaterialFlag.SemanticSupport | GpuMaterialFlag.SemanticOverlay);
    view.setFloat64(zIndex, semantic || selectable ? 1 : Number.NaN, true);
    u32(zIndex + 12, semantic ? 7 : 0);
    if (selectable) {
        u32(descriptor + 32, 1);
        u32(descriptor + 52, 1);
        view.setUint8(pick + 24, 1); // The selectable fixture is a surface.
    }
    return {reservation, contribution, records, bytes, u32, f32};
}

/** Upload real packet records through GpuScene, without replacing its layer or shader plumbing. */
function installPath(scene: GpuScene, path: TestPath, index: number, billboard: boolean, semanticRole = 0): void {
    const simple = path.layout === 'simple';
    const compact = path.layout === 'compact';
    const stride = simple ? 52 : compact ? 76 : 148;
    const flags = GpuMaterialFlag.DepthTest | semanticRole | (billboard ? GpuMaterialFlag.Billboard : 0) |
        (simple ? GpuMaterialFlag.SimplePath : compact ? GpuMaterialFlag.CompactPath : 0);
    const count = path.points.length - 1;
    const {reservation, contribution, records, bytes, u32, f32} = primitivePacket(
        scene, index, GpuPrimitiveKind.PathSegment, flags, stride, count);
    for (let segment = 0; segment < count; ++segment) {
        const start = records + segment * stride;
        const points = simple ? path.points : [
            path.points[Math.max(0, segment - 1)], path.points[segment],
            path.points[segment + 1], path.points[Math.min(count, segment + 2)]
        ];
        points.flat().forEach((value, word) => f32(start + word * 4, value));
        f32(start + (simple ? 24 : compact ? 48 : 96), path.width);
        const color = start + (simple ? 32 : compact ? 56 : 128);
        bytes.set(path.color, color);
        u32(color + 4, reservation.origin.slot);
        u32(color + 8, contribution.slot);
        u32(color + 12, 0xffffffff);
        u32(color + 16, 1 | (segment === 0 ? 2 : 0) |
            (segment === count - 1 ? 4 : 0) | (contribution.activationToken << 8));
    }
    scene.applyPacket(bytes, reservation);
    scene.finishRender(reservation);
}

/**
 * Sample two elevations on a single triangle with one identity. Its north/south
 * grade gives an independent plane equation for the physical height at any hit.
 */
export async function pickInclinedSurface() {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    document.body.append(canvas);
    let scene: GpuScene | undefined;
    let deck: Deck<ErdblickMapView> | undefined;
    let device: Device;
    const scale = unitsPerMeter(ORIGIN[1]);
    const [originX, originY] = lngLatToWorld(ORIGIN);
    try {
        await new Promise<void>((resolve, reject) => {
            deck = new Deck({
                canvas, width: WIDTH, height: HEIGHT, useDevicePixels: false,
                initialViewState: {longitude: ORIGIN[0], latitude: ORIGIN[1], zoom: 15.5, pitch: 62},
                views: new ErdblickMapView(), controller: false, onError: reject,
                onDeviceInitialized: initialized => { device = initialized; },
                onLoad: () => {
                    scene = new GpuScene(device, () => {}, reject);
                    const {reservation, contribution, bytes, records, f32, u32} = primitivePacket(
                        scene, 0, GpuPrimitiveKind.SurfaceTriangle, GpuMaterialFlag.DepthTest, 60, 1, true);
                    [-90, -130, 8, 90, -130, 8, 0, 130, 80].forEach((v, i) => f32(records + 4 * i, v));
                    bytes.fill(255, records + 40, records + 44);
                    u32(records + 44, reservation.origin.slot);
                    u32(records + 48, contribution.slot);
                    u32(records + 56, 1 | (contribution.activationToken << 8));
                    scene.applyPacket(bytes, reservation);
                    scene.finishRender(reservation);
                    scene.publishPresentation();
                    deck!.setProps({layers: [...createErdblickVectorLayers('incline', scene, false)]});
                },
                onAfterRender: () => { if (scene) resolve(); }
            });
        });
        const viewport = deck!.getViewports()[0];
        const grade = 72 / 260;
        return [-80, 45].map(north => {
            const position = worldToLngLat([originX, originY + north * scale]);
            const [x, y] = viewport.project([...position, 8 + (north + 130) * grade]);
            const hit = deck!.pickObject({x: Math.floor(x), y: Math.floor(y), radius: 0, unproject3D: true});
            const target = hit && navigationTargetFromPickingInfo(hit, 0, true);
            if (!hit || !target) {
                throw new Error(`Missing surface depth at (${x}, ${y}), pick ${hit?.index}, coordinate ${hit?.coordinate}`);
            }
            const localNorth = (lngLatToWorld(target.position)[1] - originY) / scale;
            return {id: hit.index, height: target.position[2], expected: 8 + (localNorth + 130) * grade};
        });
    } finally {
        deck?.finalize();
        scene?.destroy();
        canvas.remove();
    }
}

/** Render full production layers side by side and leave the result available for screenshots. */
export async function render(pitch: number, billboard: boolean, pipeline: 'direct' | 'contact' | 'semantic') {
    const paths: TestPath[] = [];
    for (const [index, layout] of (['simple', 'compact', 'full'] as const).entries()) {
        for (const [row, width] of [1, 2, 4].entries()) {
            const y = 95 - index * 70 - row * 20;
            const points = layout === 'simple'
                ? [[-130, y, 0], [130, y + 12, 0]]
                : Array.from({length: 41}, (_, i) => [
                    -130 + i * 6.5, y + i * 0.3 + Math.sin(i * 0.2) * 2, 0
                ]);
            if (layout === 'full' && row === 1) {
                points.splice(0, points.length,
                    [-130, y, 0], [-60, y + 4, 0], [-30, y + 18, 0], [20, y + 2, 0], [130, y + 12, 0]);
            }
            paths.push({points, width, color: [70, 230, 230, 255], layout});
        }
    }
    document.body.innerHTML = '';
    document.body.style.cssText = 'margin:0;background:black;color:white;font:16px sans-serif';
    const title = document.createElement('p');
    title.textContent = `Pitch ${pitch}°, ${billboard ? 'billboard' : 'ground'} lines · pipeline ${pipeline} · groups: simple / compact / full · widths: 1 / 2 / 4 px`;
    document.body.append(title);
    const board = document.createElement('div');
    board.style.cssText = 'display:flex;gap:12px';
    document.body.append(board);
    const results = [];
    const originWorld = lngLatToWorld(ORIGIN);
    const scale = unitsPerMeter(ORIGIN[1]);
    for (const custom of [true, false]) {
        const panel = document.createElement('section');
        const label = document.createElement('h3');
        label.textContent = custom ? 'ErdblickVectorLayer' : 'Deck PathLayer (analytic AA off)';
        panel.append(label);
        const holder = document.createElement('div');
        holder.style.cssText = `position:relative;width:${WIDTH}px;height:${HEIGHT}px`;
        const canvas = document.createElement('canvas');
        holder.append(canvas);
        panel.append(holder);
        board.append(panel);
        const result = await new Promise<{
            coverage: number; partialPixels: number; samples: number; pixels: Uint8Array
        }>((resolve, reject) => {
            let frames = 0;
            let installed = false;
            let device: Device;
            let shading: DeckContactShading | undefined;
            const registry = new DeckLayerRegistry();
            const semantic = custom && pipeline === 'semantic' ? new DeckSemanticZIndex(registry) : undefined;
            const deck = new Deck({
                canvas, width: WIDTH, height: HEIGHT, useDevicePixels: false,
                views: new ErdblickMapView(), controller: false, _animate: true,
                initialViewState: {longitude: ORIGIN[0], latitude: ORIGIN[1], zoom: 16.5, pitch, bearing: 0},
                deviceProps: {type: 'webgl', webgl: {antialias: true, preserveDrawingBuffer: true}},
                effects: semantic ? [semantic] : [],
                layerFilter: ({layer}) => !isSemanticZIndexPassLayer(layer.id) && !isSemanticZIndexPickingLayer(layer.id),
                onDeviceInitialized: initializedDevice => { device = initializedDevice; },
                onError: reject,
                onBeforeRender: () => {
                    if (shading) deck.props._framebuffer = shading.prepare();
                },
                onLoad: () => {
                    if (custom) {
                        if (pipeline === 'contact') {
                            shading = new DeckContactShading(device, canvas.getContext('webgl2')!);
                        }
                        const scene = new GpuScene(device, () => {}, reject);
                        paths.forEach((path, index) => installPath(scene, path, index, billboard,
                            semantic ? GpuMaterialFlag.SemanticOverlay : 0));
                        if (semantic) {
                            installPath(scene, {
                                points: [[-300, 0, 0], [300, 0, 0]], width: 1600,
                                color: [0, 0, 0, 255], layout: 'simple'
                            }, 99, false, GpuMaterialFlag.SemanticSupport);
                        }
                        scene.publishPresentation();
                        const layer = new ErdblickVectorLayer({
                            id: 'custom', scene, flattenZ: false,
                            coordinateSystem: COORDINATE_SYSTEM.LNGLAT
                        });
                        if (semantic) {
                            registry.setDeck(deck);
                            registry.upsert(layer.id, layer, 0);
                            semantic.bindScene(scene, false);
                        } else {
                            deck.setProps({layers: [layer]});
                        }
                    } else {
                        deck.setProps({layers: [new PathLayer<TestPath>({
                            id: 'stock', data: paths,
                            getPath: path => path.points.map(point => {
                                const [lon, lat] = worldToLngLat([
                                    originWorld[0] + point[0] * scale, originWorld[1] + point[1] * scale
                                ]);
                                return [lon, lat, point[2]] as [number, number, number];
                            }),
                            // Stock PathLayer multiplies billboard widths by its focal
                            // distance a second time. Compare equal CSS-pixel strokes.
                            getWidth: path => path.width / (billboard ? DECK_MAP_DEFAULT_ALTITUDE : 1),
                            getColor: path => path.color,
                            widthUnits: 'pixels', billboard, capRounded: true, jointRounded: true,
                            antialiasing: false,
                            coordinateSystem: COORDINATE_SYSTEM.LNGLAT
                        })]});
                    }
                    installed = true;
                },
                onAfterRender: ({gl}) => {
                    shading?.render(deck.getViewports()[0]);
                    if (!installed || ++frames < 8) return;
                    const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
                    gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                    let coverage = 0;
                    let partialPixels = 0;
                    for (let i = 1; i < pixels.length; i += 4) {
                        coverage += pixels[i];
                        if (pixels[i] > 0 && pixels[i] < 225) ++partialPixels;
                    }
                    if (!coverage) return;
                    deck.setProps({_animate: false});
                    resolve({coverage, partialPixels, samples: gl.getParameter(gl.SAMPLES), pixels});
                }
            });
        });
        results.push(result);
    }
    let difference = 0;
    for (let i = 1; i < results[0].pixels.length; i += 4) {
        difference += Math.abs(results[0].pixels[i] - results[1].pixels[i]);
    }
    return {
        renderers: results.map(({pixels, ...statistics}) => statistics),
        relativePixelDifference: difference / results[1].coverage
    };
}

/**
 * Measure actual raster sizes while one retained scene changes zoom and tilt.
 * Three path layouts, an icon and a text label sit 500 m above the ground.
 * Nothing is rebuilt between cameras: both the first frame and settled frames
 * must use the current projection, just as during an interactive zoom gesture.
 */
export async function measureScreenSizes() {
    document.body.innerHTML = '';
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    const cameras = [0, 55, 70, 73].flatMap(pitch =>
        [13.3, 13.5, 13.7, 13.8, 13.9, 14].map(zoom => ({pitch, zoom})));
    const measurements: Array<{camera: number; frame: number; sizes: number[][]}> = [];
    const world = lngLatToWorld(ORIGIN);
    const scale = unitsPerMeter(ORIGIN[1]);
    const position = (x: number, y: number) => [
        ...worldToLngLat([world[0] + x * scale, world[1] + y * scale]), 500
    ] as [number, number, number];
    return new Promise<typeof measurements>((resolve, reject) => {
        let camera = 0;
        let frames = 0;
        let installed = false;
        let scene: GpuScene;
        let device: Device;
        const viewState = () => ({longitude: ORIGIN[0], latitude: ORIGIN[1], bearing: 0, ...cameras[camera]});
        const deck = new Deck({
            canvas, width: WIDTH, height: HEIGHT, useDevicePixels: false,
            views: new ErdblickMapView(), controller: false, _animate: true,
            viewState: viewState(),
            deviceProps: {type: 'webgl', webgl: {antialias: true, preserveDrawingBuffer: true}},
            onDeviceInitialized: value => { device = value; },
            onError: reject,
            onLoad: () => {
                scene = new GpuScene(device, () => {}, reject);
                (['simple', 'compact', 'full'] as const).forEach((layout, i) => {
                    // Separate paths horizontally so high pitch cannot make
                    // one stroke occlude another and corrupt its pixel bounds.
                    const x = -200 + i * 200;
                    const y = -120;
                    const color: [number, number, number, number] = [0, 0, 0, 255];
                    color[i] = 255;
                    installPath(scene, {
                        points: layout === 'simple' ? [[x - 60, y, 500], [x + 60, y, 500]]
                            : [[x - 60, y, 500], [x, y, 500], [x + 60, y, 500]],
                        width: 6, color, layout
                    }, i, true);
                });
                scene.publishPresentation();
                const atlas = document.createElement('canvas');
                atlas.width = atlas.height = 32;
                const context = atlas.getContext('2d')!;
                context.fillStyle = 'yellow';
                context.fillRect(0, 0, 32, 32);
                deck.setProps({layers: [
                    new ErdblickVectorLayer({id: 'paths', scene, flattenZ: false,
                        coordinateSystem: COORDINATE_SYSTEM.LNGLAT}),
                    new IconLayer({id: 'icon', data: [position(-500, -300)],
                        iconAtlas: atlas.toDataURL(), iconMapping: {square: {x: 0, y: 0, width: 32, height: 32, mask: false}},
                        getIcon: () => 'square', getPosition: item => item, getSize: 32,
                        sizeUnits: 'pixels', billboard: true, extensions: [new ScreenSpaceSizeExtension()]}),
                    new TextLayer({id: 'label', data: [position(500, -300)],
                        getText: () => 'HHHH', getPosition: item => item, getSize: 24,
                        getColor: [255, 0, 255, 255], fontFamily: 'sans-serif',
                        background: true, getBackgroundColor: [0, 255, 255, 255], backgroundPadding: [3, 3],
                        sizeUnits: 'pixels', billboard: true, extensions: [new ScreenSpaceSizeExtension()]})
                ]});
                installed = true;
            },
            onAfterRender: ({gl}) => {
                if (!installed) return;
                const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
                gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                const bounds = Array.from({length: 6}, () => [WIDTH, HEIGHT, -1, -1]);
                for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
                    const offset = (y * WIDTH + x) * 4;
                    // Mixed glyph/background edge pixels can look blue even
                    // though they belong to neither blue path nor blue glyph.
                    // Measure only pixels close to an authored primary color.
                    if ([0, 1, 2].some(channel => pixels[offset + channel] > 30 && pixels[offset + channel] < 220)) continue;
                    const bits = (pixels[offset] >= 220 ? 1 : 0) |
                        (pixels[offset + 1] >= 220 ? 2 : 0) | (pixels[offset + 2] >= 220 ? 4 : 0);
                    const index = [1, 2, 4, 3, 5, 6].indexOf(bits);
                    if (index < 0) continue;
                    const box = bounds[index];
                    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
                    box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
                }
                // Font/atlas initialization precedes the camera sweep.
                if (camera === 0 && bounds.some(box => box[2] < 0)) return;
                measurements.push({camera, frame: frames, sizes: bounds.map(([x0, y0, x1, y1]) =>
                    [Math.max(0, x1 - x0 + 1), Math.max(0, y1 - y0 + 1)])});
                if (++frames < 3) return;
                frames = 0;
                if (++camera < cameras.length) {
                    deck.setProps({viewState: viewState()});
                } else {
                    deck.finalize();
                    scene.destroy();
                    resolve(measurements);
                }
            }
        });
    });
}
