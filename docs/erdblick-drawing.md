# Local drawings and measurement

Use **File → New drawing / measurement** to start an independent document, or **Import GeoJSON / coordinates file** to import either format through one chooser. Dropping files uses the same import path. Drawings are browser-local GeoJSON datasources; their data is not uploaded to mapget or MapViewer.

You can also open **Search** and choose **New Drawing** or **Open Drawing** without typing. Each **Open Drawing** entry shows the document name.

The Maps panel groups datasources under **Local** and **Remote**. A local map has an Edit drawing button and a separate permanent-delete button. Edit drawing opens Select mode and the Objects tray; it does not open the raw Editor. The tray header names the active document. Use **Edit GeoJson** in Maps or in the toolbar menu to edit its GeoJSON. Maps and the Editor identify the editing target, and the tray highlights the selected object. Hover does not change that target. Picking a local object selects its document and opens the Objects tray with the object highlighted. Local drawing clicks, including Ctrl-click, do not open inspection; editing starts immediately. Remote map features retain ordinary inspection.

## Draw, finish, save or discard

Choose a tool in the menubar to start drawing. The first placement tool creates an **Untitled** draft if no drawing is active. **Select / inspect** lets you select an existing object without creating a document. The draft renders immediately and stays out of Maps until Save succeeds. Explicit file imports appear in Maps right away.

**Finish drawing** retains the object in the tray. Choose **New object** or another tool to continue in the same document. For a separate document, choose **New drawing / measurement** from File or the three-dot menu.

If you switch tools with an unfinished shape, you can resume it, discard just the unfinished object and use the new tool, or cancel. This also applies to a shape recovered after reload. **Discard current object** leaves the other objects in the tray intact.

The tray edits **one document at a time**. **Save document** asks for a **Name** on the first explicit save; later saves update the same browser record. All objects stay together in that document. Other saved local documents can remain visible in Maps. Choose **Focus on map** to frame the contents of a saved drawing. Use **Edit drawing** to work on its objects. Renaming does not change identity, and duplicate names do not overwrite other drawings.

When leaving a changed or nonempty unsaved drawing, choose **Save**, **Discard** or **Keep drawing**. First Save asks for a name and pre-fills any name you already entered. Later saves update the same document. Discard removes an unsaved draft or restores the last saved version. With an incomplete object alongside existing work, keep drawing to finish or clear it before saving. A cancelled switch or failed save keeps the current document open. Reopening a saved document starts a fresh history. Switching between objects in the same document keeps that history.

Save establishes a browser-local baseline. **Export** downloads a separate GeoJSON file without marking changes saved. You can also use **Export GeoJSON** from the drawing menu or the drawing row in Maps without opening the editor. Imported files are saved under new local identities, with their accepted GeoJSON as the initial baseline. Coordinate files are converted to GeoJSON before persistence.

Export opens a filename form with **Include complete geodesic shapes**, unchecked each time. **Leave unchecked for erdblick; enable for other GeoJSON apps.** The default file keeps compact drawing controls. Checking the option adds calculated standard geometry to the downloaded copy; it does not change the local document or its name. Full geometry can produce much larger files. Reimporting an unchanged full export restores compact storage; if another application removes the drawing metadata, erdblick preserves the resulting ordinary GeoJSON geometry.

Editor Save commits the active document. Explicit document Discard removes a new draft and its recovery copy, or restores an existing saved document’s baseline. Permanent deletion is a separate Maps action. Collapsing the tray preserves work.

Draft recovery is automatic, including invalid raw text and incomplete tool controls. Recovered unsaved documents reopen in the tray; implicit tool drafts remain hidden from Maps after reload. Save and recovery are distinct: recovery does not establish the version used by Discard. Browser copies belong to the current origin and browser profile; clearing site data removes them. Storage failure retains live work and the prior stored revision. The shared message offers **Retry browser save**; the Editor also permits exporting valid data or copying raw text. Stale-tab detection is best effort because localStorage has no compare-and-swap transaction.

Use **Close drawing document** (×) on the Objects tray to leave drawing mode. It follows the same save and discard rules as switching documents. An empty new draft is removed, including a partial first shape with no completed objects. The toolbar remains available after exit. On reload, saved maps are visible without an editing session. A recovery draft reopens paused in the tray.

## Toolbar and Objects tray

The drawing toolbar starts in the menubar beside the status indicators. When the current tools no longer fit, open **Drawing tools** to see a scrollable column. Click elsewhere to close it. A click on the map still places the next point. Escape closes one level at a time, starting with the open settings.

To keep the button even on wide screens, enable **Edit → Preferences → General → Always show compact tray for drawing tools**. This setting is off by default. The browser remembers it for the docked toolbar. The floating toolbar and the Objects tray keep their own settings.

Use **Undock drawing toolbar** to float the toolbar over the map. Drag the grip or focus it and press **Alt + Arrow** to move by 10 pixels. Hold **Shift** as well to move by 40 pixels. Drag onto the menubar or choose **Dock drawing toolbar** to return it. The browser remembers placement. Changing map focus leaves the toolbar in place.

