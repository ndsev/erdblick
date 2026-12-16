# URL Guide

Erdblick encodes shareable view state in the browser URL. That makes it easy to bookmark views, send links to colleagues, or preconfigure visualization-only deployments.

<!-- mcp:
title: "Viewer startup state precedence"
keywords: ["URL", "local storage", "default", "startup", "reload", "state"]
hint: "For the running tab, inspect viewer_get_controls rather than reconstructing state from the URL alone. MCP state assignments use canonical runtime objects, not flattened URL encodings."
-->
## Startup State Precedence

Erdblick combines several possible state sources during startup:

1. Built-in application defaults.
2. `/static-config/config.json`.
3. Server-supplied `/config.erdblick.state`, if the backend provides it.
4. User-owned browser `localStorage`.
5. URL query parameters.

The server-supplied `state` object uses the same snapshot shape as Advanced Preferences export/import. It is applied before browser storage and URL hydration, so deployment defaults can guide fresh profiles without overriding a user's saved preferences or an explicit shared link.

State written from server defaults is tracked as config-owned in browser storage. If the backend changes the config defaults later, config-owned values can be replaced. Once the user changes a setting, the stored value becomes user-owned and future server defaults do not overwrite it. Legacy local storage without ownership metadata is treated as user-owned.

## What Gets Stored in the URL?

- Camera state: latitude, longitude, altitude, orientation (heading, pitch, roll), and backward-compatible numeric map-centre offset fields for each view.
- Number of map views, which view is focused, view sync flags (position/movement/projection/layers), and 2D/3D projection mode per view.
- Active maps and the complete layer matrix: which layers are visible in which view and their zoom levels, plus per-view tile-border visibility.
- Background-layer settings: selected imagery (or off), opacity and solid colour per view.
- Enabled styles plus the values of all style options per map layer and view.
- Inspection state: open panels, locked vs. unlocked selections, panel sizes and highlight colors, and any active SourceData selection.
- Search palette state and the last executed query.
- Tile budget limit from the Preferences dialog (max tiles to load).
- Coordinate marker enablement and position.

The URL is pruned automatically so stale maps, styles, panels, and view entries do not accumulate across longer sessions.

Browser-imported stylesheet sources—including styles saved from Feature Search—are local to the browser profile and are not embedded in the URL. Sharing a viewer URL therefore does not transfer those YAML sources; export and import the style when it needs to move between profiles.

A legacy URL without `vid` preserves the current or saved identity mapping and
creates IDs only for new views. On a fresh profile, IDs are generated once for the
effective view count. An explicit full replacement without IDs creates a new
mapping. Partial URLs preserve omitted per-view values. Duplicate or malformed
explicit IDs are rejected before the current state or URL is replaced.

## URL Parameters Reference

The table below lists all query parameters used by erdblick when encoding or restoring UI state.

