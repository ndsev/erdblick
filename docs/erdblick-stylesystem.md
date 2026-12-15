# Erdblick Style System

A style sheet selects features and decides how to draw them. For example,
one rule can color every lane by its speed limit. Start with a preset in
**Maps** (`M`), or open the style editor to change the rules.

![A lane speed palette and its result on NDS.Island-6](screenshots/style-lane-speeds.png)

This example colors NDS.Island-6 lane centerlines by their speed-limit
attribute: teal for 100 km/h and amber for 120 km/h. The Advanced tab exposes
the YAML rules; **Export** saves the sheet for reuse in another session.

<!-- mcp:
title: "Style lifecycle and local editing"
keywords: ["styles", "import", "create", "edit", "reset", "browser local"]
hint: "Discover exact style IDs with viewer_list_styles, then read YAML with viewer_get_style. Validate candidate YAML with viewer_validate_style before viewer_edit_style. Edits are browser-local; they do not update deployment files. Search help for \"Style document shape\" and \"Style options and presets\" when authoring."
-->
## Managing Styles in the UI

Most day-to-day style work happens directly inside the Styles dialog, where
you can toggle, edit, and reset style sheets without touching files on disk:

1. Open the Styles dialog via **Edit -> Styles Configurator**.
2. Activate or deactivate style sheets to control which rules run.
3. Use the pencil button for Quick rule editing or Advanced YAML editing,
   validation, completion, and export.
4. Reset browser-stored versions from Preferences when required.

Built-in styles edited locally show a **Modified** tag whose comparison dialog
shows the shipped version. Styles supplied through `additionalStyles` show an
**Additional** tag and can be compared with an overridden base style.

Expand a layer in **Maps & Layers** to see a box for each active stylesheet.
The box groups all of the sheet’s editable options. A sheet with no options
still has a heading and a shortcut to the editor.

Open **Edit -> Styles Configurator** to manage loaded sheets, enable style
groups and import additional YAML styles. The **Edit -> Styles** submenu also
provides a direct path to an individual loaded sheet.

![Style management and its Edit menu entry](screenshots/style-menu.png)

Use the edit button beside a style to open its rules.

In **Maps & Layers**, click the brush at the right of a style heading to
open that sheet directly.

![Editing the lane style from its option group](screenshots/style-layer-action.png)

<!-- mcp:
title: "Bundled style presets for Live Classic and generic maps"
keywords: ["cinematic", "topology", "travel direction", "BMD", "point cloud", "preset"]
hint: "Discover available options and presets for the actual map/layer with viewer_list_style_options and viewer_list_presets. Names in this guide describe bundled configurations, not a guarantee that every deployment has loaded them. Apply qualified IDs through view.layerPreset or view.mapPreset; absence of a stock option does not establish absence of map attributes."
-->
## Pre-defined Styles

MapViewer ships styles for NDS.Live, NDS.Classic, and generic geometry.
Their options and named **layer presets** appear in **Maps & Layers**.
Choose a preset for a starting point, then expand the layer to adjust its
options. After an option edit, the selector shows the most specific matching
preset, or **Custom options** if there is no unambiguous match.

### NDS.Live lanes

Use **Cinematic** to view lane surfaces and markings, or **Lane Topology**
to inspect how lane groups connect. Expand the Lane layer to see the individual
options for the current preset.

![Cinematic SF lanes and their expanded preset options](screenshots/style-lane-presets.png)

![NDS.Live Lane Cinematic and Lane Topology presets in split view](screenshots/31a-live-lanes-cinematic-topology.png)

### NDS.Live Dynamic Attributes

In **Maps** (`M`), choose the **Dynamic Attributes** preset on an NDS.Live
map to see traffic on each available **Road**, **Lane** and **Display2D**
layer. To show something else on one layer, expand it and choose a preset
in the **NDS.Live/Dynamic Attributes** style.

| Layer preset | What to look for |
|---|---|
| **Traffic** | A wide band shows traffic flow, from green for free flow to red for a queue. Narrower bands show incidents and closures. Amber points mark warnings and turquoise points mark signals. |
| **Weather** | Three bands follow the line. Looking in digitization order, read weather on the left, road surface in the middle and visibility on the right. |
| **TMC** | The label gives the Traffic Message Channel location code. Teal marks an entry link, orange an exit link and blue an external link. |
| **ODD** | Check the operational design domain. Teal marks stretches where driving automation is allowed, pink where it is prohibited. An uncolored stretch has no reported clearance. |

Expand the style options to add **Speed limits** or **Advisory speeds**.
Turn on **Labels** for speeds in km/h, incident reasons and delays, or sign
meanings. If a stretch stays blank, inspect its attributes to check which
observations the source supplies and where they apply.

### NDS.Live Display

The Display style renders vector geometry and textured meshes. The examples
show the local NDS.Island-3D filestore with textured meshes and 3D boxes.
Textures come from the dataset, rather than a stylesheet color rule.

![Local NDS.Island-3D textured meshes and 3D Boxes in split view](screenshots/33-live-display-2d-3d.png)

![Textured NDS.Island-3D meshes in Berlin](screenshots/island-display3d.png)

### NDS.Classic

The BMD **All** preset displays the supported background-map feature
families together:

![NDS.Classic BMD layer with the All preset selected](screenshots/34-classic-bmd-all-features.png)

Use **Lane Group Topology** for lane connections and **Travel Direction**
for routing-link directions:

![NDS.Classic Lane Group Topology and Routing Travel Direction presets in split view](screenshots/35a-classic-lane-routing-topology.png)

### Grid and generic geometry

Grid buildings offer typed and uniform presets; intersections have a
separate visibility option. The generic geometry sheet provides separate
presets for lines, points, surfaces, and all geometry together.

### NDS.Live point clouds

The MapViewer **NDS.Live/Point Clouds** style displays point-cloud objects.
Enable **Point clouds**, then choose a layer preset:

| Preset | Appearance |
| --- | --- |
| Clean (default) | Opaque teal points, 2 pixels in diameter. |
| Objects | The same size with a repeating eight-colour palette based on the object ID. All clusters in an object share its colour. |
| Overlay | Smaller points, 1.5 pixels in diameter at 35% opacity, for viewing alongside other layers. |

**Colour by object** and **Subtle overlay** can also be combined in the
layer's style options. All presets retain depth occlusion and object picking.
Picking identifies the containing object, not an individual point.

To reduce rendering load:

1. Open **Preferences → Rendering**.
2. Leave **Point-cloud downsampling** on and lower **Maximum points per
   cloud object**. The range is 100,000 to 14,000,000; the default is 14,000,000.
   The slider steps by 100,000; the numeric field accepts an exact count.
3. Click the checkmark beside the limit or press Enter in the number field. The **Off/On** choice takes effect immediately and preserves the saved limit.

Objects within the count remain complete; larger objects retain evenly spaced
original points. This is count-based sampling, not a spatial density guarantee.
Zooming out or opening another view does not lower the per-object count. Turning
downsampling off requests full geometry, subject to available memory. Inspection
and GeoJSON export remain exact in either mode.

A downsampled tile shows a warning without preventing rendering. An unsampled
replacement clears its current warning; the log keeps previous entries. The
preferences are browser-local and included in exported state snapshots, not
shared URLs. The count is not a total memory budget: several smaller objects
can still exhaust a GPU buffer. Lower **Max Tiles to Load** in **General** or hide unused
layers as well when needed.