The **Objects** tray stays open while a drawing is active. Its chevron folds the list and keeps the document title and close button visible. The tray follows the toolbar or the compact button. Drag either lower corner to resize it. The tray keeps the horizontal toolbar as its minimum width when space allows. A narrow window temporarily limits the displayed size.

Open **Help → Controls → Drawing** for shortcuts. Use Tab to enter or leave the toolbar, Left and Right in a row, or Up and Down in a column. Home and End go to the first and last enabled controls. Enter or Space activates the focused control.

The tray lists the active document’s objects in file order. Picking a local object opens and expands the tray, clears any concealing filter, and scrolls its highlighted row into view without moving keyboard focus off the map. Optional Find searches names and geometry types, retaining at most 100 matches from the first 10,000 objects and showing when the search is limited. Each row supports selection, visibility, a **Measurements** ruler, **Center**, direct editing and undoable deletion. The row ruler shows or hides measurements for that object independently of object visibility. Points and annotations have no measurements. Center fits the visible object with padding, including its height in 3D; it does not edit geometry. Double-click an object name or press F2 on its row to rename it in place. Enter or leaving the field applies the name; Escape cancels. Names take precedence over descriptions without changing descriptions or annotation text. Use **Edit GeoJson** in Maps or in the toolbar menu for the GeoJSON code editor. Hover or keyboard focus highlights that object. Undo/Redo targets this document. The tray header shows **Untitled** for a new drawing. Click the pen next to the title to edit it in place, even when the tray is collapsed. Press Enter or leave the field to apply the name. Escape cancels. The first Save dialog uses the name you entered. Hover a truncated name to see it in full. Generated measurements and handles are decorations of their parent object, not additional rows.

The **Measurements** ruler sets measurement visibility for the current object and the initial visibility of new objects. Use the ruler in a tray row to change that object alone.

Choices in **Measurement settings** apply to all objects with measurements enabled, across documents and views. Choose **Units** first, then use **Projection** to choose 2D, 3D or both. Under **Measurements**, choose Distances, Angles, Area, Perimeter, Height delta, Add total, Interval markers and Show surface triangles. Set the interval and marker type at the bottom of the popover. Interval markers and surface triangles start off. The remaining switches start on. Options stay in place when changing tools and only apply to relevant shapes.

This browser remembers your choices across reloads. Changing display options leaves the drawing and its undo history untouched. Opening, recovering or undoing an object keeps the shared settings. Reloading does not activate drawing input. A failed preference write is reported without discarding live work.

In **Maps & Layers**, local drawings start collapsed. Expand one to set the default color or switch **Polygon outlines**
and **Polygon fill** independently. **Map display settings → Vertices**
also shows the original vertices of local geometry.

The three-dot menu contains **New drawing / measurement**, **Edit GeoJson**, **Export GeoJSON** and **Show/Hide editing popovers**. Settings open immediately below their button with a small gap, flipping above near the bottom edge. The toolbar has a single strip of controls. **Finish drawing** and **Discard current object** appear when available. Choose **Open editing popover** on an object row to edit it once while **Hide editing popovers** is on. Measurements appear on the map. The color swatch opens the PrimeNG picker and precise hex entry. Use **Undo** and **Redo** in the Objects tray. Tray Save updates the existing named document directly, including when the tray is collapsed.

![Drawing tools, Save and the Objects tray](screenshots/drawing-workspace.png)

| Tool | Interaction |
| --- | --- |
| Select / inspect | Click a local object to select it and open its editing helper; inspect remote features. Enter reopens a dismissed helper. |
| Polyline | Click a path using your remembered measurement settings. |
| Measurements ruler | Enable segment and total distances for a polyline, or area and perimeter for a polygon. The setting is remembered for new objects/documents. |
| Pen | Drag a freehand polyline; release finishes and filters the stroke. Endpoints and deliberate corners are retained. |
| Point | Place a point; New object starts the next object. |
| Polygon | Click at least three corners; the ring closes automatically. Finish drawing stops placement. |
| Ellipse | Click its center and a diagonal radius handle. |
| Text annotation | Click its position and type in the map-anchored popover. Add / Enter places the label; Delete / Escape discards it. Unicode and markup characters remain text. |

**Backspace** removes the last tool position. **Escape / Finish drawing** stops placement without committing the cursor. Choose the same tool to resume an incomplete object; after a finished object, choosing a tool starts a new object. Text inputs, CodeMirror and modal dialogs retain their own keys. ColorPicker and Drawing options handle Escape locally.

**Select / inspect** releases placement input. Clicking a local object or handle selects it, enables editing immediately and opens its helper. Remote features retain ordinary inspection. **Enter** reopens the selected helper; Escape cancels a provisional gesture first, dismisses the helper next, then pauses editing while retaining selection.

