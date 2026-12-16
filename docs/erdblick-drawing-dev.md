# Drawing actions and implementation

See [Drawing and Measuring](erdblick-drawing.md) for the corresponding
controls in the viewer. Remote MCP targets a registered browser tab. Document
WebMCP dispatches the same viewer actions.

## Actions and integration

### Open a document

1. Read `viewer_drawing_state` to see whether a drawing session is open
   (`visible`) and whether it is handling map input (`active`). The toolbar is
   also available outside a session. `trayVisible` follows `visible`.
   When `trayCollapsed` is true, the tray shows just the document header.
2. Read `viewer_drawing_list`. Pass its `activeTarget` as `target` to
   `viewer_drawing_workspace` when creating, opening or selecting a document.
   The target contains `mapId`, the accepted `revision` and `draftRevision`.
3. Resolve outstanding changes with Save or Discard before switching documents.
   Save, Discard, Close, Rename and Delete take an explicit document target.
   If a placement returns `unfinished_object`, resume that tool or clear
   the unfinished object before trying again.

### Select and edit

Use `viewer_drawing_objects` for the current accepted revision and
`viewer_drawing_branch` with `controls: true` for exact XYZ strings and target
paths. Pass one `target` and the accepted `revision` to
`viewer_drawing_presentation` to select a control. Its response
contains the current `selection` and `helperOpen`. The presentation follows
the browser's `editingPopovers` preference. Set it with `viewer_drawing_tool`,
which also controls `snap` and the current tool mode.

`viewer_drawing_edit` applies a batch atomically to one document. Use `setExact`
for coordinate and text changes. Supply both curve controls in one batch for a
single undo step. Replacing both `points` and `curves` replaces the whole
control sequence and curve map. Refresh control paths after inserting or
deleting a vertex. Stale revisions are rejected.

`viewer_drawing_history` requires the active document and its current revision.
Background edits save directly. While drawing, `finish` pauses placement
with resume context, `continue` returns to the line after bending an edge
and `done` pauses editing while retaining selection.

### Measure and export

