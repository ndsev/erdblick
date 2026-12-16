import { COORDINATE_SYSTEM } from "@deck.gl/core";
import type { Viewport } from "../../../build/libs/core/erdblick-core";
import { coreLib } from "../../integrations/wasm.adapter";
import type { TileGridMode } from "../mapview.model";
import {
    autoTileGridLevel,
    coarsenedTileLevel,
    tileGridExtentForLevel,
    tileGridLatToNormY,
    type TileGridLevelExtent,
    tileGridLonToNormX,
    wrapColumnIntoExtent
} from "../tile-grid-visibility.util";
import type { DeckLayerRegistry } from "./deck-layer-registry.util";
import { DECK_OVERLAY_PARAMETERS } from "./deck-overlay.constants";
import { createRectangleOverlayLayer, rectangleOverlayData } from "./deck-rectangle-overlay.layer";
import {
    TILE_STATE_KIND_EMPTY,
    TILE_STATE_KIND_ERROR,
    tileGridOverlayData,
    type TileGridOverlayDatum,
    TileGridOverlayLayer,
    TileGridStateOverlayLayer
} from "./deck-tile-grid-overlay.layer";

/** Geometry description for one tile-grid overlay level after local normalization. */
interface TileGridOverlayGeometry {
    data: TileGridOverlayDatum[];
    localMin: [number, number];
    localSize: [number, number];
    subdivisionX: number;
    subdivisionY: number;
}

/** Map/layer pair used when aggregating tile-state overlays per visible feature level. */
interface VisibleLayerRef {
    mapId: string;
    layerId: string;
}

/** Integer cell bounds determine the overlay geometry, including its world-wrap seam. */
interface PublishedGridArea {
    mode: TileGridMode;
    extent: TileGridLevelExtent | null;
}

/** Check every input that determines the grid polygons and their shader coordinates. */
function sameGridArea(previous: PublishedGridArea, mode: TileGridMode, next: TileGridLevelExtent | null): boolean {
    const old = previous.extent;
    if (previous.mode !== mode) {
        return false;
    }
    if (!old || !next) {
        return old === next;
    }
    return old.level === next.level && old.coversFullWorldX === next.coversFullWorldX &&
        old.minCol === next.minCol && old.maxCol === next.maxCol &&
        old.minRow === next.minRow && old.maxRow === next.maxRow;
}

/** Current view inputs, read only when a coalesced grid refresh actually runs. */
export interface DeckTileOverlayFrame {
    viewport: Viewport;
    mode: TileGridMode;
    level: number;
    autoLevel: boolean;
    lineColor: [number, number, number, number];
    symbolScale: number;
    altitude: number;
    tileLimit: number;
    layers: readonly (VisibleLayerRef & {level: number})[];
}

/** Owns grid geometry, occupancy coloring, outlines and their scheduled work for one canvas. */
export class DeckTileOverlay {

    private static readonly TILE_GRID_LAYER_KEY = "builtin/tile-grid";
    private static readonly TILE_STATE_LAYER_KEY = "builtin/tile-state";
    private static readonly TILE_OUTLINE_LAYER_KEY = "builtin/tile-outline";
    private static readonly TILE_GRID_MAX_VISIBLE_CELLS = 16 * 1024;
    private static readonly TILE_GRID_DATA_REFRESH_DEBOUNCE_MS = 250;
    private static readonly TILE_STATE_ERROR_COLOR: [number, number, number, number] = [225, 45, 45, 105];
    private static readonly TILE_STATE_EMPTY_COLOR: [number, number, number, number] = [122, 126, 133, 64];

    private gridLine: (PublishedGridArea & {layerKey: string; color: number[]; symbolScale: number}) | null = null;
    private readonly stateRasters = new Map<string, PublishedGridArea & {cells: Uint8Array}>();
    private tileGridOverlayUpdateRaf: number | null = null;
    private tileGridOverlayDataRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private frame: DeckTileOverlayFrame | null = null;
    private destroyed = false;