## Exact map helpers and selection

**Hide editing popovers** stops object, vertex, edge and existing-label helpers from opening automatically. You can still open a helper from an object row in the tray. The choice is remembered in this browser across reloads and new drawings. Selection, Enter to enter editing, dragging/snapping and Undo/Redo remain available; Enter does not override the preference. Apply or reset unfinished helper fields before hiding them. The prompt used to create a new text label remains available. The following helper-opening behavior applies while editing popovers are enabled, which is the default.

Click a local object, vertex, curve control or annotation to edit it and open its helper immediately. There is one selected target and one helper. Selecting another target replaces it after valid pending fields are applied; invalid fields retain their helper with a diagnostic. Opening a helper alone does not mutate source.

Shift-click selects a single target just like an ordinary click. Shift remains reserved for the 45° placement constraint; there is no multiselection.

Points, filtered freehand paths and ellipse center/radius controls use the same helpers and drag/height editing as the other shapes. An ellipse keeps its two control heights linked in fields, live previews and accepted edits.

Right-click a local object and choose **Edit drawing** to open it in the focused view. **Select all** in a mixed context menu inspects only ordinary map features.

Use **WGS** for longitude and latitude in degrees or **NDS** for signed integer X and Y coordinates. This choice applies to subsequent helpers during the session. Switching formats leaves coordinates unchanged. Editing an NDS axis applies the NDS grid precision to that axis. Altitude and altitude changes always use metres.

The helper stays expanded and follows its geographic anchor. Its layout stays inside the focused map view, and its paged rows expose bounded native controls. Selecting a curve tangent or edge diamond opens the same central-diamond helper, with both curve controls edited atomically.

Typing changes a shared row draft. **Apply / Enter** commits the complete XYZ row, curve pair or label edit as one undo step; **Reset** restores accepted values. A clean helper follows a dragged handle immediately, and release commits one edit. Apply or reset pending text before another drag or structured edit. Raw/external changes mark old drafts stale instead of silently rebasing them.

Drag a helper by its header to reposition it. Its offset is kept while it remains open, and it continues following the object as the map moves. Focus the header and use Alt + arrow keys to move it with the keyboard (Shift makes larger steps). Escape during a drag restores its previous position; a later Escape closes the helper. Header buttons remain clickable.

**Escape / Close inside a helper** discards its unapplied fields and dismisses it while retaining selection. **Escape on the map** cancels a provisional gesture first. With no gesture it dismisses the helper; another Escape pauses editing. **Enter** resumes editing and reopens the selected helper.

![Exact vertex and curve fields in an expanded map helper](screenshots/drawing-editing-helpers.png)

Save and document switching apply valid fields before saving. Invalid/stale fields keep the current document open for correction. Closing/pausing discards unapplied helper text; accepted edits remain in ordinary recovery. Unapplied field text is not a second recovered document.

**Ctrl+Z / Ctrl+Y** (or Cmd+Z / Cmd+Shift+Z) use the document history from the focused canvas, toolbar, tray or helper headers, including after Finish or Select / inspect. Inputs and the GeoJSON editor retain text undo. Each placed vertex, accepted drag, completed pen stroke and applied row is one step. Save retains history; switching documents releases it. Structural edits conservatively return affected child selection to its owning object instead of selecting a different vertex at an old index.

**Snap to geometry** is on by default. It attracts vertices, points, label anchors and ellipse center/radius handles within 10 CSS pixels. Targets include rendered source points, point-cloud samples, line interiors and physical surfaces. Curve controls and edge diamonds do not snap. The toggle is remembered locally, outside URLs and snapshots. Mesh triangulation edges and sampled curve vertices are not extra logical targets. A cloud hit resolves its exact source XYZ on the render worker; it does not copy or scan the full cloud on the UI thread.

The toolbar's **Move selected vertex** provides a destination-click alternative. **Delete selected vertex**, or Delete on a focused map handle, uses native minimum-size and closure validation. The repeated endpoint of an imported closed ring aliases its first vertex. Aggregate helper rows expose Insert/Delete actions; a geographic curve split that cannot meet the 1 cm sampled-shape qualification is rejected. Deleting a vertex removes its incident curves and preserves unrelated controls.

## 2D, 3D, curves and measurements

One drawing workspace follows the **focused map view**. With multiple views, a single vertical group below the status indicators controls synchronization across all views. The same choices appear in **View → Sync Views**. Click either map to continue drawing or selecting there. Closing a view transfers interaction to the remaining view, retaining accepted edits and pending placement. Focus or projection changes cancel provisional drags and stale previews. XYZ remains canonical: new 2D points use Z0 and horizontal edits preserve existing Z. Pointer drawing is unavailable in first-person mode; numeric/source edits remain available.

