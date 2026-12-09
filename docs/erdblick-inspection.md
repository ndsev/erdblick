# Feature Inspection Guide

Inspection is the fastest way to understand a selected feature in erdblick. Each selection opens a panel with attributes, relations, geometry, validity information, and links back to SourceData. Panels can stay docked, be undocked into dialogs, or participate in the comparison dialog.

![A locked lane and a transient selection from NDS.Island-6](screenshots/inspection-multiple.png)

Click a panel title to lock its selection while exploring another feature.
The unlocked panel shows the transient selection and is reused on the next click.
Selection colors connect each inspection to its geometry on the map.
In split view, a selection highlights views displaying its map or an associated
search result. Equal feature IDs from different maps remain separate selections,
with each inspector's color applied to its own geometry.

<!-- mcp:
title: "Select and inspect features"
keywords: ["select", "inspect", "feature ID", "lock", "multiple"]
hint: "Use viewer_inspect with identities obtained from mapget or search results. Use separate calls with newPanel:true and distinct color values (six-digit hex) to highlight different groups; color applies only to the new panel. Read app.selections for panel IDs and loading state. The state overview contains identities, not feature trees; use native mapget extraction for structured feature content."
-->
## Building a Selection

You can open feature inspection from several entry points:

- **Click a feature** on the map to inspect it directly.
- **Ctrl-click** to open an additional panel and lock it immediately.
- **Run a feature jump** or **pick a search result** from the search panel.
- **Follow a relation or feature reference** inside an existing panel.

Selections persist until you close the panel or clear the stored viewer state.

When several rendered features overlap at the pointer, the drill-pick menu
lists the individual candidates and offers a **Select all** action:

![Drill-pick menu for overlapping San Francisco lane and road features](screenshots/20-drill-pick-context-menu.png)

<!-- mcp:
title: "Inspection panel presentation"
keywords: ["locked", "unlocked", "undock", "color", "resize", "panel"]
hint: "Read app.selections to identify panels. Set inspection.panel for lock, undock, focus and color; use viewer_resize only on snapshot elements advertising resize capabilities. Close an explicit panel with viewer_close_inspection."
-->
## Working With Panels

The inspection dock is a small workspace in its own right:

- **Locked vs. unlocked** – locked panels keep their content. Unlocked panels are reused by the next feature selection.
- **Color coding** – feature panels expose a color picker so you can keep several highlighted selections apart on the map.
- **Undocking** – use the eject action in the panel header to move a panel into its own dialog.
- **Resizing** – drag the panel border to change its size. Erdblick restores panel sizes across sessions.
- **Auto sizing** – docked panels can expand to fit content and then shrink back to the default height.
- **Panel limit** – the default maximum number of simultaneous inspections is controlled by **Max Inspections** in Preferences.

When you keep several locked panels around, use consistent colors and titles so later comparison work stays readable.

While selection data is still pending, the dock opens an immediate loading
shell instead of leaving the workspace without feedback.
If a restored selection's map is absent, its docked or floating inspector stays
open with `Could not open selection: map XYZ is currently not available.`
Its saved identity is retained so it can resolve when the map returns. You can
still close the inspector. A datasource that is still initializing keeps the
loading state; transport, schema and missing-layer failures show their own cause.


<!-- mcp:
title: "Inspection tree attributes and references"
keywords: ["properties", "attribute", "relation", "geometry", "source reference", "tree"]
hint: "Use mapget schema/extraction for machine-readable fields and source references; viewer_get_controls does not expose inspection trees. Visible tree operations are available through a fresh UI snapshot. Search help for \"Opening SourceData\" to follow raw source references."
-->
## Understanding the Tree

![NDS.Island-6 lane attributes and source references](screenshots/inspection-details.png)

The **selected lane** has a **120 km/h speed-limit attribute (2)**.
The surrounding tree keeps identifiers, basic attributes, attribute layers,
relations, and geometry together.

The inspection tree groups fields by the feature schema. Use it to:

- **Expand/collapse** sections according to the feature schema.
- **Filter** by key or value without leaving the panel.
- **Hover relations** to highlight related features on the map.
- **Click feature IDs** to follow references.
- **Open SourceData** from nodes that carry source references.
- **Open the row action menu** with the three-dot button that appears on the left of a row when you hover it.
- **Copy Search Path** from the row action menu when you want to reuse the same field in Simfil search.

References into another map retain their target map, feature type and named ID
parts. Their displayed JSON is descriptive; clicking or hovering resolves those
parts against the target map through `/locate`. An unavailable target stays
unresolved. A successful lookup supplies the canonical feature ID and partition
used for selection and URL state. Large integer parts retain their exact value,
and a late lookup cannot overwrite a newer inspection selection or departed
hover.

Erdblick also applies a few presentation rules that matter in practice:

- null-heavy branches stay collapsed to reduce noise
- simple scalar arrays are flattened into more readable comma-separated values
- ByteArray-backed values are rendered as regular scalar inspection values so they can be copied and searched more easily

Formatted scalar values can expose a compact preview from their value row. In
this example, `formattedNotice` shows a titled preview with formatted text and
a reference label. The presentation is sanitized and inert: formatting is
retained, but attributes such as navigation targets are removed.

![Formatted notice preview opened from an inspection value](screenshots/28d-formatted-value-preview.png)

Datasource-specific inspection trees also preserve resolved hierarchies. The
NDS.Classic POI example below expands a resolved collection from its top-level
structure to the selected `Restaurant` leaf. The collection also contains
its resolved parent categories, including `Food` and `Top level`:

![Resolved multi-level NDS.Classic POI category hierarchy](screenshots/36-classic-poi-hierarchy.png)

### Inspecting a vertex

In **Maps & Styles**, turn on **Vertices** for a view that shows a Road or Lane.
Click a square to open that vertex in **Geometry**. You can also select the
feature, expand the named line under **Geometry**, and click a vertex number.
This works with vertex display or the attribute style switched off. The panel
header identifies the location, for example **geometry ADAS, vertex 3**.
For an unnamed geometry it shows the geometry index. Hover over the geometry
row to see all its vertices as filled squares. Hover over one vertex to see a
single yellow square at its position.

A collapsed vertex shows longitude, latitude and height first, followed by the
attributes the datasource assigns at that vertex. Click a value bubble to reveal
its field. For example, expand **curvature** to see the decoded value and unit.
The badge names the owning attribute. The panel displays up to eight decimal
places. Searches and GeoJSON exports use the original values. Feature-wide
attributes such as road names are under **Attribute Layers**.

If your layer offers a **Curvature/Slope** preset, its arrows point into the bend.
A capped bar means measured zero curvature. A plain bar appears when slope is
shown and curvature is missing or switched off. At a lane fork, one endpoint
can have a curvature reading for each connecting lane. Click an arrow to focus
its reading, even if another arrow has the same value. Expand that row to see
`continuation` when the datasource identifies the connecting lane.

Use **Open source record** on a reading to find its raw field in the owning
attribute. When two attribute occurrences cover the vertex, each reading links
to its own occurrence. For an interpolated speed of **70 km/h** halfway between **80** and
**60 km/h**, the shortcut opens the preceding **80 km/h** sample. Expand the
reading to see both contributors, their weights and their individual links.
If the datasource supplies no resolvable record path, the shortcut opens the
owning attribute.

Point geometries share a preview of up to 256 coordinates per selected feature
across its point-cloud clusters. A truncated geometry shows both its full count
and its preview count. Use **Vertex index** to inspect a point beyond the
preview. Lines, polygons and meshes list all their vertices. Exporting feature
GeoJSON includes the full coordinates of every geometry.

<!-- mcp:
title: "Attribute validity inspection"
keywords: ["validity", "COMPLETE", "range", "transition", "highlight", "attribute"]
hint: "viewer_inspect accepts base featureId with observed attributeIndex or relationIndex and optional validityIndex. Copy indices from native extraction or viewer_get_search_results; existing suffixed identities also work. Attribute-scope matches can highlight validity geometry; screenshots alone cannot establish attribute values."
-->
### Validity Display and Hovering