    /** Accept a snapshot reader and bounded occupancy lookup, not map or tile controllers. */
    constructor(private readonly layerRegistry: DeckLayerRegistry,
                private readonly readFrame: () => DeckTileOverlayFrame | null,
                private readonly occupancyForTile: (tileId: number, layers: VisibleLayerRef[]) => string | null) {}

    /** Replace the context-menu outline from geographic data prepared at the application boundary. */
    setOutline(data: ReturnType<typeof rectangleOverlayData> | null): void {
        if (this.destroyed || !data?.length) this.layerRegistry.remove(DeckTileOverlay.TILE_OUTLINE_LAYER_KEY);
        else this.layerRegistry.upsert(DeckTileOverlay.TILE_OUTLINE_LAYER_KEY,
            createRectangleOverlayLayer(DeckTileOverlay.TILE_OUTLINE_LAYER_KEY, data), 520);
    }

    /** Cancel both refresh schedules before removing this owner's layers. */
    destroy(): void {
        this.destroyed = true;
        this.cancelScheduling();
        this.removeTileGridLayer();
        this.removeTileStateLayers();
        this.layerRegistry.remove(DeckTileOverlay.TILE_OUTLINE_LAYER_KEY);
        this.frame = null;
    }

    /** Schedules one tile-grid overlay refresh on the next animation frame. */
    scheduleUpdate(): void {
        if (this.destroyed || this.tileGridOverlayUpdateRaf !== null) {
            return;
        }
        this.tileGridOverlayUpdateRaf = requestAnimationFrame(() => {
            this.tileGridOverlayUpdateRaf = null;
            this.updateTileGridOverlay();
        });
    }

    /** Recolors tile state after a tile-arrival burst without redrawing the full scene per tile. */
    scheduleDataRefresh(enabled: boolean): void {
        if (this.destroyed || !enabled) {
            return;
        }
        if (this.tileGridOverlayDataRefreshTimer !== null) {
            clearTimeout(this.tileGridOverlayDataRefreshTimer);
        }
        this.tileGridOverlayDataRefreshTimer = setTimeout(() => {
            this.tileGridOverlayDataRefreshTimer = null;
            this.scheduleUpdate();
        }, DeckTileOverlay.TILE_GRID_DATA_REFRESH_DEBOUNCE_MS);
    }

    /** Cancels pending tile-grid overlay refresh work. */
    private cancelScheduling(): void {
        if (this.tileGridOverlayUpdateRaf !== null) {
            cancelAnimationFrame(this.tileGridOverlayUpdateRaf);
            this.tileGridOverlayUpdateRaf = null;
        }
        if (this.tileGridOverlayDataRefreshTimer !== null) {
            clearTimeout(this.tileGridOverlayDataRefreshTimer);
            this.tileGridOverlayDataRefreshTimer = null;
        }
    }

    /** Rebuilds the independent line grid and data-derived tile-state overlays. */
    private updateTileGridOverlay(): void {
        this.frame = this.readFrame();
        if (!this.frame) {
            this.removeTileGridLayer();
            this.removeTileStateLayers();
            return;
        }
        const viewport = this.frame.viewport;
        const layerLevels = this.visibleMapLayerLevels();
        if (layerLevels.length) {
            this.updateTileStateOverlays(layerLevels, viewport);
        } else {
            this.removeTileStateLayers();
        }
        const effectiveGridLevel = this.frame!.autoLevel
            ? autoTileGridLevel(
                this.frame!.altitude,
                this.frame!.mode
            )
            : coarsenedTileLevel(
                this.frame!.level,
                viewport,
                DeckTileOverlay.TILE_GRID_MAX_VISIBLE_CELLS,
                this.frame!.mode
            );
        this.updateTileGridLayer(effectiveGridLevel, viewport);
    }