**2D** and **3D** independently control lengths, angles and areas in either projection. Ground values measure the WGS84 footprint; physical values use XYZ paths and surfaces. A vertical line has zero 2D length and nonzero 3D length. **Height delta** shows the signed height of each endpoint above the horizontal plane through the first vertex. On A → B → C, the second label shows C’s height minus A’s. Each independent path and ring starts at zero. **Add total** shows total length when distances are enabled. A single segment already shows its length on the map. Polygon totals sit inside the polygon near its center. The object helper shows enabled totals and each row shows its edge length or vertex angle where defined. A single edge or vertex helper shows only its own values. The object measurement switch hides labels on the map. Only global options hide the corresponding helper tags. Warnings appear below the tags.

Authored paths and curves use geodesic interpolation with retained heights. Ordinary imported GeoJSON keeps its coordinate-linear path, longitude span and supplied heights. Every line/polygon vertex may have a different height. Heights are meters above the **WGS84 ellipsoid**; zero is the viewer’s reference-ground convention, not a terrain or sea-level lookup. Measurements do not follow terrain.

Placement uses **map height** when snapping finds eligible geometry. With no hit, a new point uses reference height 0 m only when the pointer has a valid ground-plane intersection. Sky/horizon misses remain unavailable. Dragging an existing point without a geometry hit retains its height. There is no placement preset or snapping-configuration popover.

Select a vertex and edit its altitude in the XYZ popover. Enter an absolute value or a **Δ** change, then choose **Apply** or press **Enter**. A blue double arrow above each vertex supports vertical dragging when the camera exposes that axis. Coordinate fields remain usable in a top-down view.

Local imports retain canonical XYZ and physical surfaces. Unknown source heights are not invented. Ellipse controls share one height: snapping either control in 3D updates both heights atomically; 2D editing retains the stored height.

There are no plane-constrained authoring modes. An ellipse is a constant-height shape: its center and diagonal radius control share the same height. Its physical area uses the same surface evaluator as polygons; lines and polygons allow independent vertex heights.

Free 3D polygons use one accepted triangulated physical surface for fill, area and mesh picking. The label is **Surface area (triangulated)**: warped polygons can have different areas under different triangulations. **Show surface triangles**, in Measurement settings, reveals the chosen surface. This diagnostic display defaults off and applies to all measured objects with a triangulated surface. Imported polygons use this same physical evaluator when their measurements are enabled; their coordinate-linear boundary and supported holes are preserved. Ground-area evaluation does not require a valid physical surface. Unsupported or self-crossing surfaces retain their controls for correction and saving, with a reason instead of invented area/fill. Surfaces are calculated from the source rather than stored in the file. Full export includes standard XYZ boundaries; other GeoJSON applications need not reconstruct the same interior, especially for vertical polygons.

In **Measurement settings**, enable distances and angles independently for polylines; area and perimeter independently for polygons. All tools share one configuration and evaluator. Choose Polyline with Angles enabled for vertex angles, or Polygon/Ellipse with Area and Perimeter enabled. The explicit distance/angle/area action shortcuts remain available; the angle shortcut completes after three points, while ordinary polylines with angle labels remain open-ended. Angle labels sit on the bisector inside the measured angle, using curve tangents and their three-dimensional wedge for physical measurements. Equal rounded angles share a single small value. Distinct values carry 3D and 2D prefixes. Degenerate coincident arms have no angle label. During a live edit, the recalculated labels replace that object’s accepted labels in the focused view; other objects retain their labels. The bundled style uses Deck’s collision filter to hide crowded labels, preferring annotations and totals to individual segment/angle values. Details reappear when zooming in; this does not change accepted values or document revisions. The GPU filter is approximate, so occasional edge overlap is possible. Labels, interval markers and styling remain attached to the parent object's pick identity. The object's color drives its measurements; there is no separate built-in measurement color option. Existing explicit imported colors and custom styles remain usable.

While placing a polyline or distance measurement, each segment has a diamond at its midpoint. Click a diamond to bend/edit that edge. **Continue line** explicitly resumes adding segments to that same object after curve editing; Enter opens helpers. A segment helper offers **Bend**, the two XYZ control groups, and **Straighten**. The central diamond and both curve controls share one helper anchored at the diamond; selecting either control reuses it instead of creating another popover. No radius/tension approximation is introduced.

Authored polygons support these same curves on all edges, including the closing edge, **after Finish drawing**. Inserting on the closing edge appends its logical vertex and splits the curve; deleting the first vertex removes both incident curves. Perimeter, area, tangent angles, fill and picking use the same evaluated boundary. Ordinary imported Polygon/MultiPolygon/GeometryCollection data retains its original coordinate-linear boundaries, parts and holes and supports vertex editing; it is not implicitly converted to authored curves. Ellipse helpers expose the center/radius controls, not sampled polygon vertices.

Save, recovery and default export retain authored controls without sampled geometry. Authored features have `geometry: null` and an `erdblick:drawing` member containing their points, curves and measurement visibility. Erdblick derives their visible shapes and measurements. Ordinary imported features retain their standard geometry. Full export adds sampled standard geometry for other viewers, preserving the controls for later editing in erdblick. Changing units does not change geometry; very near antipodal spans require another anchor.

