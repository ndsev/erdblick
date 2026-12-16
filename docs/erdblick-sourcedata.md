# SourceData Inspection Guide

The SourceData inspector lets you read the raw payloads that underlie the visible features. Use it when you need to verify converter input, inspect service metadata, or debug why a feature looks different from its original source.

![A selected San Francisco road, its source-data link buttons, and the highlighted speed-limit source record](screenshots/inspection-source-data.png)

The **selected road (1)** exposes converted feature attributes. Use the
**source links (2)** beside an attribute to open its referenced raw data. The
**source record (3)** shows the original `SPEED_LIMIT_IMPERIAL` value of
`50` mph, with the referenced range highlighted in the raw tree.

<!-- mcp:
title: "Opening SourceData"
keywords: ["source data", "raw", "metadata", "ServiceDefinition", "tile content index"]
hint: "Use viewer_open_source_data with a native SourceData mapTileKey or a mapget-native source reference returned by extraction. Preserve unsigned 64-bit addresses as decimal strings. Discover actual source layer IDs; metadata and spatial tile layers are not interchangeable."
-->
## Ways to Open SourceData

You can open SourceData from several entry points:

1. **Map context menu** – right-click a location on the map and choose **Inspect Source Data**.
2. **Inspection links** – many feature nodes expose a source-data action that opens the matching raw payload.
3. **Search command** – enter `<tileId> "<Map Id>" "<Source Layer>"` into the search panel. Example:
   ```text
   37443649601549 "Road 4 Test Data" "SourceData-road.layer.RoadLayer-1"
   ```
4. **Map metadata** – use the metadata action in **Maps & Layers** to open service- and module-level blobs such as `ServiceDefinition`, `SpatialExtent`, or registry metadata.

Open the dots at the right of a map row and choose **Service metadata**.
Wide rows also offer a metadata shortcut on hover. Search the menu by record name
or ID, then select a result or press Enter to inspect the first match.

For example, filtering an Island-2 metadata list for `ServiceDefinition`
narrows it to the corresponding metadata entry:

![Map metadata list filtered to Metadata-ServiceDefinition](screenshots/03-metadata-search.png)

The source-link buttons highlighted above open the matching raw record.

## Dedicated SourceData Panels

SourceData panels are treated differently than feature inspection panels:

- the header shows the current map and tile context
- the panel content is restricted to SourceData display
- the source-layer dropdown lets you switch between compatible raw layers for the same tile (or different metadata blobs)

This separation keeps feature inspection and raw-payload inspection from competing for the same panel slot.

<!-- mcp:
title: "SourceData tree and source ranges"
keywords: ["raw payload", "source range", "address", "SQL", "blob", "metadata", "Classic"]
hint: "viewer_open_source_data displays the raw payload in the browser; it does not return the entire tree to the caller. Use mapget_extract_source_data with actual provenance for a bounded decoded-data read. Use fresh viewer_take_snapshot UIDs for visible tree/filter controls. app.selections reports the source mapTileKey/address, not decoded payload values."
-->
## Navigating the Raw Payload

Once the panel is open:

- use the filter box to find field names or values
- use the Address and Type buttons next to the filter to show or hide those columns;
  both are hidden initially unless enabled under **Preferences → Source data columns**
- expand nodes to inspect structure, offsets, and values
- switch between raw layers with the dropdown when a tile exposes several SourceData entries
- inspect metadata-only layers such as service definition or registry metadata without leaving the same overall workflow

Collapsed structures summarize descendant scalar values with the same value
bubbles used by feature inspection. Selecting a bubble expands and highlights
its source field, while expanding the parent hides the redundant summary.
Aggregates show at most 100 values followed by an ellipsis, keeping very wide
payloads responsive. Initial expansion opens each top-level node and continues
only through branches that have exactly one child.

SQL-backed SourceData additionally exposes the executed query in a collapsible
**SQL query** section. Query rows appear directly as **Result row 1**, **Result
row 2**, and so on, rather than through an extra `rows > index` hierarchy.
Decoded array fields remain expandable arrays. Structural table, row, and
scalar-cell ranges are omitted from the Address column. Decoded blob offsets
are shown relative to the blob start, while erdblick retains the canonical
absolute addresses internally for source-reference selection.

NDS.Classic maps expose the complete physical Tile Content Index as the
tile-zero metadata layer `Metadata-Classic-tileContentIndexTable`. Results from
multiple product databases are presented together and identify their physical
source per row.

When SourceData is opened from a feature node, erdblick preselects the matching
address range, reopens its ancestor path even if that path was collapsed during
an earlier visit, and scrolls the raw tree to the first matching row.

The selected source range remains aligned with its feature inspection while
the optional Address and Type columns expose the raw record boundaries:


## Hints for Efficient Debugging

- Combine SourceData with a locked feature inspection so you can compare interpreted and raw views side by side.
- Enable tile borders when you need exact tile IDs for follow-up searches or bug reports.
- Use map-level metadata actions to inspect Smart Layer service metadata, not just feature blobs.
- Copy the URL when you want to share a specific map/tile/layer SourceData state with a colleague.