| Parameter | Scope | Description |
| --- | --- | --- |
| `n` | Global | Number of active map views (1–32). The ordinary split-view UI opens two. |
| `vid` | Global | Ordered, comma-separated logical view IDs, written as nonnegative decimal integers without leading zeros. New views claim the smallest unused integer, starting at `0`. IDs must be unique and match `n` if it is supplied; otherwise the ID list determines the count. |
| `lon`, `lat`, `alt` | Per view | Camera destination (degrees and meters). Values are encoded per view; with multiple views they are stored as colon-separated lists. |
| `h`, `p`, `r` | Per view | Camera orientation in radians (heading, pitch, roll), encoded in the same way as `lon`/`lat`/`alt`. |
| `px`, `py`, `pz` | Per view | Optional local map-centre offset in metres accepted for backward-compatible/exact input. Active target navigation may transiently use a nonzero offset, but ordinary settled state is re-expressed as an equivalent ground-centred camera with zero offset. Legacy links that omit these fields also use zero. |
| `m2d` | Per view | 2D projection mode flag for each view. |
| `scale` | Per view | Show the ground-distance scale bar (`1`, default) or hide it (`0`). |
| `f` | Global | Index of the focused view (0-based), which receives keyboard focus and search-driven camera moves. |
| `sync` | Global | Enabled view synchronisation flags. Contains a subset of `pos`, `mov`, `proj`, and `lay`. |
| `bg` | Per view | Background imagery, opacity and solid colour, encoded as `<layerId>~<opacity>[~rrggbb]`. An empty layer id disables imagery. Omitting the colour uses the default `050505`. |
| `l` | Global | Ordered list of map layer identifiers. Other layer-related parameters index into this list. |
| `v` | Per view | Layer visibility flags per view, aligned with the `l` list. |
| `tb` | Per view | Tile-border visibility flag per view. |
| `z` | Per view | Per-layer zoom level configuration per view, aligned with the `l` list. |
| `tll` | Global | Maximum number of tiles to load (Tiles to load). |
| `s` | Global | Current search query, encoded as `[actionId, query]`. Legacy index-based payloads are still accepted for migration. |
| `m` | Global | Coordinate marker enablement flag. |
| `mp` | Global | Coordinate marker position when enabled (longitude and latitude). |
| `sel` | Global | Inspection panels, selections, sizes and highlight colors. A shape-point selection identifies the original vertex in its datasource and partition. |
| `vx`, `vo`, `dd` | Per view | Show vertices (default off), show occluded vertices (default on), and show digitization direction (default off). |
| `<styleId>~layers~options` | Per style | Style option parameters generated by the style system. See _Style Option Encoding in the URL_ for the exact encoding. |

!!! note "Manual URL editing is optional"
    You rarely need to edit query parameters directly. All values are updated automatically when you interact with the UI. The reference above is primarily useful when you need to construct or debug URLs programmatically.

## Visualization-Only Parameters

When running the visualization-only build or embedding erdblick without UI panels, use URL parameters to set the initial state:

| Parameter | Description |
| --- | --- |
| `lon`, `lat`, `alt` | Center position in degrees and altitude in meters. |
| `h`, `p`, `r` | Camera orientation (radians: heading, pitch, roll). |
| `px`, `py`, `pz` | Optional map-centre offset in metres for backward-compatible/exact camera input. The viewer canonicalizes an equivalent settled pose to a zero offset. |
| `bg` | Background imagery, opacity and optional six-digit solid colour, encoded as `<layerId>~<opacity>[~rrggbb]` per view. |
| `tll` | Maximum number of tiles to load, per view. |

Example:

```
http://localhost:8089/?lon=11.0454671&lat=48.0179306&alt=1000&h=0.5&p=-0.7&bg=osm~30&tll=1024
```

## Multi-View State in Query Parameters

When you enable split view, erdblick still encodes the full layout into the query string. A few points are useful when you inspect or hand-craft URLs:

- The `n` parameter records how many map views are active. A value of `1` means single view, `2` enables split screen.
- Each view saves its vertex visibility and digitization arrows independently. **Map symbol scale (all views)** is a browser preference, so the recipient sees symbols at their own scale.
- Camera and layer-related parameters are encoded per view. Internally, erdblick uses comma-separated lists for per-layer values and colon-separated groups for per-view values. This allows the same parameter to describe all views at once.
- View synchronisation flags (position, movement, projection, and layer sync) are part of the state. They decide whether updates from the focused view are propagated to the other view(s).
- The focused view index is stored so that URL replays preserve which pane responds to keyboard shortcuts and search-based camera moves.

You do not need to set these parameters manually for normal usage, but they make generated URLs stable even for complex multi-view layouts.

Legacy `osm` links from older releases are still accepted during startup and are migrated to the new `bg` state automatically.
Migration uses the active view count and ignores trailing positional entries.

## Presentation Embedding

A paired presentation can load erdblick once and apply later URL states without reloading the iframe document. Start the framed viewer with `embed=presentation`; after application initialization, erdblick announces a versioned `postMessage` capability to its parent. The parent can then submit complete query strings using the same URL format documented above.