To inspect an observed attribute validity with `viewer_inspect`, pass the base `featureId` and
its `attributeIndex` plus optional `validityIndex` inside the feature identity. Copy those
indices from native extraction or search result metadata. `relationIndex` selects a relation
instead of an attribute; the two selectors are mutually exclusive. `validityIndex` requires
one of them. For a relation, `validityIndex` addresses its targetValidity, not sourceValidity.
Omit `validityIndex` to select the whole attribute or relation. Existing entity-ID suffixes
still work, but do not combine them with numeric selectors. Numeric selectors are returned as
a suffixed identity; mapId-based lookup resolves the canonical base feature ID. An
already-suffixed identity supplied with mapTileKey is returned unchanged. The response opens a
loading inspection panel and does not certify that an arbitrary supplied index exists or that
validity geometry has finished rendering.

Hover an attribute to highlight its validities, or hover a validity row to
highlight that entry. A property with a typed validity reference highlights the
location it identifies. Hovering its enclosing list highlights the entries
referenced by that list. Two entries can have distinct references at the same
position.

The property retains its raw fields. A reference to an explicit point also shows
its original coordinates and any SourceData link on the point geometry. The
corresponding entry under **validity** shows its producer-defined tag. For a
measurement marker, expand **Measurements** there to inspect its values and
follow the contributors back to their raw records.

`COMPLETE` means the attribute applies to the complete referenced geometry or feature scope.

When a validity applies to a named geometry such as `centerline` or `boundary`,
its details show that name. Open the corresponding geometry to inspect its vertices.

Search result selections can point at the same validity targets. When a feature-search result was produced in attribute scope, selecting the result focuses the owning feature and highlights the matched attribute or validity when that target is available.

Use **Highlight Attr/Validity** in the attribute row menu to pin a validity
highlight. Here, the intersection's `PROHIBITED_TRANSITION` attribute marks
three forbidden turns. The highlight stays visible when the pointer leaves
the inspection tree.

![Pinned prohibited-turn validities at a Berlin intersection](screenshots/27b-interaction-selected.png)

### Inspection data boundary

