# Deck Render View Contract (Task 3 freeze)

Purpose: freeze the renderer-agnostic contract from current call sites before introducing `IRenderView` / `ITileVisualization`.

## Required `IRenderView` API

### Lifecycle
- `setup(): Promise<void>`
- `destroy(): Promise<void>`
- `isAvailable(): boolean`
- `requestRender(): void`

### View state and camera
- `getSceneMode(): unknown`
- `setViewFromState(...): void`
- `getViewState(): unknown`
- `computeViewport(): unknown`
- `getCameraHeadingDegrees(): number`

During an active split-view gesture, `DeckMapView` coalesces the newest camera
pose to one preview per animation frame. `MapViewService` applies the
selected position or movement synchronization policy and routes that preview
directly to sibling Deck renderers. Preview consumers update only their
controlled Deck camera. The settled gesture calls `MapViewState.setView`
to commit synchronized cameras atomically. `MapViewService` derives tile coverage;
`AppStateService` coordinates completed notifications, storage and URL persistence.

### Interaction and picking
- `drillPickFeatures(screenPos, radius, maxObjects): Promise<RenderedFeaturePickResult>`
- `pickCartographic(screenPos: {x: number; y: number}): unknown`

Picking returns canonical tile/feature identities after resolving any structured
foreign references through the target map's `/locate` endpoint. Raw GPU records
retain the source subset and named reference until that resolution succeeds.
Only interacted records gain sparse canonical aliases for highlighting; retiring
their contribution removes those aliases. Navigation remains synchronous and
uses local identities or already located references. Click and hover consumers
recheck their current intent after the asynchronous lookup.

The GPU chooses the visible fragment using the style's drawing order. For a
3D pick it returns the physical depth of that fragment before drawing-order
bias. A semantic overlay returns the depth of its supporting surface. Hover
reads identities while the pointer moves and resolves mesh depth once it rests.
Starting a camera gesture samples the surface immediately.

### UI integration
- `getCanvasClientRect(): DOMRect`
- `onTick(cb: () => void): void`
- `offTick(cb: () => void): void`

### Navigation controls
- `moveUp(): void`
- `moveDown(): void`
- `moveLeft(): void`
- `moveRight(): void`
- `zoomIn(): void`
- `zoomOut(): void`
- `resetOrientation(): void`

### Streams / events
- `hoveredFeatureIds` stream with payload:
  - `featureIds: (TileFeatureId | null | string)[]`
  - `position: {x: number, y: number}`

### Scene bridge
- `getSceneHandle(): IRenderSceneHandle`

## Current call-site traceability

### `app/mapview/view.component.ts`
- uses projection/rebuild behavior from mode state
- uses `mapView.hoveredFeatureIds`
- uses canvas rect for popover anchoring

### `app/mapview/view-ui.component.ts`
- uses scene mode state for 2D/3D toggle button
- uses tick callback + camera heading for compass
- uses navigation methods for buttons

### `app/mapview/view-container.component.ts`
- binds keyboard shortcuts to navigation methods

### `app/mapview/deck/deck-view.controller.ts`
- subscribes to map service topics for render/destroy/pick/move updates

## Per-canvas ownership

`DeckMapView` remains the renderer lifetime owner. It creates Deck and its device,
attaches the scene, handles context loss, sizes the canvas, invalidates rendering,
and commits camera state. Camera synchronization and first-person transitions
remain here because they share preview/commit and view-removal boundaries.

| Collaborator | Owned state and inputs |
| --- | --- |
| `DeckBackground` (`deck-background.presentation.ts`) | XYZ/WMS layers, request options, signature and removal; receives normalized background values and the registry. |
| `DeckSearchOverlay` (`deck-search-overlay.presentation.ts`) | Debounce/animation-frame refresh, density layout, pins, source keys and layer IDs; receives result values and viewport/visibility decisions. |
| `DeckTileOverlay` (`deck-tile-overlay.presentation.ts`) | Grid scheduling, geometry, tile-state overlays and outlines; receives tile/grid snapshots and reuses `DeckTileGridLayer`. |
| `DeckLocationOverlay` (`deck-location-overlay.presentation.ts`) | Marker, location/jump-area highlights, fades and label timers; receives geographic/style values, without navigation or search-session ownership. |
| `DeckPicking` (`deck-picking.controller.ts`) | Eligible layers, rendered order, decoding, navigation anchors, coalesced hover samples and readback generations; receives a narrow live Deck/scene/viewport surface and publishes typed hover/click results. |

These are plain objects created for each view, not Angular singleton services.
Overlays do not import application config, search or inspection services.
The renderer projects those services' values and retains inspection/coordinate
actions at its application boundary. Rectangle overlay geometry is shared through
`deck-rectangle-overlay.layer.ts`; there is no duplicate grid implementation.

Destruction unsubscribes application events and stops renderer scheduling, then
destroys picking and all overlay owners before the layer registry. Each owner
cancels its pending work and removes its layers. Queued readbacks and discovery
results cannot publish into a retired owner. Scene buffers and atlases are retired
before Deck/device destruction. Event removal uses the owned Deck canvas, never a
DOM-ID lookup that could return a replacement view's canvas.