Freehand input coalesces pointer events, filters closely spaced samples, and applies bounded native smoothing and simplification before storing GeoJSON controls. The tolerance follows the smallest sampled map resolution during the stroke (about 1.5 CSS pixels); endpoints and deliberate corners are retained, and 3D strokes are filtered in physical coordinates. This intentionally removes small pen jitter. It does not simplify clicked measurements, imported geometry or existing edited curves. Preview and accepted geometry share the filter, and later zooming does not change saved controls.

**Interval markers** store a positive meter interval; Measurement settings display and edit it in the shared units. Choose points or oriented line ticks. Chainage restarts for each multipart path, with labels at qualifying fifth markers. Camera-dependent thinning selects at most 1,000 markers across the visible path, including distant visible portions; the saved interval remains unchanged. Chainage follows the view’s ground or physical measurement basis. Curves, heights and markers share one evaluated path.

The unit setting (`state.measurementUnit`) accepts `meters`, `kilometers` or `miles`. Area labels use m², km² or mi². Changing units preserves the physical spacing of interval markers. **Preferences → General → Map scale** controls a persisted horizontal ground reference for each view. It sits immediately left of the 2D/3D switch, or right of it in the mirrored first split view, and is calculated from the nearby camera projection. Altitude, latitude, pitch and resize affect it. It uses the current measurement units, is hidden when ground projection is unavailable, and does not describe terrain or the scale everywhere in a pitched view.

## Polar coordinates

Valid input through **±90°** is preserved, exported and measured, including pole-enclosing polygons. Both map modes currently use Web Mercator, whose viewing latitude ends at approximately ±85.05113°. Polar points and unprojectable polygon fills are omitted; visible portions of lines remain available. A viewing-limit message explains this. Fit/Center uses the visible latitude range and explains partial visibility; a wholly unviewable extent is reported as unavailable. There is no coordinate clamping or substitute fill across the map. Numeric helpers and source edits remain available.

## GeoJSON editing

Opening the editor captures its source, accepted native identity and history. **Discard** restores only that checkpoint, even for an unnamed drawing. Closing an unchanged editor preserves the drawing. A structured handoff offers **Keep changes / Discard / Cancel**; Keep validates raw text without naming or saving the document. Explicit Save establishes a new baseline/checkpoint.

The Editor contains one CodeMirror source view with Save, Export and **Format** actions. New/imported documents, generated edits and compact file exports are indented with two spaces. **Format** changes whitespace outside strings without parsing numbers into JavaScript values: exact large integers, decimal/exponent tokens and string escapes remain intact. It is an undoable edit and does not Save. Invalid text remains untouched with a diagnostic. Opening clean saved text formats source and its baseline together; invalid or unfinished recovery drafts are not reformatted. If indentation would exceed the 32 MiB limit, the original valid text is retained with a notice.

Map helpers retain modular coordinate, curve and annotation fields with bounded pages of at most 50 rows. Helpers, source edits, toolbar changes, dragging, deletion and MCP batches share Undo/Redo. A completed drag or native edit batch is one history step; Save is a separate persistence boundary and retains history.

Invalid raw text keeps the last accepted model visible and blocks structured edits and Save/Export. Edit authored coordinates under `erdblick:drawing.points` and `curves`; calculated geometry is not stored in the source. If supplied full geometry differs from retained authoring controls, validation reports the mismatch. Update the controls, or choose **Use edited geometry as ordinary objects** to keep the edited geometry explicitly. Converting a compact object to ordinary geometry first calculates its boundary, then removes its controls. Conversion preserves unrelated fields and large integer IDs. Unknown authoring versions leave ordinary standard geometry usable.

GeoJSON accepts FeatureCollection, Feature and geometry roots, multipart objects, holes, nested GeometryCollections, empty/null geometry and null properties. Input positions contain two or three numbers; accepted positions always have XYZ, with missing height normalized to zero. This can reformat the source and removes obsolete XY bounding boxes; unrelated properties and exact integer values are preserved. Legacy CRS declarations are rejected. The first structured edit adds stable `erdblick:object` identities, retaining the prior native identities for undo and worker recovery. Source text and native leaf edits preserve foreign members and integer IDs without passing the complete document through JavaScript number parsing. Properties such as `layer`, `typeId` and `$mapgetRelation` remain inert data.

## Coordinate import

Use UTF-8, one entry per nonblank line:

```text
11.575 48.137 520 "Entrance"
11.576 48.138 "Height defaults to zero"
11.577 48.139 -25 Description with spaces
```

Longitude (X) and latitude (Y) are WGS84 degrees. Optional height is **centimeters**. Separate fields with spaces or tabs; the remainder is the description. Use JSON string quotes for empty, numeric-leading or escaped descriptions. Import creates GeoJSON Points with meter heights and `properties.description`; the filename becomes `.geojson`. Original coordinate-text formatting is not retained.