For custom styles, see [Point-cloud rules](#point-cloud-rules).

<!-- mcp:
keywords: [style, YAML, search visualization]
hint: "Search result rules and ordinary YAML styles have different persistence and scope. Read the existing style with viewer_get_style before changing it. viewer_edit_style installs browser-local YAML; viewer_set_search changes one search session. Search help for \"Style document shape\" for a complete authoring example."
-->
## YAML Styles and Search Result Styles

YAML style sheets are persistent project-wide rules loaded from the bundle,
deployment configuration, additional style locations, or browser-imported
YAML. A root `category` may be `base` or `search`; omission means `base`.
Category is metadata independent of whether a style is built in, additional,
modified, imported, or visible.

Feature Search saves its matching entities and visual rules as ordinary imported YAML
with `category: search`, a checked-by-default **Enable this style upon save** choice,
and optional exact layer-ID affinity. The save dialog captures the resolved feature
or attribute scope, normalized query, selected feature types, and current visual rules.
Each generated rule includes that membership predicate. Attribute rules use
`attribute-filter`, so native rendering uses each matched validity's geometry;
attributes without a validity use their feature geometry. No geometry clipping is
reimplemented in the browser.

The source is added to the Styles tree with a **Search** tag, persisted through the
normal imported-style mechanism, and exported through the normal style action. A
`showSearchStyle` Boolean option defaults on and gates every rule, producing a
per-layer **Show &lt;stylesheet name&gt;** control in Maps & Layers. The generated gate
is removed when copying compatible rules back into a detached Feature Search;
captured predicates remain and intersect with the new search. Explicitly different
scopes are incompatible. Older generic templates still work without reconstructing
missing scope or query information.

Empty affinity imposes no root layer restriction; exact layer IDs match across
maps. Separately, generated rule predicates retain the selected map/layer identities
from the prepared search. Clearing affinity does not remove these source guards.
Reusing the stylesheet on another dataset requires reviewing those predicates and
its field/type assumptions. Layer affinity is not copied into a detached search,
but captured predicates still intersect with that search. Tiles, result views and
density settings are not saved in the stylesheet.

The root `default` and the generated Boolean option are deliberately distinct.
Root `default` determines whether the whole stylesheet is enabled when first
saved or loaded; `options[].default` seeds the per-layer control once that
stylesheet is active.

The Style Editor has **Quick** and **Advanced** tabs for every loaded base or
search style. Its header switch controls current visibility without changing YAML
`default`. Both tabs edit the same source; Apply updates the stylesheet.

Different styles can remain open together. Each has its own draft and undo
history, and can float or join the [Editors dock](erdblick-ui-basics.md#editors).
Opening an already-open style focuses it without resetting the draft. If another
action changes or removes that style, the editor reports the stale source and
blocks overwriting it. **Reload current style** explicitly replaces the draft
after confirmation. A diagnostic from an older source revision opens the editor
without selecting a potentially incorrect line.

Quick exposes the name and exact layer affinity at the top. No selected layer means
Any, and a custom regular expression can be edited directly or replaced with exact
IDs. Common controls include exact native geometry choices, feature and attribute
filters, literal/expression/scaled colors, width or point diameter, opacity, and
label text. Expand the named groups for matching, LOD, attributes, offsets, lines,
points, surfaces, drawing order, labels, relations, and branch trees. Rule lists can
be added to, duplicated, reordered, and removed. Switching `first-of`/`all-of`
retains the child rules. Relation endpoints use the same nested rule controls.

Document groups expose options of all three native types (Boolean, color, string),
local presets, LOD thresholds, and hover/selection effects. Maps & Layers also provides
runtime controls for all non-internal option types. Color text accepts native named
colors and RGB hex forms. Click the color swatch to open the picker; choosing a
color writes RGB hex, while opening or dismissing it preserves the authored value.
Press Escape to dismiss the picker while keeping the editor or Maps panel open.
Scale rows retain numeric, string, and Boolean category keys and optional fallbacks.
Numeric entry uses native
validation rather than search-editor slider limits.

Each rule has a collapsible header with reorder, duplicate, and remove controls.
**Add properties** reveals unconfigured common fields. **Add** sets an optional
field; the reset-arrow button removes its value, retaining
inheritance or native defaults. Hover or focus a field's information button for
its explanation. Opening the form does not materialize defaults. Inherited scales/expressions retain their native
precedence over child literals. Compatibility fields are explicitly labeled when
they have no rendering effect. Edits patch individual YAML nodes, preserving
unrelated content and comments. Editing an alias makes a local copy without changing
other uses. Unknown fields remain preserved. Native validation messages identify
invalid fields in the form; invalid YAML syntax temporarily disables form editing
until corrected in Advanced.

![Quick Style Editor with attribute scope and matching controls](screenshots/style-component-editor-controls.png)

<!-- mcp:
title: "Style document shape"
keywords: ["YAML", "version 2", "custom style", "rules", "layer affinity"]
hint: "Use this complete stylesheet shape when creating a browser-local style. Obtain actual feature types and field paths from mapget schema/extraction before writing filters. Search help for \"Style matching fields\", \"Style typed color scales\", and \"Style labels\" for rule details."
-->
## Document shape

At the top level, a style sheet contains rendering `rules`, optional `options`,
and optional layer-affine `presets` that name useful combinations of the
owning sheet's Boolean options.

```yaml
name: Roads
category: base
version: 2

options:
  - id: showRoads
    label: Show roads
    type: bool
    default: true

presets:
  - id: roads-only
    name: Roads only
    values:
      - {optionId: showRoads, value: true}

rules:
  - type: Road
    filter: "showRoads and properties.frc <= 4"
    geometry: line
    geometry-name: centerline
    color: "#4f81bd"
    width: 2
```

`version: 2` is required. `category` accepts only `base` or `search` and
defaults to `base` when absent. The removed `aspect`, `stage`, and scalar `lod`
fields are validation errors. Use `scope`, semantic `geometry-name`, explicit
attribute filters, and the stylesheet LOD fields described below.

Options become typed SIMFIL bindings. They can participate in filters and
presentation expressions without rewriting the stylesheet.

<!-- mcp:
title: "Style options and presets"
keywords: ["option", "preset", "layer preset", "map preset", "Boolean", "visibility"]
hint: "Discover IDs with viewer_list_style_options or viewer_list_presets scoped to the target map/layer/style. Apply existing choices with view.styleOption, view.layerPreset or view.mapPreset. Read state first, use the selected viewId and check app.viewSync; preset application can affect synchronized views."
-->
## Options and layer presets

Options declared in the sheet become controls in **Maps & Layers**. Values
are stored per map, layer, and style, so changing an option on one layer does
not require a copy of the whole stylesheet.

A layer preset names a partial combination of the sheet's Boolean options.
It is available on layers matched by the sheet's `layer` affinity:

```yaml
presets:
  - id: lane-topology
    name: Lane Topology
    values:
      - {optionId: showCenterLines, value: true}
      - {optionId: showLaneTopology, value: true}
```

In the Maps & Styles header, the **Digitization direction** button gives each active line rule without an authored arrow setting a forward arrow in its own colour and width. Its public control is `view.geometryDisplay`. The chevron opens **Map display settings**, which includes the same **Map symbol scale (all views)** slider as **Preferences → General**. This browser preference scales pixel widths, symbols, labels and their pick shapes together. A tangent with a physical length and a pixel width keeps its metre length as the width changes.

Preset IDs and names must be unique within the sheet. Each `optionId` must
identify an editable Boolean option in that sheet. A preset changes only the
listed options; it does not enable a different sheet or change another
sheet's options. Invalid presets produce validation warnings without
disabling valid sibling presets or rendering rules.

Edit layer preset definitions in the Advanced YAML editor. The **Map Presets**
tab manages higher-level compositions that refer to these named layer
presets. A map preset applies to the component layers present on the current
map, with at least one matching component required. If a present layer lacks
the referenced preset, that composition cannot be applied to the map.
Selecting a map preset leaves unrelated layers and options alone.

The raw **Edit** action opens one dockable document for the complete map-preset
catalog. Read-only deployments allow inspection but disable editing and Apply.
A writable catalog is saved against the revision loaded by that document. If the
catalog changed in the meantime, the draft stays open; review it before choosing
**Reload catalog**. Reload asks before replacing unsaved text.

## Rule channels

The planner emits ordered `/filter` channels for applicable top-level rules.
Compatible rules can share a channel, whose `style-rules` indices retain their
independent presentation behavior. Channels carry the geometry and projected scalar
expressions needed to evaluate their rule trees.

Mapget compiles each expression against the schema for the row it reads:

- `featureFilter` selects host features.
- `entryFilter` selects attributes, relations, original vertices or individual point-series readings within a host, according to the rule's scope.
- `featureFields` projects values from the host feature.
- `entryFields` projects values from the selected entry.

Use the SIMFIL expression you want to evaluate. The query rewrites offered by
Feature Search apply only to searches.

<!-- mcp:
keywords: [feature scope, attribute scope, relation scope, shapepoint, shapepoint-attribute, attribute-point-series-field, vertex, curvature, slope]
hint: "Use shapepoint to draw or label original vertices of a named source geometry. Inspect one vertex under Geometry to see its attribute occurrences, units and contributing source records."
-->
## Scopes

`scope` belongs to the top-level rule:

- `feature` (default);
- `attribute`;
- `relation`
- `shapepoint` for each original vertex of the selected source geometry.
- `shapepoint-attribute` for each reading of a schema-declared point-series field at an original vertex.

Nested `first-of` and `all-of` branches inherit the top-level scope. Each
channel therefore returns one kind of row.

A top-level relation rule may not contain `first-of` or `all-of`; its
`relation-source-style` and `relation-target-style` are feature-style trees and
may use branches.

### Styling and inspecting a shape point

Use `scope: shapepoint` for one marker or label per original vertex. This
NDS.Live Lane rule colors the ADAS line's vertices by signed curvature in
inverse metres and labels slope in percent. It expects one curvature reading
per vertex. A measured zero uses the pale middle stop. Missing curvature uses
the grey fallback.

```yaml
name: Lane curvature and slope
version: 2
rules:
  - scope: shapepoint
    type: Lane
    geometry: line
    geometry-name: ADAS
    width: 6
    color-scale:
      mode: linear
      expression: $attributes.LaneAdasLayerWithGeo.CURVATURE.*.curvature
      stops: [[-0.16, "#2864dc"], [0, "#f1f1ee"], [0.16, "#d34d38"]]
      fallback: "#888888"
    label-text-expression: $attributes.LaneAdasLayerWithGeo.SLOPE_ARRAY.*.slope.((_ as string) + '%')
```

`geometry` and `geometry-name` select the input geometry. The marker and label
share its vertex. The ordinary `filter` reads the host feature. Color, size and
label expressions read the vertex context. An optional `point-filter` selects
vertices before transmission. For example, `point-filter: $pointIndex == 31`
draws only vertex 31 of each matching geometry. `$geometryOrdinal` and `$pointIndex`
identify the original geometry and vertex. `$feature` accesses the original
feature. `$attributes.*` visits the covering occurrences in source order.
Within an occurrence, `$validities` identifies the matching assignments and
`$samples.<field>.*` exposes individual readings and their contributors when
several alternatives apply.

Picking the marker or its label opens the original vertex. To inspect it
with the style switched off, select the vertex number under **Geometry**.
The [vertex inspection guide](erdblick-inspection.md#inspecting-a-vertex)
shows how to follow a reading to its original records and interpolation weights.

#### Selection highlights and point-rule coverage

Use `mode: selection` to style a selection highlight, such as the outline
of a clicked lane. To draw curvature arrows along the **whole inspected lane**,
use an ordinary point rule and set `selected-feature-option` to the ID of
a Boolean stylesheet option. This switch controls which features supply
vertices to that rule.

| Option | Where the rule draws |
| --- | --- |
| On | The viewer requests the inspected features in their source partitions at full detail. Selecting a feature, a vertex or one of its readings covers all eligible points on that feature. Closing its last inspection releases that coverage. |
| Off | The rule uses the visible layers' viewport and level of detail. Its filter still decides which features qualify. |

For a rule with `selected-feature-option: selectedOnly` and
`filter: showCurvature or selectedOnly`, a preset that shows curvature
throughout the viewport sets `showCurvature` to true and `selectedOnly` to
false. If both options are false, the filter hides the arrows. Presets that
omit `selectedOnly` preserve the user's choice.

### Drawing and picking individual readings

At a fork, use `scope: shapepoint-attribute` to draw a separate, pickable arrow
for each curvature reading at the lane endpoint. The SIMFIL expression `$attributes.LaneAdasLayerWithGeo.CURVATURE.*.curvature`
yields those decoded values in source order, including equal values and zero.
Each drawing expression needs one value per primitive. In this scope,
`$sample.value` gives the current arrow its own reading.

```yaml
name: Lane endpoint curvature
version: 2
rules:
  - scope: shapepoint-attribute
    type: Lane
    geometry: line
    attribute-type: CURVATURE
    attribute-layer-type: 'LaneAdasLayer.*'
    attribute-point-series-field: curvature
    point-filter: $sample.value != null
    point-tangent-mode: arrow
    point-tangent-angle-expression: $sample.value < 0 and -90 or 90
    point-tangent-length: 16
    color: "#ed914b"
```

`attribute-type` and `attribute-layer-type` match complete names as regular
expressions. Both are optional. The datasource schema binds each occurrence to
its geometry and point-series fields. You can omit `attribute-point-series-field`
when a matched binding declares one field. With several fields, specify its exact
name. Bindings with no point series produce no rows. If a binding is ambiguous,
the style diagnostics list its available fields. Other bindings continue to draw.

The host `filter` reads the feature. The `point-filter`, color, length and
label expressions can read `$sample.value`, its unit and contributors, the
owning `$attribute`, and the ordinary vertex context such as `$heading` and
`$attributes`. `$name` and `$layer` identify the occurrence. `$fieldName`
and `$candidateIndex` identify its reading within that occurrence.

Tangents at the same vertex are spaced along the line on screen so each can be
picked. Clicking one focuses its reading under **Geometry**, including its
continuation when the datasource supplies one. An interpolated reading draws
one glyph with links to both contributing records and their weights. A shared
link reopens the vertex and reads its current attributes.

### Drawing a stroke relative to the geometry

A shape-point rule can draw a stroke in the map plane. Its axis is the original line's local heading, including neighbours omitted by a point filter. At the last vertex, `$pointIndex == $pointCount - 1` and the heading uses the incoming segment. A line without a horizontal direction supplies a null heading and produces no stroke.

```yaml
- type: Road
  geometry: line
  scope: shapepoint
  point-tangent-mode: arrow
  point-tangent-angle: 90
  point-tangent-length: 16
  point-tangent-thickness: 2
  point-tangent-length-unit: pixels
  point-tangent-thickness-unit: pixels
  color: "#efab36"
```

Angles increase clockwise from digitization. An `arrow` starts at the vertex and an `end-arrow` ends there. A `bar` extends equally on both sides and `capped` adds two end caps. An explicit `none` suppresses the stroke and still allows a label. Length and thickness can independently use CSS pixels or metres. The normal colour, opacity and colour scale apply to the entire stroke. A `point-shape: square-outline` marker has a hollow face and a solid picking area.

Many drawing properties accept a sibling `<property>-expression`. The style editor lists the supported keys. For example, set `point-tangent-length: 12` together with `point-tangent-length-expression: $pointIndex + 6` to compute length per vertex and retain 12 as the fallback. The evaluator projects each distinct expression once in its feature or entry scope. Empty or null results use the literal or inherited value. A value of the wrong type or outside the accepted range also records a style diagnostic.

The filter planner resolves geometry masks, name and type patterns, LOD ranges, relation traversal and point-cloud grouping before it requests any rows. These settings take literal values. Compound materials such as `glow` also take a literal record.

<!-- mcp:
title: "Style matching fields"
keywords: ["filter", "type", "geometry name", "semantic geometry", "fidelity", "lod-range"]
hint: "Feature type and geometry names must come from the selected dataset. Use mapget schema and a bounded feature extraction to establish them. A matching rule also needs compatible layer affinity, enabled stylesheet and visible layer."
-->
## Matching fields

Common admission fields:

| Field | Meaning |
|---|---|
| `type` | Feature type name or accepted type pattern. |
| `filter` | SIMFIL feature-root filter. |
| `mode` | One pass, or a list of passes: `none`, `hover`, and `selection`. |
| `lod-range` | Inclusive `[minimum, maximum]` stylesheet LOD range from 0 through 7. |
| `fidelity` | Optional shorthand: `low` means `[0, 2]`, `high` means `[3, 7]`, and `any` means `[0, 7]`. |
| `geometry` | One type or list: point, line, polygon, mesh, etc. |
| `geometry-name` | Exact semantic name, or `*`/omission for wildcard. |
| `selectable` | Whether generated primitives participate in selection. |

Geometry type and name are independent selectors.

```yaml
- type: Road
  geometry: line
  geometry-name: topology
  lod-range: [0, 2]
  filter: "any(properties.layer.**.FUNCTIONAL_ROAD_CLASS.** <= 4)"
```

Mapget does not interpret `topology` as an LOD. Erdblick activates this rule at
LOD 0 through 2; the channel simply asks for a semantic geometry and an
ordinary feature predicate. `fidelity` and `lod-range` are alternative
authoring forms and cannot occur on the same rule. Both gates belong only to a
top-level rule.

<!-- mcp:
title: "Style rule branches"
keywords: ["first-of", "all-of", "conditional", "fallback", "nested rules"]
-->
## Branches

`first-of` selects the first matching child for rendering:

```yaml
- type: Road
  geometry: line
  first-of:
    - filter: "properties.frc <= 2"
      width: 4
    - filter: "properties.frc <= 5"
      width: 2
```

`all-of` emits every matching child:

```yaml
- type: Boundary
  geometry: line
  all-of:
    - color: white
      width: 5
    - color: black
      width: 2
      dashed: true
```

For server admission, both trees need the union of possible leaves. The
planner recursively builds:

```text
own-filter AND (child-1-eligibility OR child-2-eligibility OR ...)
```

The renderer retains the different first/all semantics using projected fields.
This avoids one channel per flattened leaf while still excluding features
which no descendant could render.

One rule cannot define both branch kinds.

## Presentation fields

<!-- mcp:
title: "Style presentation expressions"
keywords: ["-expression", "width-expression", "opacity-expression", "dashed-expression", "fallback", "SIMFIL", "style fields"]
-->
### Fixed values and expressions

Most drawing fields accept either a fixed value or a SIMFIL expression.
Append `-expression` to the field name to evaluate it for each feature,
attribute, relation, vertex or reading in the [rule's scope](#scopes).
For example, `width: 4` gives every line the same width, while
`width-expression` lets the data determine the width of each line.

This rule draws a blocked passage as a wide solid line and other traffic
events as thin dashed lines. The label shows the reason for the event.

```yaml
name: Traffic events
version: 2
rules:
  - type: Road
    scope: attribute
    attribute-layer-type: RoadLocationTrafficLayer
    attribute-type: TRAFFIC_EVENT
    attribute-validity-geom: required
    geometry: line
    color: "#bc3652"
    width-expression: "attributeValue.trafficEvent.blockedPassage and 7 or 3"
    dashed-expression: "not attributeValue.trafficEvent.blockedPassage"
    label-text-expression: "attributeValue.trafficEvent.reason as string"
    label-background: true
```

Return one value of the field's usual type: a number for `width`, a Boolean
for `dashed`, a string such as `'forward'` for `arrow`. A vector field
such as `label-pixel-offset` expects **one array** with two numbers.
When several readings belong to one vertex, use
[`shapepoint-attribute`](#drawing-and-picking-individual-readings) to draw them individually.

Give a field a literal fallback when the data may be missing. For example,
`width: 2` alongside `width-expression: lineWidth` draws a two-pixel line
when `lineWidth` is missing. A child rule can replace an inherited expression
with a fixed value. For geometry color, choose **one** of `color`,
`color-expression` and `color-scale`.

The table gives the base names. The same suffix works across the drawing
fields, including the individual `label-*` and `point-tangent-*` settings.

| Fields | Purpose |
| --- | --- |
| [`color`](#color-modes) | Geometry color or a palette via `color-scale`. |
| [`opacity`](#opacity) | Geometry transparency. |
| [`width`](#width-scales) | Line thickness or point diameter, optionally mapped via `width-scale`. |
| [`polygon-height`](#polygon-height) | Extruded polygon or mesh height in metres. |
| [`surface-shading`](#surface-shading) | Matte lighting on surface triangles in 3D. |
| [`label-*`](#labels) | Label text, font, layout, backgrounds, and collision handling. |
| [`offset`, `offset-increment`, `lateral-offset`, `vertical-offset`, `lateral-offset-unit`](#offsets) | Physical or screen-space displacement. |
| [`z-index`](#drawing-order) | Drawing order for coplanar geometry. |
| [`flat`, `billboard`, `depth-test`](#orientation-and-depth) | Flattening, camera-facing presentation, and depth occlusion. |
| [`dashed`, `dash-length`, `dash-gap`, `dash-unit`](#dashed-lines) | Repeating line strokes and gaps. |
| [`arrow`](#arrows) | Forward, backward, or double line arrows. |
| [`icon-url`](#icons), `point-shape` | Image markers, circles or square outlines. |
| [`point-tangent-*`](#drawing-a-stroke-relative-to-the-geometry) | Direction, length and thickness of a stroke at a vertex. |
| [`selectable`](#picking-identity) | Whether the geometry responds to picking. |
| [`relation-line-height-offset`](#relation-rules) | Height of a relation line. |

Rule selectors such as `type`, `geometry` and `scope` stay fixed. Use
`filter`, `attribute-filter` or `point-filter` for conditions. A scale has
its own `expression` key, while [`glow`](#glow) takes literal settings.
[`min-lod-expression`](#per-entry-visibility) and
[`z-index-group-expression`](#drawing-order) are expression-only fields.

### Color modes

Exactly one of these may be present:

#### Literal color

```yaml
color: orange
```

<!-- mcp:
keywords: [style, color, expression, simfil]
hint: "For a palette based on map values, search help for \"Style typed color scales\". color-expression is for dynamic color strings, while numeric gradients and typed categories use color-scale."
-->
#### Expression color

```yaml
color-expression: "selected and '#ff0000' or '#808080'"
```

Use this for genuinely dynamic color strings, such as the internal selection
color binding.

<!-- mcp:
title: "Style typed color scales"
keywords: ["colour", "color", "gradient", "categorical", "palette", "missing value", "speed limit"]
hint: "For attribute-driven colors, establish the real expression and value types with mapget schema and bounded extraction. Stops are ordered [value, color] pairs; validate the resulting complete YAML with viewer_validate_style. Search help for \"Attribute rules\" when the color should apply to attribute validity geometry."
-->
#### Typed color scale

```yaml
color-scale:
  mode: categorical
  expression: "properties.category"
  stops:
    - ["motorway", "#e41a1c"]
    - ["primary", "#377eb8"]
    - ["secondary", "#4daf4a"]
  fallback: gray
```

Stops are `[value, color]` pairs, not a YAML map. This preserves boolean,
numeric, and string key types.

Categorical scales use exact typed equality. Duplicate typed keys are invalid.

```yaml
color-scale:
  mode: linear
  expression: "properties.score"
  stops:
    - [0, blue]
    - [50, yellow]
    - [100, red]
  fallback: gray
```

Linear keys must be finite, numeric, and strictly increasing. Colors are
interpolated between adjacent stops. `fallback` handles null, unsupported
types, and values which cannot be mapped.

Numeric scales can give exceptional raw values their own colors without binding
the style to a schema hash or type ID:

```yaml
color-scale:
  mode: linear
  expression: "properties.speed"
  stops:
    - [1, blue]
    - [253, red]
  specials:
    - [0, gray]
    - [254, purple]
    - [255, cyan]
  fallback: white
```

This example illustrates an ordinary range of 1–253. Check the field path, units,
and exceptional raw values in the selected data. Explicit special colors are
checked before interpolation or categorical lookup, including for computed
numbers. They require unique finite numeric keys and work across schema versions.

When `specials` is present, the renderer also consults the value's current type
metadata: unlisted named exceptions and values outside its ordinary ranges use
the fallback. Keep `specials: []` after deleting all overrides to retain this
behavior. A plain computed number has no metadata to classify further exceptions.
Manual scales without `specials` retain their ordinary raw-value behavior.

Automatic styles compare numeric meaning while preparing palettes, including
units, ranges, encoding and named exceptions. Equivalent sources share the two
geometry rules; different meanings remain separate. The resulting scales do not
store schema hashes or type IDs. Color scales contain no source identity
restrictions; the expression and raw-value stops determine where they apply.

Generated symbolic category scales combine labels across schema versions of the
same field. Adding an enum entry or changing its wire ordinal does not change
the color assigned to an existing logical label. The combined scale retains the
union of category stops without binding their source identities. This applies to
new automatic styles; edited palettes are not merged or recolored.

Stops use raw source numbers. The search editor can label scaled units and choose
round steps in those units without changing the stored encoding. For flags, prefer
a boolean categorical scale over a named `hasFlag(...)` expression or explicit
rule priority; enumerating all mask combinations loses useful meaning.

Use one scale instead of a palette-only `first-of` chain. Structural
`first-of`/`all-of` trees remain appropriate for geometry, dash composition,
or other compound presentation changes.

### Opacity

`opacity` sets the geometry alpha from `0` (transparent) to `1` (opaque).
Use `label-opacity` separately for labels.

<!-- mcp:
title: "Style width scales"
keywords: ["line width", "thickness", "scale", "width-expression"]
-->
### Width scales

`width` sets line thickness or point diameter in pixels.
`width-scale` maps one projected scalar to that width
without creating a `first-of` branch for every category. It uses the same
typed keys and categorical/linear modes as `color-scale`; stop values and the
fallback are finite non-negative numbers. A literal `width` remains the
fallback when `width-scale.fallback` is omitted.

```yaml
width: 1
width-scale:
  mode: categorical
  expression: "properties.roadClass"
  stops:
    - [0, 5]
    - [1, 3]
    - [2, 2]
  fallback: 1
```

When color and width depend on the same expression, use identical expression
text. The style planner then projects one value for both scales.

<!-- mcp:
title: "Style polygon height"
keywords: ["building", "extrusion", "height", "3D"]
-->
### Polygon height

`polygon-height` extrudes polygon and triangle-mesh surface geometry vertically
in metres. The renderer raises the triangulated roof and materializes walls for
every polygon ring or mesh boundary edge; internal mesh diagonals remain
hidden. `polygon-height-expression` resolves the height per emitted feature,
attribute, or relation and falls back to the literal value when the expression
is undefined. Both forms require finite, non-negative values:

```yaml
geometry: polygon
polygon-height: 3
polygon-height-expression: attributes.layer.BMD.BUILDING_HEIGHT.buildingHeight
```

### Surface shading

`surface-shading: true` derives one flat normal from each existing surface
triangle and applies a low-contrast ambient/directional light in 3D. It does
not add geometry, cast shadows, or alter alpha. Flattened 2D rendering and GPU
identity-mask passes retain the exact authored color. The property is opt-in so
diagnostic surfaces and interaction materials remain visually literal:

```yaml
geometry: [polygon, mesh]
surface-shading: true
```

<!-- mcp:
title: "Style labels"
keywords: ["put labels on features", "feature labels", "labels", "label", "text", "caption", "feature name", "feature ID", "speed limit", "value", "font"]
hint: "Expressions run in the rule scope; verify the exact field path and units before showing values. Search help for \"Scopes\" and \"Attribute rules\" if a label should describe an attribute rather than its owning feature."
-->
### Labels

To put labels on features, edit their stylesheet and set `label-text` for fixed
text or `label-text-expression` for a name, ID or other field. These labels are
drawn on map geometry, not just in the hover readout. Choose the rule's feature
or attribute scope and confirm the field exists in that dataset before applying.

For feature-scope label expressions, use `_.id` when you want only the feature's
canonical ID; unqualified recursive field lookup can also find nested `id` values.
In attribute scope, use `$feature.id` for the owning feature's ID. A null or
undefined label result uses the literal `label-text` fallback when supplied,
otherwise no label is emitted. Numeric zero and boolean false remain valid labels.
Use `select(values, 0)` to choose one matching name; `any(values)` returns a boolean.

Every label field below also accepts an expression. For example, use
`label-angle-expression` for a bearing or `label-background-expression`
to draw a background only on selected entries.

`label-collision: true` lets Deck hide lower-priority labels that overlap
within the shared scene-label collision group of a view, including different style buckets and drawing labels. `label-collision-priority` is an integer from
`-1000` to `1000`; larger values win. Collision filtering is intentionally
opt-in because diagnostic labels often need to remain visible even when they
overlap.

Collision testing includes a solid, invisible text footprint and padding back
to offset anchors; visible background padding and text positions stay as authored.
It uses Deck's GPU anchor test, not exact rectangle packing, so occasional edge
overlap is still possible. The bundled Deck fix keeps that test aligned with
erdblick's actual rendering resolution on scaled displays.

Label presentation maps directly to Deck's `TextLayer` vocabulary, with a
`label-` prefix to keep it separate from geometry presentation:

| Style field | Deck `TextLayer` property |
|---|---|
| `label-text` | `getText` |
| `label-color`, `label-opacity` | `getColor` and its alpha channel |
| `label-size` | `getSize` |
| `label-angle` | `getAngle` |
| `label-text-anchor` | `getTextAnchor` (`start`, `middle`, `end`) |
| `label-alignment-baseline` | `getAlignmentBaseline` (`top`, `center`, `bottom`) |
| `label-pixel-offset` | `getPixelOffset` |
| `label-background-color` | `getBackgroundColor` |
| `label-border-color`, `label-border-width` | `getBorderColor`, `getBorderWidth` |
| `label-font-family`, `label-font-weight` | `fontFamily`, `fontWeight` |
| `label-size-scale`, `label-size-units` | `sizeScale`, `sizeUnits` |
| `label-size-min-pixels`, `label-size-max-pixels` | `sizeMinPixels`, `sizeMaxPixels` |
| `label-background` | `background` |
| `label-background-padding` | `backgroundPadding` |
| `label-background-border-radius` | `backgroundBorderRadius` |
| `label-outline-color`, `label-outline-width` | `outlineColor`, `outlineWidth` |
| `label-line-height` | `lineHeight` |
| `label-word-break`, `label-max-width` | `wordBreak`, `maxWidth` |

`label-background-padding` accepts Deck's two-value `[x, y]` and four-value
`[left, top, right, bottom]` forms. `label-background-border-radius` accepts
one value or Deck's four-corner array. Background color alone does not enable
the rectangle; set `label-background: true`. `label-outline-width` is relative
to text size, as in Deck, and automatically enables its signed-distance-field
font rendering path.

```yaml
label-text-expression: displayName
label-font-family: Noto Sans
label-font-weight: 700
label-size: 16
label-size-units: pixels
label-text-anchor: start
label-alignment-baseline: bottom
label-background: true
label-background-color: "#14202d"
label-background-padding: [5, 3]
label-background-border-radius: 3
```

`label-opacity` remains an erdblick convenience multiplier over label fill,
outline, background, and border alpha. `billboard` and `depth-test` are shared
presentation fields that map to the corresponding Deck layer behavior. Text is
presented in a final overlay after scene compositors such as contact shading.
That pass preserves scene color but resets scene depth, so map geometry cannot
occlude or post-process labels; `depth-test` only orders labels within the text
overlay.
`characterSet` stays automatic so streamed labels can introduce characters
without requiring stylesheet maintenance. Atlas tuning and TextLayer content
boxes are renderer-internal and are not part of the style contract.

Styles using the old Cesium-shaped label fields must migrate explicitly:
split `label-font` into family, numeric weight, and size; replace horizontal
and vertical origins with `label-text-anchor` and
`label-alignment-baseline`; and replace `label-scale` with
`label-size-scale`. `label-style` is replaced by the outline fields.
Eye offsets and height references have no TextLayer equivalent and are
rejected; use `label-pixel-offset` for a screen displacement or `offset` for a
physical displacement.

### Offsets

`offset: [lateral, longitudinal, vertical]` moves geometry relative to its
local direction. Positive lateral values move ordinary lines to the right
of their digitization direction. `lateral-offset` and `vertical-offset`
are shortcuts for the first and third components; an explicit `offset`
takes precedence.

`offset-increment` uses the same three components to separate entries
sharing a geometry, such as several attributes applying to one road.

`lateral-offset-unit` accepts `meter`, `meters`, or `m` (the default),
and `pixel`, `pixels`, or `px`. Pixel offsets keep the lateral spacing
readable on screen as the view zooms. Longitudinal and vertical offsets
remain in metres.

```yaml
offset: [6, 0, 0]
offset-increment: [3, 0, 0]
lateral-offset-unit: pixels
```

For feature-transition validities, the renderer places turns on the
corresponding side of the junction and reserves incoming and outgoing slots
independently. Offset values specify distances; their sign breaks ties for
straight transitions. A transition returning to the same connected end of
the same road forms a left-side U-turn. At distant zoom levels, pixel offsets
contract together where necessary to keep tight turns from folding over.
Arrowheads and picking follow the displaced line.

Use vertical offsets for actual height differences. For overlapping geometry
that should remain at the same height, use drawing order instead.

<!-- mcp:
title: "Style drawing order"
keywords: ["z index", "overlap", "occlusion", "above", "below", "semantic compositing"]
-->
### Drawing order

`z-index` separates coplanar vector geometry without moving it in world
space. Higher values are drawn in front of lower values. An optional
`z-index-expression` supplies the value per emitted feature, attribute, or
relation. The literal `z-index` is its optional fallback when evaluation does
not produce a finite number. If no literal is configured, an undefined
expression leaves that geometry on Deck's stock depth path:

```yaml
z-index-expression: >
  properties.effectiveRenderOrder
```

The renderer sorts authored values at 64-bit precision and uses a small
clip-space depth bias to separate coplanar geometry. The shader applies the
bias after projection as `bias * clip.w`, so the separation stays consistent
as the camera moves. Ties share a bounded set of depth steps.

Tiles that use the same value, tie breaker and semantic group refer to the same
GPU rank. When a pan changes the visible orders, the renderer updates a shared
rank once for every tile that uses it. The ordinary Deck layer order still
determines how separate draw passes compose.

NDS.Classic sources expose `properties.effectiveRenderOrder` on every eligible
BMD and Routing feature. Classicsource resolves predecessor inheritance from
the sparse `DRAWING_ORDER`, then adds a bounded fractional tie-breaker for
family and physical source-list order. Styles can therefore consume the value
directly; the original flexible Attribute remains available for inspection.

NDS.Live Display2D conversion likewise exposes
`properties.effectiveRenderOrder`. It starts with the type-specific default
from `Display2DLayerMetadata`, then applies `DRAWING_ORDER` and `Z_LEVEL`.
When one DisplayLine has different effective orders along its length, the
converter emits disjoint `DisplayRenderOrder/EFFECTIVE_RENDER_ORDER`
attributes with validity geometry instead of publishing one misleading
feature-wide value. Such ranges are styled with `scope: attribute` and
`attribute-validity-geom: required`; lines with a uniform order use the direct
feature property.

Omitting both fields leaves Deck's stock depth behavior untouched. Use the Z
component of `offset` only for a real geometric displacement; do not use it to
resolve z-fighting. Drawing order covers points, paths, arrows,
polygons, mapget meshes/AABBs, and labels. GLTF nodes retain their physical
transform and do not consume `z-index`.

### Glow

`glow` adds a shadow or halo to emitted vector geometry without changing its
authored color or width:

```yaml
glow: {color: black, radius: 5, opacity: 0.28}
```

`radius` is required and measured in screen pixels (`0..12`); `color` defaults
to black and `opacity` defaults to one. The material uses literal values. It applies to paths (including their generated
arrowheads), points, polygons, meshes, and AABBs through the shared GPU mask
compositor. Labels, arbitrary style icons, and GLTF attachments do not
participate. One union identity per material removes internal overlaps,
triangle seams, and render-block seams. Unlike an interaction halo, authored
glow is strictly exterior and can never darken the primitive's own fill.

### Orientation and depth

`flat: true` flattens geometry to zero altitude before applying offsets.
Use it for a planar presentation rather than preserving source elevations.

Paths extrude in the map plane by default. `billboard: true` makes their
width face the camera; it also controls camera-facing points and labels.
`depth-test` controls whether nearer geometry occludes a primitive.
Labels are drawn in a separate overlay, so their depth test orders labels
within that overlay rather than hiding them behind map geometry.

### Dashed lines

Set `dashed: true` to draw repeating strokes. `dash-length` sets the
stroke length and `dash-gap` the empty interval; when omitted, the gap
matches the stroke length. `dash-unit` defaults to pixels and accepts the
same metre/pixel aliases as `lateral-offset-unit`.

```yaml
dashed: true
dash-length: 8
dash-gap: 4
dash-unit: pixels
```

<!-- mcp:
title: "Style arrows"
keywords: ["direction", "digitization", "forward", "backward", "double arrow"]
hint: "A line arrow follows geometry direction unless the style expression changes it. Do not infer permitted travel direction from digitization alone; use actual direction attributes or the relevant bundled preset."
-->
### Arrows

`arrow` accepts `none`, `forward`, `backward`, or `double`, relative
to the line's digitization direction. `arrow-expression` chooses one of
these strings per entry, with the literal `arrow` as its fallback.
If the rule omits a literal `arrow`, the view’s **Digitization direction** setting supplies
`forward` or `none`. A valid expression result always takes precedence. Inherited settings count as authored.
Use `arrow: none` for a line such as a casing that should always have a plain end.

### Icons

`icon-url` supplies an image URL for an icon marker.
`icon-url-expression` chooses the URL per entry, falling back to the
literal URL if it does not return a string.

### Per-entry visibility

`min-lod-expression` sets a minimum display LOD per emitted entry within
an active rule. Use it to hide less important entries when zooming out
without creating a separate rule for each threshold. See
[Level of detail](#level-of-detail) for its relationship to rule activation
and geometry detail.

<!-- mcp:
title: "Style interaction effects"
keywords: ["hover", "selection", "highlight", "glow", "interaction"]
-->
## Interaction effects

Routine feature hover and selection use a constrained, style-owned material
instead of another server filter when the picked typed entry is already
rendered:

```yaml
interaction-effects:
  hover:
    tint: yellow
    tint-mix: 1
    edge-width: 1
    halo: {color: black, radius: 5, opacity: 0.22}
    stripe:
      spacing: 24
      width: 12
      opacity: 0.02
      angle: 45
      offset: 0
      softness: 0.9
  selection:
    tint: {option: selectableFeatureHighlightColor}
    tint-mix: 1
    edge-width: 2
    halo: {color: black, radius: 6, opacity: 0.28}
    stripe: {spacing: 24, width: 12, opacity: 0.05, angle: 45, offset: 0, softness: 0.9}
```

`tint`, `halo.color`, and optional `stripe.color` accept a literal color or
`{option: id}`. A stripe without a color uses the tint. Numeric values must be
finite; mix and opacity are in `[0, 1]`, while widths, radius, and spacing are
non-negative. `stripe.spacing`, `stripe.width` (the visible stripe thickness),
and `stripe.softness` are screen pixels;
`stripe.angle` is the visible clockwise direction in screen degrees;
`stripe.offset` shifts the repeating pattern along its perpendicular axis; and
`stripe.softness` controls its edge transition. Stripe spacing remains in
screen pixels, but its phase is pinned to a projected world anchor so panning
does not slide the pattern across the selected geometry. Effects alter only
material already emitted for a feature, validity, relation, or group. They do
not select geometry, evaluate SIMFIL, or traverse relations.

Original vertices have a built-in hover marker. Pointing at a vertex on the map
or in the inspection tree draws one solid yellow square at its source coordinate.
Hovering the geometry row draws neutral filled squares for its vertices. With **Show occluded vertices** enabled, the final overlay
pass draws these marks through surfaces. Turn it off to depth-test the marks
against the map and pick the exposed surface. Vertex previews keep their crisp
square shape in both modes. A selected vertex still uses the panel's selection style.

Existing `mode: hover|selection` rules remain the semantic materializer for
data absent from active subsets—for example an attribute-panel validity or a
recursive topology request. That exact-root `/filter` result is already an
interaction visualization and is rendered exactly as authored; it is not fed
back into `interaction-effects` a second time.
Bundled routine feature-highlight rules are therefore unnecessary, while
attribute and relation highlight rules remain expressive fallbacks.
Selection dominates hover for the same inspection target and for a direct
parent/child target pair (feature/attribute/validity); sibling attribute or
relation targets remain independently hoverable.

Paths, points, polygons, and mapget meshes all enter one view-owned identity
mask system and one shader compositor. Both interaction materials and the
rule-level `glow` field reuse it. Three full-resolution Gaussian fields are
derived from it: union coverage, a semantic edge field sized only by
`edge-width`, and an independent semantic halo field sized only by
`halo.radius`. The same edge contour is used at the outer silhouette and at a
boundary between nested selected objects, so enabling or widening a halo
cannot thicken or soften the tint edge. The shader classifies shape locally,
not by primitive tag: a narrow object has no stable interior and is tinted
solid, while a wide line or area keeps its authored core and receives the edge
and subtle hatch. The behavior therefore changes continuously with on-screen
width and zoom.

Stable semantic-feature mask IDs suppress triangle and render-block seams;
adjacent distinct objects retain a semantic identity boundary and a closed
mesh naturally produces its screen-space silhouette. The fields are bounded
to 12 screen pixels and evaluated only while an interaction or authored glow
group is active.
The halo field is spatially excluded from the crisp edge core. The compositor
emits only tint, stripe, and halo deltas over the
already-rendered map; it never redraws an area's authored fill. No CPU edge
extraction, duplicated widened path, or wireframe fallback is involved. GLTF
nodes initially retain their separate flat-tint/opacity path.
This constrained material contract intentionally does not synthesize missing
geometry or emulate arbitrary style rules.

<!-- mcp:
title: "Style point-cloud rules"
keywords: ["point cloud", "point-cloud", "downsampling", "sampling", "point geometry"]
-->
## Point-cloud rules

Use `point-cloud: true` on a top-level, feature-scope rule that selects only
point geometry. It opts each object's matching point geometries into the
viewer sampling preference; it does not combine objects into spatial groups.
For example, adapt the layer and feature type to the actual dataset:

```yaml
name: "Custom point clouds"
version: 2
layer: "PointCloudObject"
rules:
  - scope: feature
    type: PointCloudObject
    geometry: point
    point-cloud: true
    color: "#70D6C7"
    width: 2
    billboard: true
    depth-test: true
    selectable: true
```

Keep the sampling policy on the top-level rule. Nested branches inherit it and
must not override it; grouping and relation rules cannot opt in. Ordinary point
and POI rules without this flag are unchanged. Selection retains original
coordinates and duplicates, and picking identifies the owning object.

Set the count through **Preferences -> Rendering -> Point clouds**, not through
a separate YAML quota. See [NDS.Live point clouds](#ndslive-point-clouds) for
the user workflow and the [developer reference](erdblick-dev-guide.md#point-cloud-sampling-and-lifetime)
for the native quota compatibility contract and rendering lifetime.

<!-- mcp:
title: "Style point grouping"
keywords: ["cluster", "mergeCount", "point grouping", "aggregation"]
-->
## Point grouping and `$mergeCount`

Feature-scope point rules can request server grouping:

```yaml
- type: Sign
  geometry: point
  geometry-name: position
  point-merge-grid-cell: [0.000000084, 0.000000084, 0.01]
  color-scale:
    mode: categorical
    expression: "$mergeCount > 1"
    stops:
      - [false, moccasin]
      - [true, red]
    fallback: moccasin
  label-text-expression: "$mergeCount > 1 and ($mergeCount as string) or ''"
```

The planner rewrites `$mergeCount` in projected fields to
`count($features.*)`. Group membership includes feature type, point geometry
type/name, existence of a qualifying point, and the recursively assembled
feature filter.

Initial restrictions:

- feature scope only;
- every concrete leaf must be grouped;
- every leaf must be point-only;
- one identical cell size and compatible geometry-name selector;
- `$mergeCount` cannot influence membership;
- no attribute-validity or multi-input grouping.

A mismatch rejects the plan rather than returning a wrong merge count.

<!-- mcp:
keywords: [attribute styling, validity, rules]
hint: "The names SPEED_LIMIT, speedProfile, valueKph and centerline in this example illustrate the contract; they are not universal NDS field paths. Discover actual attribute/layer names and payload fields using mapget schema and bounded extraction. Use attribute validity geometry when showing where an attribute applies."
-->
## Attribute rules

```yaml
- type: Road
  scope: attribute
  attribute-type: "SPEED_LIMIT"
  attribute-layer-type: "speedProfile"
  attribute-filter: "valueKph > 50"
  attribute-validity-geom: required
  geometry: line
  geometry-name: centerline
  color: red
  width: 4
```

`filter` still applies to the host feature.
`attribute-filter` applies to the expanded attribute context.

Attribute fields:

| Field | Meaning |
|---|---|
| `attribute-type` | Attribute-name/type regular expression, e.g. `.*SPEED.*` (not the shell glob `*SPEED*`). |
| `attribute-layer-type` | Attribute-layer pattern. |
| `attribute-filter` | Entry-context SIMFIL predicate. |
| `attribute-validity-geom` | `any`, `required`, or `none`. |

Expression context adds `$feature`, `$layer`, `$name`, `$attributeIndex`,
`$hasValidity`, `$validityIndex`, and `$validityCount`.

The renderer consumes explicit `GeometryCollection` values. Validity-required
rules receive effective validity geometry; a one-element collection is still
a collection.

Use attribute scope and the public validity index to draw a tagged property
position or a marker derived from a declared point series. For example, a speed
sample can lie between two vertices. To style the speed evaluated at the
original vertices, use a point rule.

Feature-transition validities additionally preserve their from/to feature
IDs, connected ends, and a pivot index. Their one line contains the real
incoming ten-metre road slice, an explicit intersection pivot, and the real
outgoing ten-metre slice. A genuinely shorter complete road is extended only
along its outer endpoint tangent. The renderer allocates stack slots per
`(rule, road ID, connected end, canonical physical side)`. It derives the
visible side from the incoming/outgoing headings, converts it through each
connected end, reserves each leg independently, and joins the resulting
distances with a tangent-continuous variable-offset fillet while retaining one
pick identity and terminal arrow. Returning to the same connected end of the
same road uses the compact left-side U-turn hairpin described above;
opposite-heading cross-road legs retain the ordinary fillet.

<!-- mcp:
keywords: [relation styling, target, links]
hint: "Discover real stored relation names and endpoint types through mapget schema/extraction before adapting this example. Recursive visualization is bounded and does not imply an unbounded graph traversal. Search help for \"Style interaction effects\" when relations should appear only during inspection."
-->
## Relation rules

```yaml
- type: LaneGroup
  scope: relation
  mode: [hover, selection]
  filter: "showTopology"
  relation-type: "nextLaneGroup|prevLaneGroup"
  relation-recursive: true
  relation-merge-twoway: true
  geometry: line
  color-scale:
    mode: categorical
    expression: "(($source.tileId != $target.tileId) as int) * 2 + ($twoway as int)"
    stops:
      - [0, red]
      - [1, green]
      - [2, blue]
      - [3, orange]
    fallback: red
  relation-source-style:
    geometry: line
    opacity: 0
    label-text-expression: "laneGroupId"
  relation-target-style:
    geometry: line
    opacity: 0
    label-text-expression: "laneGroupId"
```

Relation fields:

- `relation-type`: stored relation-name regex;
- `relation-recursive`: local recursion plus at most one hop across a tile;
- `relation-merge-twoway`: pair reverse descriptors;
- `relation-line-height-offset`;
- `relation-line-geometry`: `centers` (default) or `connection-stubs`; the
  latter draws a short directed segment through the
  physical connection from relation and feature geometry already available to
  the subset renderer, then preserves a minimum projected size for overview
  zooms. If both selected endpoints are coincident point geometries and neither
  feature provides a line tangent, it draws a screen-facing ring around the
  connection because no direction can be derived;
- `relation-line-end-markers`;
- `relation-source-style`;
- `relation-target-style`.

Relation expressions can use the relation root plus `$source`, `$target`, and
`$twoway`. Endpoint styles may independently select semantic geometry.
`RelationEntry` carries source/target feature entries and explicit source and
target geometry collections.

Use a mode list when hover and selection intentionally share identical
relation geometry. The planner emits the same authored channel independently
for each interaction pass. Selecting a whole feature activates its authored
selection-mode relation rules, including endpoint styles and configured
recursive traversal. These visuals supplement the host feature's local
highlight even when the host is already rendered. For example, selecting a
Lane can display its `DRIVE_PATH` targets through `relation-target-style`.

Selecting an individual relation row restricts its channel to that exact
relation, even when another whole feature is selected in the same inspection.
Whole-feature traversal and exact rows use separate requests so recursive
rules remain unrestricted beyond their roots. If the relation is already
present in a regular or search presentation, the local interaction compositor
highlights it instead.
Otherwise, authored relation geometry is requested as a fallback. This choice
is reconciled again when style changes materialize or remove regular geometry.
There is no generic relation fallback in the bundled MapViewer Highlights
style: without existing relation geometry or an authored interaction rule,
hovering or selecting a relation row produces no map highlight. Feature and
attribute-validity fallbacks remain available.

Generic bidirectional display uses permanent south-west ownership. If that
owner is outside current coverage, the pair is not rendered. Selection
traversal is root-owned.

<!-- mcp:
title: "Style level of detail"
keywords: ["LOD", "fidelity", "zoom", "visible tiles", "simplification"]
hint: "Stylesheet LOD, datasource tile level and camera zoom are different controls. Inspect the rule gates and view.layer state before changing the camera or loaded tile level to address missing detail."
-->
## Level of detail

Each style uses an integer level of detail (LOD) from 0 through 7. LOD 0 is the
coarsest presentation for a dense viewport; LOD 7 is the most detailed. The
visible tile count at the layer's tile level determines the current LOD. It is
a presentation decision and does not change mapget geometry names or source
data semantics.

By default, the **LOD 3 Tile Threshold** preference supplies a boundary `T`
between LOD 2 and LOD 3. Its default is 128 visible tiles. The seven descending
boundaries for LOD 0 through 6 are derived as
`[4T, 2T, T, T/2, T/4, T/8, T/16]`; a count below the last boundary selects
LOD 7. A stylesheet can replace those boundaries with exactly seven strictly
descending positive counts:

```yaml
lod-thresholds: [512, 256, 128, 64, 32, 16, 8]
```

Use `lod-range` on a top-level rule when the complete rule, including its
backend filter channel, should exist only within part of the ladder:

```yaml
- type: Road
  lod-range: [0, 3]
  geometry: line
  geometry-name: centerline
```

Crossing a boundary which changes the active rule set replaces the affected
filter plan. Moving between adjacent LODs with the same rule set keeps the
existing subset and only updates presentation state.

Use `min-lod-expression` when individual emitted entries should disappear as
the viewport gets denser without replacing the filter plan or rerendering the
tile. The expression is projected with the rule's other fields, rounded up,
and clamped to 0 through 7. The GPU draws the entry only while the current LOD
is at least that minimum:

```yaml
- type: Road
  geometry: line
  min-lod-expression: attributes.minimumDisplayLod
```

Explicit hover and selection masks remain visible even when the corresponding
base entry is hidden by `min-lod-expression`. Ordinary retained entries fade
through the continuous interval before their minimum integer LOD instead of
switching opacity at one hard threshold.

`fidelity` is parser shorthand only: `low`, `high`, and `any` become
`lod-range: [0, 2]`, `[3, 7]`, and `[0, 7]`, respectively. There is no separate
low/high-fidelity render pass.

<!-- mcp:
title: "Style validation and runtime failures"
keywords: ["style error", "invalid YAML", "planner", "loadable", "warning", "diagnostics"]
hint: "viewer_validate_style checks YAML without installing it. A loadable style still needs valid dataset expressions at runtime; after applying it, inspect viewer_get_diagnostics for style/render errors and verify the visible result. Search help for \"Nothing renders\" if no geometry appears."
-->
## Validation and planner failures

Style validation reports source rule index, property, message, and YAML
location. Important hard failures include:

- schema version other than 2;
- removed `aspect`, `stage`, or `lod`;
- malformed `lod-thresholds` or `lod-range` declarations;
- combining `fidelity` with `lod-range`, or putting either gate on a nested rule;
- descendant scope changes;
- branches on a top-level relation rule;
- invalid/mixed color modes;
- malformed color-scale stops;
- incompatible point-group leaves;
- invalid relation/attribute regexes.

Planner issues are also rule-indexed. A syntactically valid style can still be
unplannable against a concrete layer—for example when a point-group rule has
no compatible feature types.

## Picking identity

Presentation choices such as highlight mode, active LOD rule plan, options, style
identity/order, and rule tree participate in the render signature. Backend
transport identity is only `filterId + generation + output tile`.

Deck picks store `(channel ordinal, typed-entry ordinal)` against the exact
subset retained by the visualization. Nested render-rule and primitive details
stay renderer-local.