Opening a panel loads the complete feature, including properties its map style
leaves out. Following a relation can load a feature from another tile. Closing
the last panel for that feature releases its inspection data. The
[developer guide](erdblick-dev-guide.md#inspection) describes the requests.

<!-- mcp:
title: "Search from an inspected value"
keywords: ["copy search path", "key value", "scalar", "same value", "query"]
hint: "A known scalar path and typed value can be used with viewer_start_search in the inspected map/layer. Discover the actual schema and quote literals according to their type. The row menu is a UI route; do not assume the state overview contains copied paths."
-->
### Searching From Inspection

![The attribute row menu offers Search for key/value](screenshots/inspection-search-menu.png)

Open the row menu on `laneGroupId` and choose **Search for key/value**
to find other features in the same group.

The row action menu contains two search helpers for rows that expose a search path:

- **Copy Search Path** copies the reusable Simfil path fragment for the row.
- **Search for key/value** opens a feature search for the scalar value in the inspected map/layer context.

`Search for key/value` is only offered for scalar values that can be represented as Simfil literals: numbers, booleans, strings, feature IDs, byte-array values rendered as scalar inspection values, and `NULL` values. Nested objects and arrays are not offered as direct key/value searches.

Literal handling follows the inspected type:

- strings and feature IDs are quoted
- numbers stay numeric
- booleans stay boolean
- `NULL` becomes `null`

The generated search uses the map and layer of the inspected tile as its initial **Map Layers** selection. This keeps the first run focused on the context that produced the inspected value; you can widen the map/layer selection from the Search panel afterwards.

Typical workflow:

1. Select a representative feature.
2. Hover the attribute row you want to investigate.
3. Open the three-dot row action menu.
4. Choose **Search for key/value**.
5. Use the Search panel to inspect, group, style, or export all matching results.
6. Keep the original inspection locked and compare selected search results beside it when you need a reference/candidate workflow.

![The generated search retains the inspected map and layer](screenshots/inspection-search-results.png)

The generated search inherits the **map and layer (1)** from the inspected
lane, with the original attribute still visible alongside its results.

<!-- mcp:
title: "Compare inspected feature values"
keywords: ["comparison", "side by side", "reference", "candidate", "attributes"]
hint: "Open/lock the relevant features with viewer_inspect. The comparison dialog itself uses normal UI controls discovered with viewer_take_snapshot; there is no dedicated comparison command. Use native extraction for exact values rather than reading only screenshot labels."
-->
## Comparison Dialog

![Speed-limit comparison between two NDS.Island-6 lanes](screenshots/inspection-comparison.png)

Use the **shared filter (1)** to bring the same attribute into view for both
features. This example compares their `speedLimitKmh` values.

The panel action menu can open the **Inspection Comparison** dialog. This is the best way to compare several features side by side without manually arranging multiple docked panels.

Use it when you want to:

- compare two related features from different maps or layers
- freeze a reference feature while exploring alternatives
- keep several inspections open with a shared filter string

The comparison dialog keeps one column per inspected feature and preserves the individual selection colors.

## SourceData Handoff

Feature inspection and SourceData inspection use distinct panel modes:

- feature panels stay feature-focused
- SourceData opens in its own dedicated panel mode
- SourceData panels expose a layer dropdown when several raw layers exist for the same tile

If you jump from a feature node into SourceData, erdblick keeps the map/tile/layer context aligned so you land on the matching raw payload quickly. The dedicated SourceData workflow is documented in the [SourceData Inspection Guide](erdblick-sourcedata.md).

## Sharing and Collaboration

Inspection is also a useful handoff tool:

- **URL state** – a shared link restores panels, lock state, sizes, colors and SourceData selections. A picked curvature arrow reopens at its original vertex. Select the reading there from the current data. See [Sharing links](erdblick-url.md#sharing-links).
- **Clipboard actions** – copy key/value pairs, search paths, or full GeoJSON snippets from the context menu.
- **GeoJSON export** – export the current inspected selection as a GeoJSON FeatureCollection.
- **Browser history** – the browser’s Back and Forward buttons walk through previous inspection layouts.

## Tips

- Use the color picker to encode meaning, for example "reference" vs. "candidate".
- If panel state looks inconsistent, clear stored viewer properties and search history from Preferences.
- Combine inspection with split view: keep a locked reference in one pane and continue exploring in the other.

### Incoming relations

Features with a possible incoming family show an **Incoming Relations** section before
**Geometry**, which remains the last section both during loading and after completion.
The service derives this possibility from readable providers' outgoing relation
schemas. Missing discovery hints mean unknown coverage, not proof of absence.
Ordinary inspection appears immediately; a spinner marks only the incoming section while
its request runs. The section shows source features and their original relations, including
validity and SourceData links. Source rows use the source layer for hover and search actions.
Use **Inspect source relation** to open a relation owned by a feature outside the current panel.
Hidden provider layers can contribute relations without becoming visible in the map.

The response lists the exact provider partitions admitted to the lookup, including
providers that found no matches. **Complete** means complete within that reported
scope, never a map-wide absence claim. **No possible family** means discovery found
no eligible family; **partial** and **unsupported scope** remain distinct outcomes
with diagnostics. Retry reloads the section. Changing the selection or replacing
its datasource cancels stale work; finite
provider lifetimes refresh the section. Conventional relations stay in the ordinary
Relations section. Feature GeoJSON export continues to export the selected feature.

For NDS.Live legacy RoadSurface associations, select a LaneGroup to see incoming
`relatedLaneGroup` relations or an explicitly referenced Lane to see `relatedLane` relations.
Selecting the RoadSurface itself shows those same stored relations in its ordinary
Relations section. A group-only association does not apply implicitly to every member lane.

### Numeric meanings and flags

Feature and SourceData rows show native type meanings beside their raw values.
Named numeric exceptions, such as unknown or unlimited, are identified before unit
conversion. Ordinary measurements may show their scaled unit value while copying
or querying still uses the original encoding. Integers outside JavaScript's exact
range remain decimal text; bitmasks remain exact hexadecimal text with named flags
and any unknown bits visible. Composite flags require all their bits, aliases can
share a value, and a named zero mask matches only zero. Structured flag objects and
arrays retain their original structure.