## Actions and integration

The same domain operations are exposed as `viewer_drawing_state`, `viewer_drawing_editor`, `viewer_drawing_list`, `viewer_drawing_objects`, `viewer_drawing_branch`, `viewer_drawing_read`, `viewer_drawing_edit`, `viewer_drawing_workspace`, `viewer_drawing_history`, `viewer_drawing_tool`, `viewer_drawing_presentation` and `viewer_drawing_transfer`. The catalog describes exact schemas. `viewer_drawing_tool` distinguishes `finish` (pause with resume context) from `done` (pause editing while retaining selection for Enter), and supports `continue` after midpoint curve editing. Insert/author edit operations optionally accept `strokeToleranceMeters` for the same native freehand filter; omit it to preserve supplied coordinates. Supplying both `points` and `curves` replaces that complete control sequence and its curve map. Remote MCP targets a registered browser viewer; document WebMCP dispatches the same declarations. New/open drawing choices also appear in the omnibar.

In `viewer_drawing_state`, `visible` reports an open drawing session and `active` reports map input capture. An idle toolbar remains visible with both flags false. Use `trayVisible` and `trayCollapsed` for the presentation of the tray. If a placement request returns `unfinished_object`, resume the matching tool or clear the unfinished object with the current document target before retrying.

Read objects to obtain their native revision before editing. `viewer_drawing_list` returns one `activeTarget` (`mapId`, accepted `revision`, `draftRevision`). Resolve changes with Save or Discard before switching or closing through automation. Pass the latest target for New/Open/Select. Save/Discard/Close/Rename/Delete use the explicitly captured document target. There are no membership arrays or save-layout options. History requires an active document and accepted revision. Background edits save directly without allocating editor history. A batch is atomic within a document; stale revisions are rejected. Object rows and source reads are paged; source `nextOffset` counts UTF-16 code units. Continue at the returned offset and revision.

`viewer_drawing_read` returns compact accepted source by default. Set `completeGeometry: true` for a full-document export without `objectId`, retaining that option and revision for subsequent chunks. UI and automation share native export generation. One temporary full export is reused for chunk reads and released on completion, cancellation or source replacement; no exported geometry is written back to the document.

Object/branch reads accept `viewId` or `measurementBasis: ground | physical | both`. An explicit basis is independent of projection; `both` returns `metricsByBasis`, without a competing single `metrics` value. Omitted context uses physical measurements. There are no placement/elevation or measurement-family action arguments.

Large imports/replacements use begin/append/commit/cancel/status transfers with ordered UTF-16 offsets and complete Unicode scalar boundaries. Staging permits four slots, at most 32 MiB of UTF-8 per document and 64 MiB in aggregate, expiring after five minutes. Chunk frames are bounded below the relay’s 64 KiB request limit; results retain the 256 KiB limit. No browser file picker is required for these operations. Errors have structured codes/reasons. Native prepare/commit separates validation from publication. Cancellation or a stale raw revision before commit cancels the prepared candidate; after commit, the response reports the applied result when known. The viewer admits one mutation at a time. While commit is running, cancel its MCP request first; once the viewer is idle, transfer cancel waits for the remaining commit work and reports its outcome. An interrupted mutation may already have published and is reported as unknown unless the owner has confirmed its outcome. An unknown transport outcome requires rereading state before retrying.

The tool action accepts the single `snap` boolean. Configure `editingPopovers: false | true` to change the same persistent helper preference as the toolbar; tool/state responses report its current value. Presentation requests respect this preference while still selecting the target and enabling editing. `mode: "select"` releases placement; a local selection immediately enters editing. Presentation takes one `target` and returns one `selection` plus `helperOpen`; selection arrays, add/remove modes and selection pagination have been removed.

### MCP workflow coverage

