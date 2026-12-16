# UI Basics

## Layout at a Glance

![Munich in 3D with the drawing toolbar marked 4 at the top right](screenshots/workspace-munich-drawing.png)

1. **Maps and layers** (`M`): choose which maps and layers to show and adjust their styles.
2. **Search** (`Ctrl+K`): find a place or feature, or jump to coordinates.
3. **2D / 3D**: switch between a plan view and a perspective view.
4. **[Drawing and measuring tools](#drawing-tools)**: mark a point, measure a route or outline an area.

The status indicator at the top right shows tile progress, connection status
and errors. At the bottom, the coordinate bar shows the position of the
pointer and the tile ID. Use the menu beside it to change coordinate formats
or tile levels.

The vertical attribution text at the map edge combines notices from loaded map
data and the background imagery visible in all views. Hover it for the full text
or click it to open **Copyright and Legal Information**, grouped by source.

Search results, inspections and editors open in the dock. You can undock
and resize a panel to compare several inspections side by side.

<!-- mcp:
title: "Map camera navigation and projection"
keywords: ["navigate", "zoom", "pan", "rotate", "flat", "2D", "3D", "first person"]
hint: "Use viewer_navigate to fit known features, native mapTileKeys or WGS84 bounds. For direct camera/projection changes discover view.camera and view.projection; camera angles are radians and destination.alt is a scale-height, not physical elevation. Use a discovered viewId and observe synchronization. Direct camera assignment is unavailable in first-person mode."
-->
## Navigating the Map

You can move around the map using a mix of mouse gestures, keyboard shortcuts, and on-screen controls:

- **Mouse**: left drag translates the camera parallel to the map plane, right drag rotates around the acquired point under the gesture origin, and scroll zooms.
- **Keyboard**: `WASD` pans, `Q/E` zoom, `Ctrl+K` focuses search, `Ctrl+J` zooms to the focused inspection panel, and `M` toggles the Maps & Layers panel.
- **Compass widget**: click to reset heading and pitch.
- **Camera control buttons**: use the arrow and plus/minus buttons near the compass for simple pan/zoom actions.
- **2D / 3D toggle**: switch between flat Web Mercator-style rendering and the full 3D view.
- **Focus buttons**: use the target icon in **Maps & Layers** to jump to a map or layer coverage area advertised by the backend.

In 3D mode, panning is a world-parallel translation: bearing, pitch, zoom, and the camera's Web Mercator height remain unchanged instead of orbiting around the grabbed point. `WASD` and the arrow buttons use the same screen-local motion on the ground plane. Right drag and Deck's modifier-assisted pointer rotation acquire a fresh eligible physical point—or the ground intersection—at the gesture origin and keep that point's projected pixel fixed. A valid acquired target takes precedence over the legacy centre/2D/3D rotation-pivot setting.

The cyan ring and centre dot show the navigation target. On a sloping lane or a building, the ring follows the surface under the pointer. The preview appears when the pointer rests, and a right drag grabs the surface immediately. Paths can snap to their source centreline, points can snap to their feature position, and glTF content uses its interaction proxy. At high pitch, a pointer aimed at empty sky can miss the ground and all rendered surfaces. The camera then uses its configured fallback pivot.

![Active navigation target in the Munich city view](screenshots/23-active-navigation-target.png)

First-person view replaces the ordinary navigation widgets with a map-level
perspective and a dedicated exit action:

![Map geometry in first-person view with the exit action visible](screenshots/22-first-person-view.png)

In [split view](erdblick-split.md), navigation targets the currently focused pane. The focused view is outlined in blue. Use `Ctrl+Left` / `Ctrl+Right` to move focus explicitly.

## Main Bar

The main bar provides these top-level entries:

- **File** – start a drawing or import a GeoJSON or coordinate file.
- **Edit** – open the **Styles Configurator**, **Datasources**, or **Settings** dialog.
- **View** – open or close split view and control **Sync Views** for position, movement, projection, and layers.
- **Tools** – open **Cache Reset**, **Performance Statistics**, **Export Diagnostics**, or **Logs**.
- **Help** – open the controls reference, external help, or the about dialog.

On narrower screens, the main bar collapses into a more compact mobile layout. In that mode, the **Maps** action also appears in the menu bar itself.

### MCP Agent Controls

When enabled by the deployment, the **MCP** button opens agent connection and
activity controls. Give the tab a recognizable label so a remote agent can choose
the intended viewer. The popover shows tool availability and recent action
outcomes; a ready connection does not mean an agent is currently working.

Choose **Configure**, then the platform and agent, to display setup instructions
and copyable connection fields. App clients also ask you to choose **Remote MCP**
or **WebMCP**. Copying a command does not execute it. Follow the displayed steps
in your client and keep the viewer tab open; WebMCP requires a supported browser
document, while remote MCP must be reachable from the agent's environment.

**Stop current action** cancels pending agent work. It does not undo completed
edits or stop searches you started yourself. If controls are unavailable, read
the status detail; ordinary map use remains available. Developer integration
details are in [Optional MCP browser actions](erdblick-dev-guide.md#optional-mcp-browser-actions).

### Cache Reset

When enabled for your authenticated session, **Tools -> Cache Reset** lists the
ready primary maps visible to you. Use the cycle button beside one map to clear
that map's server-side tile cache. The current browser tears down only that
map's active presentation and requests its visible coverage again through the
normal tile-loading path; the page, camera, visibility, styles, searches, and
other maps stay in place.

The entry remains visible when the server feature is unavailable, but its map
buttons are disabled. A reset affects only the connected mapget process and
does not clear caches inside a datasource or refresh other browser sessions.

![Authorized cache-reset dialog with map ownership](screenshots/26-cache-reset-authorized.png)

## Drawing tools

Use the toolbar beside the status indicators to measure directly on the
map. If space is tight, open **Drawing tools** in the top bar.

1. Choose **Polyline** and turn on the **Measurements** ruler.
2. Click the start of a route and each bend. **Snap to geometry** is on by
   default. Switch off the magnet to place points freely. Press `Backspace`
   to undo the last point.
3. Click the end of the route and choose **Finish drawing**. The **Objects**
   tray lists the line and any other shapes in this drawing.

Use the chevron beside the drawing's name to fold the object list.
Choose **Save document** to keep the drawing under **Maps > Local** or
**Drawing options > Export GeoJSON** to download a file.
You can also drop a GeoJSON file onto the map. See
[Drawing and Measuring](erdblick-drawing.md) for areas, height
differences, precise coordinates and export.

<!-- mcp:
title: "Map layers tile levels and grid"
keywords: ["map", "layer", "visibility", "AUTO", "tile borders", "grid", "background"]
hint: "Read view.layers to identify what is visible, then use singular view.layer to assign a complete {visible, level, autoLevel} value. Catalogs may include hidden layers. view.grid controls the independent NDS/XYZ tile grid; view.background selects a discovered background. Search help for \"Style options and presets\" for per-layer presentation."
-->
## Maps, Layers, and Base Content

Use the **Maps & Layers** panel to:

- turn maps and layers on or off
- filter the tree while preserving the matching map and layer hierarchy
- centre the view on a map or layer with **Focus**
- open **Service metadata** to inspect the available metadata layers
- choose the loaded tile level for each feature layer
- enable **AUTO** per layer so erdblick chooses the level automatically
- adjust **per-layer style options** and open the owning stylesheet with its brush button
- copy one view’s visibility and style-option state with **Sync visualization options**
- toggle tile borders per view
- configure tile-grid mode, level, colour, and opacity independently from the feature-layer levels
- choose background imagery, its opacity, and the solid map colour for each view
- add the right-hand split view for side-by-side comparison

When comparing views, each view’s heading stays at the nearest edge of
the panel as you scroll. Click the title to return to the start of its tree.
Use the chevron to collapse or expand that view.

The tree uses the map and layer captions published in the datasource catalog.
Search by caption or by ID. Hover or focus the information icon to see the
canonical ID used in shared links, inspection and requests. A caption on a map
inside a group replaces the leaf name. Its group path stays visible.

Layers start collapsed. The list on the right combines presets from all
stylesheets for a layer. Map and layer preset names omit a leading format
such as NDS.Live when it matches the source. Pick a preset to enable the
layer or the layers in that map preset. **Disabled** turns the row off and
remembers its settings. Check the box to restore them. A row without named
presets offers **Enabled** and **Disabled**.

Layer focus and the level control stay beside the layer preset. **A** turns automatic
level selection on or off. Widen the panel for separate minus and plus
buttons and the full **AUTO** label. The three-dot menu sits just before the
preset. As the panel widens, its actions appear to the left of the menu.
The menu disappears once every action fits.

Expand a feature layer to see its stylesheets. Sheets with presets come
first, followed by those with other controls and then those with no options.
Options start expanded. Use the button beside a title to fold them.
For a sheet with no options, this button is disabled. The brush still
opens the sheet in the editor.
Switching a map off preserves the branches you opened.

The dots beside a checkbox open bulk visibility and scoped search actions.
Hover a row to highlight its tools. Green indicates an active setting.

Remote maps offer **Limit data to coverage**, **Show coverage**, and a
searchable **Service metadata** menu. This list omits the `Metadata-` prefix
from layer IDs.

Local drawings start collapsed. Expand a drawing to see **Drawing style**
and its color, outline and fill options. Use **Export GeoJSON** on the
drawing's row to download it. In a narrow panel, the three-dot menu holds
the same actions.

**Auto** follows camera height and chooses from the levels the source advertises.
Switch Auto off to keep the current level. The plus and minus controls step between
supported levels, including when a source skips levels.

The four buttons in each view header control its **Vertices**, **Digitization
direction**, **Background** and **Tile Grid**. Turn on **Vertices** to see
square handles on the geometries drawn in that view. Click a square to
[inspect its coordinates and attributes](erdblick-inspection.md#inspecting-a-vertex).
Turn on **Digitization direction** to add forward arrows to styled lines.
An arrow specified by the stylesheet keeps its configured direction or visibility.

Open the chevron for **Map display settings**. Turn off **Show occluded vertices**
to hide handles behind other geometry. Choose **Off**, **XYZ** or **NDS** for
the grid. The background colour beside imagery opacity also applies when imagery
is off. Imagery credits appear on the map. **More settings** opens General
Preferences.

On desktop, drag the panel's right edge to make more room for map and layer names.

!!! note "Map grouping is controlled by map IDs"
    Slash-separated `mapId` values create group nodes in the layer tree. For example, `NDS.Live/Europe` places `Europe` under the parent group `NDS.Live`.

The **Filter…** field stays at the bottom of the panel as you scroll. Filtering
for a style or layer keeps its parent rows visible. Choose **Add View** beside
the field to [compare two views](erdblick-split.md).

![Maps and Layers filtered to the Grid traffic layer](screenshots/02-maps-filter-traffic.png)

The **Tile Grid** section of **Map display settings** controls the mode, automatic or manual level, colour, and opacity for that view.

![Expanded tile-grid configurator](screenshots/04-tile-grid-configurator.png)

## Notifications

Notifications appear above the workspace. Repeating the same message keeps one
notification visible, increments its occurrence badge and restarts its timer.
After dismissal, a later occurrence starts again at **1**. Counts above 99 display
as **99+**; hover the badge to read the exact count.

Success, information, warning and error messages normally remain for **3, 5, 8
and 10 seconds**. Hovering a notification or focusing one of its controls pauses
the timer, as does switching to another browser tab. Persistent backend and
configuration warnings stay until dismissed or their owning condition resolves.
Distinct queued messages appear with a short delay between them.

Use the **×** button to dismiss a notification. Some warnings offer an action,
such as opening Rendering preferences after a GPU capacity failure. Successful
actions close their own notification; a failed action leaves its explanation
available. Manual clipboard copying and detailed search errors still open dialogs.

![A repeated validation message with its occurrence badge and dismissal control](screenshots/info-messages.png)

## Loading and Status Indicators

Erdblick exposes loading state both on the map and in the main bar:

- The **diagnostics indicator** shows whether tiles are still loading, whether the backend is connected, and whether errors have occurred.
- Its status dot is green when healthy, yellow for unavailable datasource/catalog data with a connected backend, and red for a backend connection or protocol failure. The loading spinner always stays blue. Individual datasource rows keep their own failure state.
- Tile-state overlays are only visible when tile borders are enabled.

Tile overlays use these states:

- **Empty** – translucent gray fill
- **Error** – translucent red fill

Click the diagnostics indicator to open its progress popover. From there you can jump into the full statistics, log, and export tools. For the detailed workflow, see the [Diagnostics and Status Guide](erdblick-diagnostics.md).

<!-- mcp:
title: "Coordinate marker"
keywords: ["coordinates", "marker", "longitude", "latitude", "pin", "WGS84"]
hint: "Use app.marker for the marker position and visibility. A marker does not move the camera; use viewer_navigate or view.camera when navigation is also requested."
-->
## Coordinate Panel and Marker

- The coordinate panel shows the current cursor position plus derived tile IDs. Click any value to copy it.
- The dropdown lets you enable additional coordinate systems provided by extension modules.
- The marker button turns the next click into a shared bookmark position.
- Once a marker exists, a second button focuses the active view on that stored marker.

Marker state is shared across views, so split-view comparisons can reference the same point.

Use **Edit -> Preferences -> Show coordinates** to hide or show the complete coordinate readout. The marker enable/reset and focus buttons remain available even when that readout is disabled by a preference, deployment default, or unaccepted legal terms. The preference stays in browser-local state and is not added to shared URLs or exported snapshots. A deployment may require coordinate-display terms; the first enable attempt then opens **Accept Legal Terms**. Accepting remembers consent and enables the readout. Refusing leaves it disabled and asks again on a later enable attempt.



## Styles in the UI

Open **Edit -> Styles Configurator** to manage style sheets:

- enable or disable styles
- open the style editor
- reset built-in styles
- import or remove styles

## Inspection Dock

Selecting a feature opens it in the inspection dock:

- Hold `Ctrl` while clicking to open additional panels and lock them immediately.
- Locked panels keep their content; unlocked panels are reused by the next selection.
- Panels can be undocked into separate dialogs.
- Feature panels and SourceData panels are only reused for features or source data, respectively.
- The panel action menu can open the side-by-side comparison dialog.

For the feature workflow, continue with the [Feature Inspection Guide](erdblick-inspection.md). For raw payload inspection, see the [SourceData Inspection Guide](erdblick-sourcedata.md).

## Editors

Open several different style documents alongside the **Map Presets**,
**Datasources**, and **Advanced Preferences** editors. Opening the same document
again focuses its existing editor, including any unsaved draft.

| Document | Open it from | Apply/save destination |
| --- | --- | --- |
| Style | A style's pencil/brush action | Active style and browser storage; **Save to Source** additionally writes a permitted server YAML file |
| Map Presets | **Edit → Styles Configurator → Map Presets → Edit** | The complete server preset catalog, when writable |
| Datasources | **Edit → Datasources** | Backend datasource configuration |
| Advanced Preferences | **Edit → Preferences → Storage → Advanced** | This browser's application state |

Use the **dock** button in an editor header, or drag that header onto the dock,
to place it in **Editors**. Use **eject** to return it to a floating dialog.
Docked editors can be reordered by dragging their headers, collapsed, expanded,
and resized. A single panel fills the available dock height. New documents join
Editors when that tab already contains a docked editor; otherwise they float.

![Independent floating and docked editors](screenshots/editors-workspace.png)

Moving an editor preserves its text, undo/redo history, selection, Quick/Advanced
tab, and unfinished form input. The dock's side arrow hides or reveals the dock
without closing documents. **Unsaved** identifies a draft that needs attention.
Closing it offers its save action, **Discard**, and **Cancel**. Failed saves keep
the editor open; an outstanding write must finish before the document can be
discarded. **Ctrl/Cmd+S** applies to the focused editor; **Escape** first belongs
to an open completion list or picker, then to that editor's guarded close action.

Editor references and layout are restored after a page reload. Unsaved text,
undo history, and unfinished form input are kept only for the current page
session. The browser warns before leaving with unsaved work; a restored editor
loads its current source rather than recovering an unsaved draft.

Advanced Preferences captures a snapshot when opened. If live settings change
before Save, review the listed conflicts and use **Apply reviewed snapshot** to
confirm replacement. An import that changes the editor workspace is blocked while
other editors have unsaved work. Export downloads the draft without applying it.

## Search, Jump, and History

`Ctrl+K` focuses the search panel and brings it above other panels. It combines:

- jump actions for coordinates, tiles, feature IDs, and SourceData
- feature search using Simfil expressions
- persistent Search panels for results, visualization, and diagnostics
- search history and inline validation

For a place name, start typing and choose a location from the suggestions.
If you see only feature and jump actions, check **Enable location search**
in [Preferences](#preferences-and-resets). See the **Search Guide** for
query examples and ways to display the results.

<!-- mcp:
title: "Viewer preferences and resets"
keywords: ["preferences", "rendering", "tile budget", "dark mode", "reset", "navigation", "inspection"]
hint: "Discover app.preferences channels for supported rendering, navigation, inspection and hover settings. Assign complete values while preserving unrelated fields. Some UI preferences, including dark mode, have no semantic state channel; use a fresh viewer_take_snapshot and supported UI controls. Reset actions discard saved state; diagnose the specific problem before using them."
-->
## Preferences and Resets

Open **Edit -> Preferences** to access the main viewer preferences:

- **Always show compact tray for drawing tools** under **General** keeps the [docked drawing toolbar](erdblick-drawing.md#toolbar-and-objects-tray) behind the **Drawing tools** button. By default the toolbar collapses only when it runs out of space.
- **Map scale** under **General** shows the ground distance at the scale bar beside the 2D/3D switch. Each view starts with its own scale bar enabled. In a tilted view, distances farther up the screen can differ. Use the [drawing tools](#drawing-tools) to measure a particular stretch.
- **Map symbol scale (all views)** under **General** adjusts the screen size of lines, symbols and labels from 50% to 250%. The slider in **Map display settings** edits the same browser preference.
- **Max Tiles to Load** under **General** limits how much data the current view may page in
- **Max Inspections** controls how many locked inspection panels can stay open
- **Location Matches** controls how many place-name search results the palette requests and displays; the default is 10 and the supported range is 1 to 50. Its input, slider, and Apply control are disabled while location search is off.
- **Enable location search** under **Inspect & Search** is on by default. Turning it off cancels location-provider queries, hides location entries (including history suggestions), and disables the boundary and match controls while retaining their values.
- **Use location boundaries** highlights the selected area. With boundaries off, the map centers on the location instead. To enable boundaries, review the terms and choose **Apply** with the option selected. The disclaimer and attribution links are beside the location settings.
- **Show coordinates** controls whether the coordinate readout is present and, when configured by the deployment, requests acceptance of its legal terms; it does not hide the marker controls
- **Hover Labels** controls which feature fields appear above the coordinate readout; each value can use a short display key, which defaults to the final segment of its field expression, and its joined key/value pill follows the inspection value-bubble color, outline, and striping preferences
- **Tile pull compression** toggles compressed tile downloads
- **WebGL antialiasing** controls multisample rendering when the browser/device supports it
- **Semantic layer compositing** is a default-on diagnostic switch. Disabling it recreates the renderer without semantic ordering passes and hides semantic decorations, such as cinematic lane markings, and their picking. It is saved locally, not in shared URLs; other rendering effects remain enabled.
- **Point clouds** under **Rendering** controls downsampling and the maximum points per object. See [Point-cloud presets and preferences](erdblick-stylesystem.md#ndslive-point-clouds) for the per-object limit and how to apply it.
- **Connection** controls automatic reconnection and its delays; see [Connection Retry](#connection-retry). It does not control datasource startup or tile freshness.
- **Contact shading** uses final scene depth to darken nearby lower surfaces and can be disabled on slower GPUs
- **LOD 3 Tile Threshold** controls the default visible-tile-count boundary between stylesheet LOD 2 and LOD 3; styles can override the full LOD ladder
- **Dark Mode** switches between on, off, and automatic
- **Collapse Dock automatically** hides an empty dock after its last Inspection, Search, or Editors panel is removed
- the **Clear** actions reset viewer/search state, imported styles, or modified built-in styles

Preferences are grouped by purpose so navigation defaults, inspection and
search behavior, and rendering controls remain easy to scan:

![General and Navigation preferences](screenshots/preferences-general.png)

**Feature zoom clearance** controls the distance left around a feature when zooming to it.

Under **Inspect & Search**, **Drill Pick Radius** widens the pixel area used to
find nearby pick candidates. Under **General**, **Max Tiles to Load** bounds
the workload when exploring dense maps; it does not change the per-object
point-cloud sampling quota.

If a GPU material buffer fills up, one **GPU material buffer exhausted** warning stays
visible until dismissed; further warnings do not stack while it is open. Its
**Adjust downsampling to reduce GPU load** link dismisses the warning and opens
**Preferences → Rendering**. Enable point-cloud downsampling, lower **Maximum points
per cloud object**, then click the checkmark or press Enter to reload with fewer points.
**Max Tiles to Load** in **General** can also reduce the total rendering load. The warning does not change settings automatically.

### Connection Retry

Open **Edit -> Preferences -> Connection** when this browser repeatedly loses
its connection to mapget. The settings are:

| Control | Meaning | Default |
| --- | --- | --- |
| **Automatic retry** | Reconnect automatically after a connection failure. | On |
| **Initial delay (seconds)** | Wait before the first retry. | 5 |
| **Backoff multiplier** | Multiply the delay after each failed attempt. | 2 |
| **Maximum delay / cooldown (seconds)** | Cap the delay; retries continue at this interval during a prolonged outage. | 60 |

Press **Apply** to commit the complete policy. Delays must be positive, the
maximum must be at least the initial delay, and the multiplier must be at least
one. A validation message explains invalid combinations. Settings persist in
this browser and exported state snapshots, but not shared URLs.

Turning retry off cancels scheduled reconnection; it does not turn off tile
expiry or repair an unavailable datasource. Source startup retries are a server
setting, and retained tiles refresh according to their own lifetimes. Inspect
the diagnostics popover for the failing connection or source before changing
these controls.

<!-- mcp:
title: "Hover label fields"
keywords: ["hover", "HUD", "label", "field", "display key", "speed limit"]
hint: "Configure app.preferences.hover using schema-grounded field expressions and optional displayKey values. This changes the hover HUD, not permanent map labels. Search help for \"Style labels\" for text drawn on map geometry."
-->
### Hover Labels

The **Hover Labels** tab builds the compact HUD shown while pointing at a map
feature. Select known fields or enter a custom Simfil expression, and give each
value an optional short display key. The feature data is already available to
the renderer, so hovering does not trigger an extra data request.

**Show point values** is on by default. Hover a vertex or one of its
markers to see coordinates and the available point readings with units.
This includes readings that have no visible label in the current style.
Turn it off to keep just your configured feature fields.

An expression can show several matches. For example, `**.speedLimitKmh` displays
`80, 90` when it finds those two limits on a feature. Matches retain their
expression order; null and undefined values are omitted. An array-valued match
keeps its brackets, so one array `[80,90]` remains distinguishable from two limits.

![Configuring hover-label fields and display keys](screenshots/preferences-hover-labels.png)

Enable **Hover Labels** and choose projected fields. This Island example shows a lane identifier and its speed limit.

The resulting HUD identifies the hovered feature and shows the configured
field labels beside the coordinate readout:

## Map coverage settings

Open **Map configuration** on a map row. Its popover offers **Limit data to coverage**
(on by default) and **Show coverage** (off by default). Settings belong to the map and logical
view, persist in saved/shared state, and follow layer synchronization.

The limit intersects the complete viewport with usable coverage before choosing
priority tiles and applying tile capacity. It also applies to search, inspection,
spatial SourceData and tile metadata. Service-wide metadata stays available.
Unknown, invalid or incomplete coverage cannot safely exclude data. Turning the
limit off restores unrestricted spatial requests for that map in that view.

Show draws covered tile areas with borders and translucent crosshatching at each
enabled feature layer's effective level (the association level for object layers).
It does not require feature payloads or an active stylesheet. Disabling a map or
its last layer hides its coverage overlay while keeping the Show preference. Click a covered area
to fit that originating area; **Focus on map** fits all regions, including hidden
layers. Features retain priority over coverage background clicks.

Frozen searches keep their captured geographic area when the limit changes;
paused searches remain paused. Inspections retain the view that opened them even
when another view receives focus. A now-excluded inspection retains its identity
and shows a message about the coverage limit until its owner's setting permits it again.
View removal reassigns its panels to a surviving view.