Object and branch reads accept a `viewId` or an explicit `measurementBasis`
of `ground`, `physical` or `both`. The default is physical. With `both`,
read `metricsByBasis` instead of `metrics`. See
[local drawing ownership](erdblick-dev-guide.md#local-drawing-ownership)
for measurement defaults and object visibility.

`viewer_drawing_read` returns compact, accepted source. To export standard
GeoJSON, set `completeGeometry: true` for the whole document, omitting
`objectId`. Keep that option and the revision on every subsequent chunk.
The browser reuses a temporary export until completion, cancellation or
source replacement. For uncommitted text, use `viewer_drawing_editor`.

### Transfer large documents

Use `viewer_drawing_transfer` to begin, append and commit a transfer. Follow
the returned UTF-16 offsets, keeping Unicode scalar values intact at chunk
boundaries. Check `status` for the outcome. Staging permits four slots,
32 MiB of UTF-8 per document and 64 MiB total, with a five-minute expiry.
Keep requests below the relay's 64 KiB limit; results are limited to 256 KiB.

The viewer admits one mutation at a time. To cancel a running commit, cancel
the MCP request first, then cancel the transfer once the viewer is idle.
Before the commit point, cancellation or a stale draft revision discards the
candidate. If the connection breaks during commit, read the current state
before retrying: the edit may already have been applied.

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

### Geometry and display

`drawing-shape.cpp` owns shape evaluation, curves, measurements and decorations; `drawing-surface.cpp` owns the shared physical polygon surface; `drawing.cpp` owns accepted objects and revision-checked edits. Authoring metadata version 2 is an additive `erdblick:drawing` foreign member. One native feature represents one object. Derived attributes use `DrawingDecorations/Decoration` with point or line validity. The bundled Drawing style targets layer `Drawing`; properties remain under `attributes.user`. Its **Default** color applies only when an object has no own color and is hidden when it cannot affect any object. Drawn objects capture the toolbar color; uncolored imports use the default. Native metadata supplies this capability without scanning the document during rendering. Accepted objects retain immutable geometry results and reusable segment samples across presentation-only edits. Ground results are lazy under the same object owner; removed objects and abandoned candidates release their caches. Units, colors, names and measurement switches rebuild presentation without resampling or retriangulating. Per-view `drawingViewport.measurementBasis` selects interval chainage; independent measurement flags combine cached 2D/3D labels without changing accepted source or sampling geometry on camera movement.

### Editing and preview

`DrawingHelpersController` owns one expanded helper, one transient field draft and a 24-page shared cache. `drawing-controls.cpp` supplies canonical semantic addresses and exact XYZ text, bounded to 100 rows / 64 KiB per page. `DrawingSelection` holds one optional typed target; opening helpers never writes source. `DrawingDocumentsService` owns draft/baseline validation, the single active document and its CodeMirror history. Inactive documents retain canonical native/source/render ownership but no extra editing buffers or history. Ordered accepted edits never coalesce; only previews do. CodeMirror state effects store small pending controls and accepted-object identities, rehydrating accepted controls through bounded native reads. Committed operations run in a worker. Cursor/drag previews use an independent evaluation worker and a reserved render worker. Native preview sessions reuse unchanged physical segments, then materialize preview geometry directly without reimporting sampled GeoJSON. At most one preview evaluation and one latest pending request are retained; ending input rejects stale results before presentation or readout updates. Deck owns pointer projection. Its per-view `DeckPicking` shares physical-depth decoding with 3D navigation, including the winning device pixel and rendering scale. Drawing uses identity-only broad picks, bounded original point/line refinement, and at most one final surface-depth query. Native `snapGeometry` reads a still-installed subset and returns source points/lines plus surface availability, without exporting mesh triangles. Exact cloud samples use the existing bounded ordinal pass and worker lookup. Drawing retains its own eligible-control/exclusion policy and input queue; navigation gesture targets remain synchronous.

Preview presentation uses a camera-scaled tolerance and a simplification budget of 4,096 vertices and four million comparisons per path. Reaching that budget produces a notice. These limits apply only to transient presentation: measurements and full exports use deterministic evaluated geometry, while saved authored GeoJSON contains only controls and properties. Cursor replies contain scalar readouts and source metadata; sampled geometry stays in the worker/native subset pipeline.

### Storage and limits

Standalone storage uses schema version 3 (`drawingDocumentData:<mapId>`). Each document has one atomic record; there are no cross-file collection envelopes. Recovery writes are debounced. Unsupported records are retained with a diagnostic, without migration. Undo history belongs only to the active editing session. Local IDs and contents are excluded from URLs/application snapshots, and local misses never fall back to the server.

Native limits are 32 MiB UTF-8 per file, 100,000 features, 1,000,000 geometry vertices and JSON depth 64. Authored objects accept up to 10,000 controls. Adaptive curve/3D sampling uses a 1 km maximum chord, 2 cm midpoint deviation and bounded length integration, with depth 24 and one million samples; exceeding the budget gives a diagnostic. Interactive editing reads controls separately from authored sample geometry, limited to 10,000 handles and 1 MiB per handle response; oversized objects remain editable through paged helpers or the code editor. Snapping checks up to 32 rendered picks, 20,000 vertices per candidate and 40,000 per pointer lookup; dense omissions are reported. These bounds affect interaction/display, not source preservation. Terrain-following measurements, full polar rendering, topology repair and automatic fitting of freehand strokes to Bézier curves are outside this workflow.

Area validation is bounded to 8,192 vertices per polygon, including holes. Larger polygons remain editable and exportable. The object helper reports that area is unavailable instead of presenting an unchecked result.

### Physical surfaces

Free 3D surfaces use `newell-earcut-1`: an area-weighted Newell support normal, deterministic support axes and validated projected rings/holes, followed by Earcut. Physical samples retain XYZ. The derived version 1 surface holds the sampling version, 0.02 m tolerance, ordered samples, ring/polygon offsets and triangle indices in native state. Native structured edits regenerate it atomically. Supplied surface caches are validated before being removed from accepted source; inconsistent connectivity is rejected. Area sums ECEF triangle areas. The surface budget is 8,192 boundary samples and 100 km from each polygon's first point; invalid support projections are unavailable, not repaired. Camera changes do not retriangulate accepted topology. Native mesh presentation subdivides those same physical triangles against a 0.02 m Mercator interpolation criterion, with depth 14 and 300,000 emitted vertices. A presentation limit omits fill with a warning while retaining physical metrics and coordinates. Surface picking reads the renderer’s unbiased physical depth at the winning pixel; it neither scans nor exports these triangles to JavaScript. The 20,000-point per-entry and 40,000-point per-query limits apply only to source point/line refinement. GPU surface acquisition remains available when source refinement is limited. The installed owner, camera and input lifetime are checked before accepting an asynchronous result.