| Intent | Public operation |
| --- | --- |
| Inspect tool readiness without changing it | `viewer_drawing_state`: active target, mode/interaction, pending object/fields, history, errors, tray and remembered measurement settings |
| Create an independent document | `viewer_drawing_workspace` → `new`; supply the current `activeTarget` (or `null`) |
| Place points in the current document | `viewer_drawing_tool` → `start`, then `point` with explicit longitude/latitude/optional height and current `target`; `preview` moves only the cursor tail |
| Pause, resume, undo the last position, clear, start another object | Tool `finish`, `start`, `backspace`, `clear`, `new`; point-changing commands require a fresh `target` |
| Bend while placing a line | Tool `bend` with zero-based `segment`, then `continue`; geometry changes use the existing native edit operations |
| Acquire an actual map position | Tool `resolve` projects a WGS84 `position` into the focused view, returning `resolvedPosition` and `snapTarget` using the same picking, snapping and height constraints as the mouse; `null` means no available position |
| Accept an acquired position | Pass `resolvedPosition` to tool `point`, or use `viewer_drawing_edit` with the selected native coordinate path; explicit coordinates themselves do not perform a screen hit-test |
| Construct shapes or filtered pen strokes | `viewer_drawing_edit` → `insert`/`author`; compact controls, optional `strokeToleranceMeters`, all native edit types and one undo step per batch |
| Show or edit selections | Presentation `select`/`edit`/`dismiss`/`clear`/`read`; obtain target paths from native `branch` control rows |
| Resolve pending helper fields | Presentation `apply`/`reset` with active `mapId` and accepted `revision`; the existing `viewer_fill` tool can edit visible helper inputs |
| Show or hide presentation | Presentation `highlight`/`unhighlight`/`fit` and `show`/`collapse`/`hide` |
| Read, open or format the actual editor draft | `viewer_drawing_editor` → `read`/`open`/`format`, with both target revisions; `convert` explicitly converts edited sampled geometry to ordinary GeoJSON |
| Replace even invalid editor text | Transfer `begin` with `destination: "draft"` and the active target; commit returns `error` for an invalid draft while the map keeps its accepted source |
| Import a coordinate file | Transfer `begin` with `kind: "coordinates"`; a new saved GeoJSON document is created, with centimeter heights converted to meters, without retaining raw coordinates |
| Configure local source visibility, default style, map scale | Existing `viewer_get_controls`/`viewer_set_control` and style discovery: `view.layer`, `view.styleOption`, `view.mapScale` |

`point` also accepts `annotation` for a text-label placement, and `shift` preserves the usual angle constraint. Exact XYZ edits and returned positions retain per-vertex heights; 2D placement uses ground height. `resolve` requires an active tool/editing mode and visible rendered geometry for geometry acquisition. It does not fetch hidden or unloaded geometry. In editing mode select one vertex, curve control or label first; resolution uses its drag context to exclude the edited object, preserve its height in 2D and use its current height on a 3D geometry miss. Native geometry and numeric validation remain authoritative.

Editor `close` requires `decision: keep | discard` when its checkpoint is dirty. It uses the same checkpoint as the UI.

`viewer_drawing_editor` reads raw drafts separately from `viewer_drawing_read`'s accepted exports. Both use the same Unicode-safe UTF-16 chunk boundary rules. Draft reads require both revisions on every chunk. Formatting changes the draft and history, not the Save baseline. Invalid drafts cannot be saved or switched away from. Undo into invalid source returns a structured `invalid_draft` error with `outcome: "applied"`: reread the draft, then repair or redo; do not blindly repeat undo.

After a transfer succeeds, `status` and repeated `commit` return the same result. `cancel` releases the slot and reports whether it already applied. Close completed transfers rather than holding their staging buffers. Coordinate conversion is only available for new documents; existing documents use GeoJSON replacement. Geometry batches remain revision checked and atomic. No drawing source or browser-save operation is implemented on the server.

`tests/playwright/tests/drawing-mcp.spec.ts` exercises the entire drawing catalog through real Streamable HTTP MCP → mapget → browser WebSocket, and through the document WebMCP adapter, in Chromium and Firefox. The document API is captured by a test shim; this qualifies the adapter, not native WebMCP support in those browsers. Coverage includes editor repair, exact numbers/Unicode, every edit type and tool mode, curves, live XYZ snapping, measurements, helper fields, persistence/reload, quota failure and rejected stale/invalid input. Browser setup and persistence fault injection are test-only; drawing actions are invoked through MCP, not `ebDebug.executeAction`.

Run against freshly built `static/browser` assets, using an unused local port and the built mapget binary:

```bash
EB_APP_PORT=58966 EB_MAPGET_CONFIG=tests/playwright/fixtures/mapget-drawing.yaml \
MAPGET_BIN=/absolute/path/to/mapget EB_MAPGET_MCP_LOCAL=1 EB_PLAYWRIGHT_COVERAGE_DIR="$(mktemp -d)" \
npm run test:integration -- --project='' --project=firefox --workers=2 \
  --timeout=120000 --output=/tmp/drawing-mcp-results tests/playwright/tests/drawing-mcp.spec.ts
node tools/check-drawing-mcp-coverage.mjs /tmp/drawing-mcp-results
```

The coverage command reads successful per-test attachments and compares them with the deployed catalog. Every drawing action, action/direction variant, tool mode and native edit type must be covered independently for each browser/adapter combination. It complements behavioral assertions; it does not claim exhaustive testing of every numeric geometry or network race.

## Implementation and limits