    /** Deck projects the existing grid as the camera moves. Replace it when the cells or paint change. */
    private updateTileGridLayer(level: number, viewport: Viewport): void {
        const {mode, lineColor, symbolScale} = this.frame!;
        const extent = tileGridExtentForLevel(level, viewport, mode);
        const layerKey = `${DeckTileOverlay.TILE_GRID_LAYER_KEY}/${level}`;
        const previous = this.gridLine;
        if (previous?.layerKey === layerKey && sameGridArea(previous, mode, extent) &&
            symbolScale === previous.symbolScale && lineColor.every((channel, i) => channel === previous.color[i])) {
            return;
        }
        const overlayGeometry = this.tileGridOverlayGeometry(level, extent);
        const layer = new TileGridOverlayLayer({
            id: layerKey,
            data: overlayGeometry.data,
            getPolygon: (datum: TileGridOverlayDatum) => datum.polygon,
            getFillColor: [0, 0, 0, 0],
            coordinateSystem: COORDINATE_SYSTEM.LNGLAT,
            filled: true,
            extruded: false,
            // Keep the overlay quad in unwrapped longitude space. The shader
            // already works with unwrapped/projection-space X coordinates.
            wrapLongitude: false,
            pickable: false,
            gridMode: this.frame!.mode,
            localMin: overlayGeometry.localMin,
            localSize: overlayGeometry.localSize,
            subdivisionX: overlayGeometry.subdivisionX,
            subdivisionY: overlayGeometry.subdivisionY,
            lineColor: this.frame!.lineColor,
            lineWidthPixels: symbolScale,
            parameters: DECK_OVERLAY_PARAMETERS
        });
        this.layerRegistry.upsert(layerKey, layer, 325);
        if (previous && previous.layerKey !== layerKey) {
            this.layerRegistry.remove(previous.layerKey);
        }
        this.gridLine = {mode, extent, layerKey, symbolScale, color: [...lineColor]};
    }

    /** Rebuilds the raster tile-state overlays that color error/empty cells behind the grid lines. */
    private updateTileStateOverlays(
        levels: number[],
        viewport: Viewport
    ): void {
        const visibleLayersByLevel = this.visibleMapLayersByLevel(levels);
        const nextLayerKeys = new Set<string>();
        const {mode, tileLimit} = this.frame!;
        for (const [level, visibleLayers] of visibleLayersByLevel) {
            const extent = tileGridExtentForLevel(level, viewport, mode);
            if (!extent || extent.width * extent.height > DeckTileOverlay.TILE_GRID_MAX_VISIBLE_CELLS) {
                continue;
            }
            const tileIds = coreLib.getTileIds(viewport, level, tileLimit) as number[];
            let cells: Uint8Array | undefined;
            for (const tileId of tileIds) {
                const kind = this.tileStateKindForTile(tileId, visibleLayers);
                if (!kind) {
                    continue;
                }
                const cell = this.tileGridCellForTile(tileId, extent);
                if (!cell) {
                    continue;
                }
                cells ??= new Uint8Array(extent.width * extent.height);
                cells[cell.row * extent.width + cell.col] = kind;
            }
            if (!cells) {
                continue;
            }

            // Compare the final cell colors. Multiple source tiles can land in one
            // projected cell and their priority can change as the camera moves.
            const layerKey = `${DeckTileOverlay.TILE_STATE_LAYER_KEY}/${level}`;
            nextLayerKeys.add(layerKey);
            const previous = this.stateRasters.get(layerKey);
            if (previous && sameGridArea(previous, mode, extent) &&
                cells.every((kind, i) => kind === previous.cells[i])) {
                continue;
            }

            const imageData = this.tileStateImage(extent, cells);
            const overlayGeometry = this.tileStateOverlayGeometry(extent);
            const layer = new TileGridStateOverlayLayer({
                id: layerKey,
                data: overlayGeometry.data,
                getPolygon: (datum: TileGridOverlayDatum) => datum.polygon,
                getFillColor: [255, 255, 255, 255],
                coordinateSystem: COORDINATE_SYSTEM.LNGLAT,
                filled: true,
                extruded: false,
                wrapLongitude: false,
                pickable: false,
                gridMode: this.frame!.mode,
                localMin: overlayGeometry.localMin,
                localSize: overlayGeometry.localSize,
                imageData,
                parameters: DECK_OVERLAY_PARAMETERS
            });
            this.layerRegistry.upsert(layerKey, layer, 300);
            this.stateRasters.set(layerKey, {mode, extent, cells});
        }

        for (const key of this.stateRasters.keys()) {
            if (!nextLayerKeys.has(key)) {
                this.layerRegistry.remove(key);
                this.stateRasters.delete(key);
            }
        }
    }