Erdblick replaces rather than merges each submitted query, hydrates its existing typed application state, refreshes the derived map/layer/style tree, and acknowledges completion. The acknowledgement means local state reconciliation is complete; tile downloads and progressive rendering may still continue. Messages are accepted only from the direct parent, the first valid HTTP(S) parent origin is pinned for the document lifetime, and requests cannot change the iframe origin or path.

This is a narrow embedding transport, not a general automation API. Browser-local stylesheet source text, transient menus, hover state, and in-progress gestures remain outside the URL contract. Deploy the presentation and erdblick as a compatible pair; unsupported viewers are not detected through a timeout or silently reloaded.

The optional protocol-v2 `reset` flag defaults to true. Omitted presentation state
then resets to detached defaults; `reset: false` hydrates the query while preserving
unaddressed state and open panels. A full reset dismisses runtime searches without
deleting their saved definitions. Those definitions reopen when edited or after a
viewer reload, rather than on an unrelated catalog refresh. Imported local styles are
retained for editing but disabled unless the submitted state explicitly enables
them. Their YAML sources are not deleted or rewritten by a scene transition.

Viewers supporting authored search scenes announce `capabilities: {searches: true}`
in `erdblick:presentation:ready`. The parent must check this capability before
including an optional `searches` array in `erdblick:presentation:apply-url-state`;
older viewers may otherwise ignore the field. Each item uses the existing search
JSON configuration export format, either directly or wrapped in `configuration`.
It supports the query, scope, selected map/layers and views, rendering strategy,
and visualization rules. Up to 50 configurations are accepted and validated before
the scene changes; invalid configurations produce `invalid-searches`.

After applying the URL state, erdblick dismisses previous searches, waits for live
renderers to publish the new camera's tile coverage, and imports the supplied
configurations as fresh, enabled, unpaused sessions. The acknowledgement
means those sessions have started, not that results have finished loading.
`searches: []` explicitly clears runtime searches even with `reset: false`.
Omitting `searches` with `reset: false` preserves existing sessions; omitting it
with the default full reset dismisses them. Bridge-created definitions are removed
when replaced or dismissed so revisiting scenes does not accumulate saved searches.
User-authored saved definitions remain intact. Searches are not part of native
application snapshots or URL query parameters; use this explicit field to author them.

The same version-2 bridge accepts `erdblick:presentation:start-camera-flight`
and `erdblick:presentation:stop-camera-flight`. A flight carries `durationMs`
(1,000–300,000), `pingPong`, `canvasOnly`, and either 2–64 camera `waypoints`
or an `orbit`. An orbit uses `center: [longitude, latitude, altitude]`, plus
`radius` and `height` in metres (1–100,000); it requires `pingPong: false`.
Longitude/latitude are degrees, altitude is the target's world elevation,
and height is above that target. Latitude is limited to ±80 degrees.
The orbit repeats at constant speed with continuous endpoint tangents.
Applying another scene or stopping the flight cancels motion and restores UI.
Flights do not write browser history or persisted camera state.

While the embedded canvas has focus, Shift+R sends
`erdblick:presentation:review-toggle` to the parent using the same bridge version.
Text-entry fields retain normal typing behavior.

## Style Option Encoding in the URL

Style option values can vary by stylesheet, map layer, and view. To keep URLs compact, erdblick encodes all option values for a given style into a single query parameter whose name and value are structured strings:

- The **parameter name** has the form  
  `<short-style-id>~<dash-separated-layer-indices>~<tilde-separated-option-ids>`  
  where the layer indices refer to positions in the internal `layerNames` array.
- The **parameter value** is a sequence of `~`-separated bodies, one per option ID. Each body is a `:`-separated list of per-view strings, and each per-view string is a comma-separated list of values for the participating layers.

For example, a style with short ID `NY0X`, affecting three layers and three boolean options might produce a parameter like:

```text
NY0X~1-2-3~showLanes~showLaneGroups~ADAS=1,0,0:1,0,0~1,1,1:0,0,0~0,0,0:0,0,0
```

Here:

- `NY0X` identifies the stylesheet.
- `1-2-3` points at the affected entries in the `layerNames` array.
- `showLanes~showLaneGroups~ADAS` lists option identifiers.
- The value encodes, for each option in order, a pair of `view0,view1` arrays:
  - `1,0,0:1,0,0` – `showLanes` enabled for the first layer in both views, disabled for the others.
  - `1,1,1:0,0,0` – `showLaneGroups` enabled for all three layers in view 0, disabled in view 1.
  - `0,0,0:0,0,0` – `ADAS` disabled everywhere.

All option values are stored as `0`/`1` numbers (booleans) or plain numbers/strings, depending on the option type. Unknown layers or styles are ignored when a URL is replayed, so links remain reasonably robust across configuration changes.

<!-- mcp:
title: "Sharing viewer links"
keywords: ["share", "link", "URL", "inspection", "style", "persistence"]
hint: "A shared URL is not a copy of backend data or browser-local imported/modified stylesheet source. Verify which state this guide says is encoded before promising reproducibility on another browser. Use viewer_get_share_link to read a share URL for the current view and its localStyleIds/localSearchIds dependencies; localOnly identifies a loopback address."
-->
## Sharing Links

To share a particular map configuration with others, first get the view into the desired state and then capture the URL:

1. Configure the map exactly as needed (activate sources, zoom, tweak styles).
2. Copy the browser URL directly once the view is in the desired state.
3. Share the link with someone who can access the same configured viewer. The
   URL carries cameras, layers, selections and style-option values. Browser-local
   stylesheet source and search overlays are not embedded; export any required
   definitions separately. A loopback address only works on the originating machine.

When you share a picked vertex, the link saves the map and layer, source
partition, datasource ID, feature ID, geometry ordinal and original vertex
index. Clicking a curvature arrow can focus a particular reading for one
connecting lane. Reopening the link selects the vertex and shows the readings
available there now. Choose the connecting lane again if you want to inspect
that particular reading. See [Inspecting a vertex](erdblick-inspection.md#inspecting-a-vertex).

For example, the decoded feature ID `Lane.71:shapepoint#1.2@survey` selects
vertex 2 of geometry 1 on `Lane.71` from datasource `survey`. The panel entry
also carries the tile key, so a vertex in a neighbouring tile has its own entry.

The browser’s Back and Forward buttons move between previously visited URL states. Erdblick treats these as full state transitions and hydrates the matching cameras, layer visibility, selections, and style options accordingly.

Keep a few guidelines in mind when preparing URLs for long-term use:

- Capture the URL after tiles finish loading so that linked users do not need to interact before the state replays.
- If the link should remain valid for a long time, avoid referencing temporary maps or styles that live only in your local config.
- For official documentation, paste the copied URL into Markdown as a reference for screenshots or tutorials.

## Troubleshooting URL State

If a copied URL does not restore the expected state, a few common issues are worth checking first:

- If a link no longer opens correctly, verify that the map IDs and style IDs referenced in the URL still exist.
- Clear the browser history or use an incognito window if a link without explicit parameters keeps loading older local state. Explicit URL parameters take precedence over local storage, but values not present in the URL may still come from stored viewer state.
- If a URL looks correct but loads an unexpected state, use the Preferences dialog to clear stored viewer properties and search history, then reload the link.

### Spatial extent preferences

`spatialExtentSettings` uses the ordinary per-view JSON state codec under the `extent` URL parameter. Each map entry
contains `limitToSpatialExtent` (default `true`) and `showSpatialExtent` (default
`false`). Default map entries are omitted. Logical view cloning, reordering and
layer synchronization preserve the same ownership as other layer preferences.
Inspection selection entries optionally append `~v:<viewId>` to retain their
request owner. Legacy entries bind to the focused view during hydration.