`drawing-shape.cpp` owns shape evaluation, curves, measurements and decorations; `drawing-surface.cpp` owns the shared physical polygon surface; `drawing.cpp` owns accepted objects and revision-checked edits. Authoring metadata version 2 is an additive `erdblick:drawing` foreign member. One native feature represents one object. Derived attributes use `DrawingDecorations/Decoration` with point or line validity. The bundled Drawing style targets layer `Drawing`; properties remain under `attributes.user`. Its **Default** color applies only when an object has no own color and is hidden when it cannot affect any object. Drawn objects capture the toolbar color; uncolored imports use the default. Native metadata supplies this capability without scanning the document during rendering. Accepted objects retain immutable geometry results and reusable segment samples across presentation-only edits. Ground results are lazy under the same object owner; removed objects and abandoned candidates release their caches. Units, colors, names and measurement switches rebuild presentation without resampling or retriangulating. Per-view `drawingViewport.measurementBasis` selects interval chainage; independent measurement flags combine cached 2D/3D labels without changing accepted source or sampling geometry on camera movement.

`DrawingHelpersController` owns one expanded helper, one transient field draft and a 24-page shared cache. `drawing-controls.cpp` supplies canonical semantic addresses and exact XYZ text, bounded to 100 rows / 64 KiB per page. `DrawingSelection` holds one optional typed target; opening helpers never writes source. `DrawingDocumentsService` owns draft/baseline validation, the single active document and its CodeMirror history. Inactive documents retain canonical native/source/render ownership but no extra editing buffers or history. Ordered accepted edits never coalesce; only previews do. CodeMirror state effects store small pending controls and accepted-object identities, rehydrating accepted controls through bounded native reads. Committed operations run in a worker. Cursor/drag previews use an independent evaluation worker and a reserved render worker. Native preview sessions reuse unchanged physical segments, then materialize preview geometry directly without reimporting sampled GeoJSON. At most one preview evaluation and one latest pending request are retained; ending input rejects stale results before presentation or readout updates. Deck owns pointer projection. Its per-view `DeckPicking` shares physical-depth decoding with 3D navigation, including the winning device pixel and rendering scale. Drawing uses identity-only broad picks, bounded original point/line refinement, and at most one final surface-depth query. Native `snapGeometry` reads a still-installed subset and returns source points/lines plus surface availability, without exporting mesh triangles. Exact cloud samples use the existing bounded ordinal pass and worker lookup. Drawing retains its own eligible-control/exclusion policy and input queue; navigation gesture targets remain synchronous.

Preview presentation uses a camera-scaled tolerance and a simplification budget of 4,096 vertices and four million comparisons per path. Reaching that budget produces a notice. These limits apply only to transient presentation: measurements and full exports use deterministic evaluated geometry, while saved authored GeoJSON contains only controls and properties. Cursor replies contain scalar readouts and source metadata; sampled geometry stays in the worker/native subset pipeline.

Standalone storage uses schema version 3 (`drawingDocumentData:<mapId>`). Each document has one atomic record; there are no cross-file collection envelopes. Recovery writes are debounced. Unsupported records are retained with a diagnostic, without migration. Undo history belongs only to the active editing session. Local IDs and contents are excluded from URLs/application snapshots, and local misses never fall back to the server.

Native limits are 32 MiB UTF-8 per file, 100,000 features, 1,000,000 geometry vertices and JSON depth 64. Authored objects accept up to 10,000 controls. Adaptive curve/3D sampling uses a 1 km maximum chord, 2 cm midpoint deviation and bounded length integration, with depth 24 and one million samples; exceeding the budget gives a diagnostic. Interactive editing reads controls separately from authored sample geometry, limited to 10,000 handles and 1 MiB per handle response; oversized objects remain editable through paged helpers or the code editor. Snapping checks up to 32 rendered picks, 20,000 vertices per candidate and 40,000 per pointer lookup; dense omissions are reported. These bounds affect interaction/display, not source preservation. Terrain-following measurements, full polar rendering, topology repair and automatic fitting of freehand strokes to Bézier curves are outside this workflow.

Area validation is bounded to 8,192 vertices per polygon, including holes. Larger polygons remain editable and exportable; The object helper reports that area is unavailable instead of presenting an unchecked result.

Free 3D surfaces use `newell-earcut-1`: an area-weighted Newell support normal, deterministic support axes and validated projected rings/holes, followed by Earcut. Physical samples retain XYZ. The derived version 1 surface holds the sampling version, 0.02 m tolerance, ordered samples, ring/polygon offsets and triangle indices in native state. Native structured edits regenerate it atomically. Supplied surface caches are validated before being removed from accepted source; inconsistent connectivity is rejected. Area sums ECEF triangle areas. The surface budget is 8,192 boundary samples and 100 km from each polygon's first point; invalid support projections are unavailable, not repaired. Camera changes do not retriangulate accepted topology. Native mesh presentation subdivides those same physical triangles against a 0.02 m Mercator interpolation criterion, with depth 14 and 300,000 emitted vertices. A presentation limit omits fill with a warning while retaining physical metrics and coordinates. Surface picking reads the renderer’s unbiased physical depth at the winning pixel; it neither scans nor exports these triangles to JavaScript. The 20,000-point per-entry and 40,000-point per-query limits apply only to source point/line refinement. GPU surface acquisition remains available when source refinement is limited. The installed owner, camera and input lifetime are checked before accepting an asynchronous result.