    /** Expand the compact cell classifications to RGBA only when the texture needs replacing. */
    private tileStateImage(extent: TileGridLevelExtent, cells: Uint8Array): ImageData {
        const pixels = new Uint8ClampedArray(cells.length * 4);
        for (let i = 0; i < cells.length; i++) {
            if (!cells[i]) {
                continue;
            }
            const color = cells[i] === TILE_STATE_KIND_ERROR
                ? DeckTileOverlay.TILE_STATE_ERROR_COLOR
                : DeckTileOverlay.TILE_STATE_EMPTY_COLOR;
            pixels.set(color, i * 4);
        }
        return new ImageData(pixels, extent.width, extent.height);
    }

    /** Return the distinct effective levels supplied by the renderer's visible-layer snapshot. */
    private visibleMapLayerLevels(): number[] {
        return [...new Set(this.frame!.layers.map(layer => layer.level))].sort((a, b) => a - b);
    }

    /** Group the immutable visibility snapshot without consulting application services again. */
    private visibleMapLayersByLevel(levels: number[]): Map<number, VisibleLayerRef[]> {
        const result = new Map(levels.map(level => [level, [] as VisibleLayerRef[]]));
        for (const layer of this.frame!.layers) result.get(layer.level)?.push(layer);
        return result;
    }

    /** Removes every tile-state overlay layer currently registered with deck. */
    private removeTileStateLayers(): void {
        for (const key of this.stateRasters.keys()) {
            this.layerRegistry.remove(key);
        }
        this.stateRasters.clear();
    }

    /** Remove the line layer so re-enabling the grid publishes a fresh layer. */
    private removeTileGridLayer(): void {
        if (this.gridLine) {
            this.layerRegistry.remove(this.gridLine.layerKey);
            this.gridLine = null;
        }
    }

    /** Classifies one tile cell as error, empty, or uncolored across every visible layer at that level. */
    private tileStateKindForTile(tileId: number, visibleLayers: VisibleLayerRef[]): number {
        switch (this.occupancyForTile(tileId, visibleLayers)) {
            case "error":
                return TILE_STATE_KIND_ERROR;
            case "empty":
                return TILE_STATE_KIND_EMPTY;
            default:
                return 0;
        }
    }

    /** Converts a tile id to its raster-cell coordinates inside the current tile-grid extent. */
    private tileGridCellForTile(tileId: number, extent: TileGridLevelExtent): { col: number; row: number } | null {
        const tileBox = coreLib.getTileBox(tileId) as unknown;
        if (!Array.isArray(tileBox) || tileBox.length < 4) {
            return null;
        }
        const west = Number(tileBox[0]);
        const north = Number(tileBox[3]);
        if (!Number.isFinite(west) || !Number.isFinite(north)) {
            return null;
        }
        const colNorm = tileGridLonToNormX(west);
        const rowNorm = tileGridLatToNormY(north, this.frame!.mode);
        const rawCol = Math.floor(colNorm * extent.colCount + 1e-9);
        const rawRow = Math.floor(rowNorm * extent.rowCount + 1e-9);
        const row = Math.max(0, Math.min(extent.rowCount - 1, rawRow));
        const col = wrapColumnIntoExtent(rawCol, extent);
        if (col < 0 || col >= extent.width) {
            return null;
        }
        const rowInExtent = row - extent.minRow;
        if (rowInExtent < 0 || rowInExtent >= extent.height) {
            return null;
        }
        return { col, row: rowInExtent };
    }