## 3D navigation ownership

Feature-relative navigation is split into generic camera behavior and Erdblick representation policy:

- deck.gl's base `Controller` owns target acquisition, gesture lifetime, input origins and public numeric state behind the experimental `_targetNavigation` option. Concrete states and viewports own camera invariants; target-aware transitions reuse that geometry. Erdblick uses `MapController`: pan translates the common-space viewport centre only in Web Mercator X/Y, while rotate/zoom use the radius-aware orbit transform. The fork also supports Globe and Terrain composition, but Erdblick does not enable those controllers.
- `app/mapview/deck/navigation/erdblick-target-navigation.adapter.ts` uses the package-root `InteractionTarget` and `InteractionTargetContext<WebMercatorViewport>` contracts to map Erdblick's rich feature target to a numeric snapshot and public `interactionTargetPosition` changes back to the product indicator lifecycle. No deep imports or downstream controller subclass are needed.
- `app/mapview/deck/navigation/web-mercator-feature-navigation.adapter.ts` owns Erdblick's settled ground-centre conversion and shared map-projection contract. Erdblick chooses the minimum-distance preference; deck.gl applies its analytical metric clamp, without a downstream scalar zoom search. `ErdblickMapView` and direct viewport consumers use the same custom `WebMercatorViewport`: the ordinary far-plane margin is supplemented by a physical -100 m altitude floor for close below-sea-level geometry, while Erdblick's longer bounded horizon cap prevents grazing views from being cut off by math.gl's short default cap. Active camera reconstruction is delegated to deck.gl's public `WebMercatorViewport` planar-pan and orbit/zoom operations.
- `app/mapview/deck/deck-picking.controller.ts` owns eligible-layer traversal and the single physical-depth query shared by explicit navigation targets, controller acquisition and drawing surfaces. `navigation/erdblick-navigation-anchor.util.ts` gates navigation/marker capabilities and delegates physical XYZ decoding to `deck-geometry.util.ts`; source-line refinement belongs to drawing acquisition. The navigation indicator is a fixed-size screen circle.
- `app/mapview/deck/deck-viewport-coverage.util.ts` owns the geographic footprint calculation used for tile coverage. It consumes the shared projection viewport so every renderable ground point is requestable, while keeping geographic normalization and padding separate from navigation math.
- `app/mapview/deck/deck-view.controller.ts` wires the picker, retained pointerless-command policy, navigation indicator and first-person switching to the controller. It does not cache a DOM pointer/touch target for controller acquisition.
- `CameraViewState.position` may be nonzero in active target-relative Deck state and is accepted for backward-compatible exact input. When interaction settles, Erdblick re-expresses the equivalent camera with a ground-centred `[0, 0, 0]` offset for TileLayer LOD, persistence, and view synchronization; longitude/latitude/zoom may change while the projected camera pose remains equivalent. Orthographic views use zero explicitly.

Erdblick passes deck.gl only `[longitude, latitude, altitude]` and view-local screen coordinates. Deck reconstructs pointer/touch gesture origins and owns view-to-canvas offsets; the provider uses the supplied viewport for one synchronous filtered pick and returns the target's honest projected view-local pixel. Feature IDs, target origin, picking records and rendered layer objects remain application state because their lifetime is tied to tile and visualization updates.

## Not in first delivery parity scope
- OSM base map parity
- search marker parity
- zoom-to-rectangle animation parity
- right-click tile outline parity

## Drawing and measurement presentation

Each drawing session captures a stable view ID and 2D/3D space. A projection
change or view removal pauses incompatible input. `DrawingToolsService` owns
objects/gestures; Deck receives narrow semantic hooks, projected handles and
working-plane configuration. Pointer placement consumes both pointerdown and
pointerup so navigation cannot retain half a gesture. Handles capture the pointer;
a completed drag commits one native edit, while previews coalesce independently.

`deck-drawing.util.ts` inverts the actual Mercator camera on the physical ECEF
plane and shares projected segment picking with navigation. Snapping reads
original geometry through an installed subset's `snapGeometry`; scene revision
invalidates the bounded cache. It never asks for datasource geometry on pointer
motion. First-person pointer drawing is unavailable. Polar data remains native;
Mercator presentation omissions and fit limits are explicit.

Geometry candidates must satisfy the active Shift constraint. Exclude the edited
vertex and incident segments, retaining other self-geometry. Off-plane projection
requires an explicit option and displays both targets and their displacement.
Local filter subscriptions include the viewport for marker selection: native
filtering reuses cached evaluated paths to distribute at most 1,000 markers over
the visible path. It does not change accepted source, physical metrics or save
state. Remote coverage-only subscription behavior remains unchanged.

Map scale uses the current viewport's projected ground reference, updates on
camera/resize changes and has one owner per view. It makes no data requests and
is hidden when a meaningful ground projection is unavailable.
