# Drawing and Measuring

How long is the crossing over the Isar? Draw a line along the road and
read the total distance on the map. You can also outline a site, add a
label or [edit a GeoJSON file](#geojson-editing).

<!-- mcp:
title: "Draw and measure on the map"
keywords: ["drawing", "polyline", "polygon", "ruler", "snap", "distance", "area", "angle", "height"]
-->
## Measure a route

![Polyline and measurement settings above the Isar crossing. The three segments add up to 364.63 m.](screenshots/drawing-isar-distances.png)

1. Choose **Polyline** in the top bar. On a narrow screen, open **Drawing tools** first.
2. Turn on the **Measurements** ruler. Open **Measurement settings** beside it
   and choose **Distances** and **Add total**. To reproduce the dots in
   the example, enable **Interval markers** and set the interval to **25 m**.
3. Click the start of the route, then each bend and the end. **Snap to geometry**
   is on by default. It places points on nearby lines, vertices or surfaces.
   To place a point freely, switch off the magnet in the toolbar. The browser
   remembers your choice. Press `Backspace` to remove the last point.
4. Choose **Finish drawing** or press `Esc`. The last point you clicked is
   the end of the line. Zoom in if some segment labels overlap and disappear.
5. In the **Objects** tray, double-click the line's name to rename it. Choose
   **Save document** and give the drawing a name to keep it under **Local** in **Maps**.

**New object** adds another shape to this drawing. To start a separate
document, use **File > New drawing / measurement**. You can keep several
drawings visible and edit one at a time.

You can also open **Search** and choose **New Drawing** or **Open Drawing** without typing. Each **Open Drawing** entry shows the document name.

## Choose a tool

| To do this | Choose | On the map |
|---|---|---|
| Measure an area or perimeter | **Polygon** | Click at least three corners, then finish. The last corner connects to the first. |
| Mark a round area | **Ellipse** | Click the center, then a point that sets both radii. |
| Sketch a route | **Pen** | Drag, then release to finish. The pen smooths small movements. Use **Polyline** to keep every point you click. |
| Mark a position | **Point** | Click the position. Choose **New object** for the next point. |
| Add a note | **Text annotation** | Click a position, type the text and press `Enter`. |
| Edit an existing shape | **Select / inspect** | Click a local object to edit it. Clicking a feature from a remote map opens its inspection. |

To measure the gravel bar, switch to **Polygon** and click along its
outline. Choose **Finish drawing**, then turn on **Area** and **Perimeter**
in **Measurement settings**. You can refine the outline one corner at a time.

While placing points, hold `Shift` to constrain the direction in 45-degree
steps. If you switch tools partway through a shape, you can resume it or
discard just the unfinished object.

## Read the measurements

The toolbar ruler controls the current object and the initial setting for
new objects. The ruler beside a name in **Objects** affects just that object.
**Measurement settings** apply across drawings and views.

| Setting | What to look for |
|---|---|
| **Units** | Meters, kilometers or miles. Areas use the corresponding square units. |
| **2D** | Distance and area on the WGS84 ellipsoid. A vertical line has zero horizontal length. |
| **3D** | Distance along the path through the stored heights. **Show surface triangles** reveals the triangles used for a polygon's surface area. |
| **Height delta** | Height relative to the first vertex of the path or ring. |
| **Interval markers** | Dots or ticks at a fixed distance along each path. Zoom in to see more of them. |

You can show **2D** and **3D** values together in either map view. The camera
switch changes your view; the measurement settings choose the values.

![A six-point line snapped to a San Francisco ramp. The measurement settings highlight 3D and Height delta.](screenshots/drawing-sf-ramp-heights.png)

The line along this ramp is **307.82 m** long in 3D. The last label reads
**Δh -16.82 m**: the ramp ends 16.82 m below its starting point. Each
height label uses the same starting point, so you can read the total drop
directly.

!!! note "What counts as height?"
    Heights are meters above the WGS84 ellipsoid. Measurements follow the
    points you supply. To measure a slope, snap to geometry with heights in
    3D or enter the heights yourself. A new point placed in 2D starts at zero.

For a sloping or warped polygon, compare its 2D footprint with **Surface area
(triangulated)**. If the area is unavailable, check for crossing edges or
an invalid ring. The object popover explains the problem.

## Adjust a point or curve

![Vertex 4 on the gravel bar outline, with the WGS coordinate fields, Move selected vertex and Apply highlighted](screenshots/drawing-isar-vertex.png)

Choose **Select / inspect** and click a shape. Drag a vertex, or choose
**Move selected vertex** and click its destination. In 2D, moving a point
preserves its height. In 3D, drag the blue vertical arrow to adjust height.
**Snap to geometry** also works on visible point-cloud samples.

- **Enter coordinates.** Click a vertex and choose **WGS** for longitude
  and latitude in degrees or **NDS** for signed integer X and Y. Enter an
  altitude in meters or a change in the **Δ** field. Choose **Apply** or
  press `Enter`. **Reset** restores the last accepted values.
- **Undo an edit.** Use the tray's **Undo** and **Redo** buttons. A drag
  or a row of coordinates applied together counts as one edit. Saving keeps
  this history until you switch documents.

Drag the popover by its header to see what's underneath. Close it with
`Esc` and press `Enter` to reopen it. If you prefer to work directly on
the map, choose **Drawing options > Hide editing popovers**. You can still
open a popover for one object from its tray row.

### Bend an edge

1. Click the diamond halfway along a straight segment. You can also choose
   **Bend** beside the edge in the object's popover.
2. Drag **Control 1** to shape the start of the curve and **Control 2** to
   shape the end. The line bends toward each handle while its endpoints
   stay fixed. For precise placement, enter the two sets of coordinates.
3. Use **Continue line** to add more points, or **Straighten** to remove
   the bend. For a polygon, finish the ring first, then edit any edge,
   including the closing edge.

![A bend around the Maximilianeum in Munich. Blue handles pull the line toward the road, and the popover shows the coordinates of both controls.](screenshots/drawing-munich-curve-controls.png)

## Toolbar and Objects tray

![The Isar survey contains the bridge crossing, the gravel bar outline and a text label. Each object has its own ruler in the tray.](screenshots/drawing-isar-workspace.png)

The **Objects** tray stays visible while a drawing is open. Use the chevron
beside the drawing's name to fold or expand the list. Clicking an object on
the map expands the list and reveals its row. To stop editing, choose
**Close drawing document** in the tray header.

Use **Find** to search by name or geometry type, **Center** to frame a shape,
and the eye to change visibility. Double-click a name or press `F2` to rename an object.
The pen by the document title renames the drawing.

The toolbar color swatch sets **New object color** or **Selected object
color**, depending on the selection. Under **Maps > Local**, each drawing
starts collapsed. Expand its row to see **Drawing style**. Change **Default**
to recolor objects that have no color of their own. You can switch
**Polygon outlines** and **Polygon fill** independently.

**Undock drawing toolbar** lets you drag the toolbar by its grip. Drag it
back to the menu bar to dock it. The tray follows the toolbar; resize it
from either lower corner. For a smaller toolbar, see
[Preferences](erdblick-ui-basics.md#preferences-and-resets).

In a split view, click the map you want to draw on. You can switch views
between points. Leave first-person mode to place points with the mouse.
For the full shortcut list, open **Help > Controls > Drawing**.

<!-- mcp:
title: "Import, edit and export local GeoJSON"
keywords: ["drawing", "GeoJSON", "local map", "coordinate import", "export", "file"]
-->
## GeoJSON editing

To try this with the San Francisco ramp, put the following feature in a
file named `ramp.geojson`. Its six positions follow the same curve as
the measurement above, rounded here for readability.

```json
{
  "type": "Feature",
  "properties": {"name": "San Francisco ramp", "color": "#39F4DE"},
  "geometry": {
    "type": "LineString",
    "coordinates": [
      [-122.4057008, 37.7336444, 2.74],
      [-122.4060473, 37.7338474, 1.17],
      [-122.4065384, 37.7340614, -1.16],
      [-122.4071899, 37.7342678, -4.74],
      [-122.4080374, 37.7343353, -9.39],
      [-122.4089707, 37.7342295, -14.08]
    ]
  }
}
```

1. Drop a file on the map or choose **File > Import GeoJSON / coordinates file**.
   The viewer creates a local copy. Open **Maps > Local** and choose
   **Focus on map** to find it.
2. Use **Edit drawing** to select a shape. Drag a vertex to adjust its
   position, or open **Edit GeoJson** from the drawing options to edit
   coordinates and properties as text.
3. In the editor, **Format** indents the file. If the text is invalid, the
   map keeps showing the last valid geometry. Fix the indicated error before
   editing on the map, saving or exporting.
4. Choose **Save** for the browser copy or **Export** for a file.

![The ramp in the GeoJSON editor beside the map, with its color, coordinate order, Save, Format and Export controls highlighted](screenshots/drawing-sf-ramp-geojson.png)

Try changing `color` to `"#ffbb33"`. The turquoise line turns amber.
Remove the `color` property to use the drawing's default color.

GeoJSON positions are `[longitude, latitude]` or `[longitude, latitude, height]`
with height in **meters**. An omitted height becomes zero. You can import
a geometry, a feature or a feature collection, including multipart geometry
and polygons with holes. Use WGS84 coordinates and omit legacy `crs` declarations.

Shapes you draw store their control points and curves in `erdblick:drawing`.
Edit those controls to change the shape. If you change the calculated
geometry instead, choose **Use edited geometry as ordinary objects** to
keep the new coordinates as standard GeoJSON. Ordinary imported edges use
straight interpolation in coordinate space; a drawn path follows geodesics.

Turn on **Vertices** in **Map display settings** to see the geometry's
original points.

### Coordinate import

For a list of positions, use a UTF-8 text file with one point per line.
Separate longitude and latitude in WGS84 degrees with spaces or tabs.
Optionally add height in **centimeters**, followed by a description:

```text
11.575 48.137 52000 "Entrance"
11.576 48.138 "Meeting point"
11.577 48.139 51850 South gate
```

The first point is 520 m high. The second has no height, so it gets 0 m.
Quote descriptions that begin with a number. The viewer converts the list
to GeoJSON points and stores each description in `properties.description`.

## Save, export or discard

To download the open drawing, choose **Drawing options > Export GeoJSON**.
You can also export any saved drawing directly from **Maps > Local**, even
while editing another drawing. On its row, click the export icon or, in a
narrow panel, open the three-dot menu and choose **Export GeoJSON**.

| Goal | Action |
|---|---|
| Continue later in this browser | **Save document**. The first save asks for a name. Reopen it with **Edit drawing** under **Maps > Local**. |
| Share an editable drawing with another viewer user | **Export** with **Include complete geodesic shapes** off. The compact file keeps the original controls. |
| Open the file in another GeoJSON application | **Export** with **Include complete geodesic shapes** on. This adds standard geometry for drawn shapes. The file can be much larger. |
| Stop editing | Choose **Close drawing document** on the tray. Choose **Save**, **Discard** or **Keep drawing** if prompted. |
| Revert the document | **Discard** restores the last save or removes an unsaved draft. To delete a saved drawing permanently, use its delete button in **Maps**. |

!!! warning "Keep a file copy of important work"
    Saved drawings belong to this site and browser profile. Clearing site
    data removes them. A shared map link does not include them. Export a file
    to share or back up your work. Exporting leaves unsaved edits open.

After a reload, a recovered draft reopens with input paused. Choose a tool
to continue. If browser storage is full, export your work before freeing
space, then choose **Retry browser save**.

## File and map limits

Files can contain up to 100,000 features and one million vertices within
32 MiB. An authored object can have up to 10,000 control points. Area
calculation covers polygons with up to 8,192 vertices, including holes.

Both map views use Web Mercator. Coordinates up to the poles are preserved
for editing, export and measurement, but the visible map ends near 85.05°
north and south. Edit points beyond that latitude numerically.

For automation, see [Drawing actions and implementation](erdblick-drawing-dev.md).