    /** Builds the geometry description for one tile-state overlay raster. */
    private tileStateOverlayGeometry(extent: TileGridLevelExtent): TileGridOverlayGeometry {
        const { localMin, localSize } = this.tileGridLocalBounds(extent);
        return {
            data: this.buildTileGridOverlayData(
                extent.west,
                extent.east,
                extent.south,
                extent.north,
                [extent.level],
                extent.coversFullWorldX
            ),
            localMin,
            localSize,
            subdivisionX: extent.width,
            subdivisionY: extent.height
        };
    }

    /** Builds the geometry description for one tile-grid line overlay level. */
    private tileGridOverlayGeometry(level: number, extent: TileGridLevelExtent | null): TileGridOverlayGeometry {
        if (!extent) {
            return {
                data: tileGridOverlayData(),
                localMin: [0, 0],
                localSize: [1, 1],
                subdivisionX: 1,
                subdivisionY: 1
            };
        }
        const { localMin, localSize } = this.tileGridLocalBounds(extent);
        const rowsForLevel = Math.pow(2, Math.max(0, Math.min(22, level)));
        const colsForLevel = this.frame!.mode === "nds" ? rowsForLevel * 2 : rowsForLevel;
        return {
            data: this.buildTileGridOverlayData(
                extent.west,
                extent.east,
                extent.south,
                extent.north,
                [level],
                extent.coversFullWorldX
            ),
            localMin,
            localSize,
            subdivisionX: Math.max(1, Math.round(localSize[0] * colsForLevel)),
            subdivisionY: Math.max(1, Math.round(localSize[1] * rowsForLevel))
        };
    }

    /** Returns the local normalized bounds passed to the tile-grid shader modules. */
    private tileGridLocalBounds(extent: TileGridLevelExtent): { localMin: [number, number]; localSize: [number, number] } {
        return {
            localMin: [
                extent.minCol / extent.colCount,
                extent.minRow / extent.rowCount
            ],
            localSize: [
                Math.max(1e-6, (extent.maxCol - extent.minCol) / extent.colCount),
                Math.max(1e-6, (extent.maxRow - extent.minRow) / extent.rowCount)
            ]
        };
    }

    /**
     * Builds one or two overlay polygons covering the requested bounds.
     * Full-world extents remain split to avoid deck's unstable 360-degree LNGLAT primitive.
     */
    private buildTileGridOverlayData(
        west: number,
        east: number,
        south: number,
        north: number,
        levels: number[],
        coversFullWorldX: boolean
    ): TileGridOverlayDatum[] {
        const polygons = coversFullWorldX
            ? this.tileGridFullWorldPolygons(
                -180,
                180,
                south,
                north,
                this.tileGridFullWorldSplitLongitude(levels)
            )
            : [[
                [west, south],
                [west, north],
                [east, north],
                [east, south]
            ]] as [number, number][][];
        return polygons.map(polygon => ({ polygon }));
    }

    /**
     * A single 360-degree quad is unstable in deck's LNGLAT path. Split the
     * full-world overlay into two adjacent primitives and keep shader space continuous.
     */
    private tileGridFullWorldPolygons(
        west: number,
        east: number,
        south: number,
        north: number,
        splitLongitude: number
    ): [number, number][][] {
        return [
            [
                [west, south],
                [west, north],
                [splitLongitude, north],
                [splitLongitude, south]
            ],
            [
                [splitLongitude, south],
                [splitLongitude, north],
                [east, north],
                [east, south]
            ]
        ];
    }

    /**
     * Keep the full-world split seam away from all visible vertical grid lines.
     * Otherwise the seam itself can swallow one subdivision family.
     */
    private tileGridFullWorldSplitLongitude(levels: number[]): number {
        const finestLevel = levels.reduce(
            (maxLevel, level) => Math.max(maxLevel, Math.max(0, Math.min(22, Math.floor(level)))),
            0
        );
        const finestRowCount = Math.pow(2, finestLevel);
        const finestColCount = this.frame!.mode === "nds" ? finestRowCount * 2 : finestRowCount;
        const splitNormX = 0.5 + 0.5 / Math.max(2, finestColCount);
        return -180 + 360 * splitNormX;
    }
}
