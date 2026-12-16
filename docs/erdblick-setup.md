# Erdblick Setup Guide

Erdblick is a self-contained web application that talks to any mapget-compatible backend. This guide explains how to build the UI bundles, serve them with `mapget`, and adjust the configuration files that ship with the bundle.

## Build modes

| Mode | When to use it | Build output |
| --- | --- | --- |
| **Full** | Standard interactive UI with panels for maps, styles, inspection, search, statistics, and diagnostics. | `static/browser/` |
| **Visualization only** | Kiosk or embed scenarios where you control the view through URLs and hide editors/search panels. | `static-visualization-only/browser/` |

`./ci/20_linux_rebuild.bash` builds both variants from the erdblick repository
root. See [Running from source](#running-from-source) for the prerequisites.

Both variants connect to the same backend. Map data, sources, and layers are advertised by that backend (typically `mapget serve` running with your YAML config). The visualization-only build simply omits most UI panels; all state must be encoded in the startup URL or provided through the backend configuration.

Some container images or products ship a prebuilt erdblick bundle in a directory such as `/app/erdblick`. In those cases you usually do not need to run the build script yourself; consult the hosting product’s documentation for details.

## Quick start with releases

1. Download a release archive from the [erdblick releases](https://github.com/ndsev/erdblick/releases) page and unpack it into a directory, for example `~/Downloads/erdblick-dist`.
2. Install `mapget` from PyPI if you do not already have a backend: `pip install mapget`.
3. Serve the extracted bundle through mapget:
   ```bash
   mapget serve -w ~/Downloads/erdblick-dist
   ```
4. Open the printed URL in your browser. The UI loads `/static-config/config.json` for style declarations and extension modules, then connects to the backend via the mapget catalog and interactive tile endpoints to discover data.

## Running from source

The source build needs Node.js 22.22.2+ on the 22.x line or 24.15+ on the 24.x line (see
`package.json`), npm, CMake and Ninja, plus Emscripten. This covers the archive
security fixes and the lint/test dependency requirements. The archive patches
and reproduction steps are documented in [npm tooling](../vendor/npm-tooling/README.md).
Node 24 is the recommended line for the current Angular 21 toolchain. With nvm,
install its latest release and activate it before running npm commands:

```bash
nvm install 24
nvm use 24
```

Initialize missing repository submodules in a new
checkout. From the erdblick root on Linux, prepare the SDK only if
`ci/emsdk/` is not already set up:

```bash
./ci/00_linux_setup.bash
```

Then build the generated C++/WASM bindings and both UI variants:

```bash
./ci/20_linux_rebuild.bash
```

The wrapper activates the SDK and reuses the existing build tree and generator.
Its default profiling build keeps release WASM and Angular optimization while
preserving JavaScript identifiers and source maps. Pass `production` for compact
deployment bundles or `debug` for debug artifacts.

Serve either output directory with a compatible backend, for example:

```bash
mapget serve -w static/browser
```

For interactive frontend iteration, `npm start` provides a development server
once the generated bindings and WASM in `build/libs/core/` match the checked-out
native APIs. Those artifacts are not source-controlled; run the wrapper first
on a clean checkout or after executable native/API changes. Use `npm ci` when
npm dependencies need refreshing after a checkout or lockfile change.

Whenever iteration requires a validation build, use
`./ci/20_linux_rebuild.bash`, including for frontend-only changes. Verified
editorial changes do not require a build by default. See the
[developer guide](erdblick-dev-guide.md#build-and-test) for validation scope,
shared-build coordination and matching the running backend to the frontend.

## Backend configuration

Erdblick obtains its list of maps, layers, and styles from the backend through the standard mapget APIs:

- `/sources` exposes every configured map and its layers.
- `/tiles` streams tile payloads.
- `/config` provides the optional schema/model JSON used by the DataSource editor and may also contain an `erdblick` public section with server-supplied UI defaults.

Configure those data sources in the backend you run. For example, if you use the PyPI mapget package, run `mapget serve --config backend.yaml` and define your sources under the `sources:` key:

```yaml
sources:
  - type: DataSourceProcess
    cmd: cpp-sample-http-datasource
  - type: DataSourceHost
    url: https://api.example.com/tiles
```

Whenever the YAML file changes, mapget applies the new sources immediately; erdblick will pick them up as soon as `/sources` reflects the update. If your backend exposes a writable `/config` endpoint, you can adjust data sources from inside erdblick via the DataSource editor—see the dedicated guide for that workflow.

At startup erdblick loads `/static-config/config.json` first, then tries to read `/config` best-effort. If the response is HTTP `200` and contains an object at `erdblick`, non-empty values from that object override or extend the static config even when the datasource model is unavailable. If `/config` is missing, unreachable, or does not contain a valid `erdblick` object, erdblick continues with `/static-config/config.json`.

The server `erdblick` object uses the same keys as `config.json`: `styles`, `mapPresets`, `extensionModules`, `surveys`, `backgroundLayers`, `defaultBackgroundLayerId`, `coordinates-enabled`, `coordinates-legal-terms`, and optional `state`. Empty arrays, empty objects, and empty strings are normally treated as absent, except that a present server `mapPresets` list replaces the bundled list and `mapPresets: []` explicitly clears it.

The `state` key uses the same snapshot shape exported by Advanced Preferences, not URL query parameter names. It seeds the viewer before local browser storage and URL parameters are applied.

## Customizing `config/`

The `config/` directory used to build or host erdblick controls UI-side metadata:

- `config/config.json` lists built-in style bundles and optional extension modules. Common keys:
  - `styles`: array of `{ "id": "...", "url": "<file>.yaml" }`; plain filenames are requested from `/static-config/styles/` and this list defines the base style set.
  - `additionalStyles`: optional array of extra style entries appended after the base style set. Entries use the same string or `{ "id": "...", "url": "..." }` shape as `styles`, but are tagged as additional in the UI.
  - `mapPresets`: optional inline array of map-agnostic compositions. Each entry has `id`, `name`, optional `enabled`, and a non-empty `layerPresets` list whose entries identify an exact `layerId`, owning `styleId`, and embedded `presetId`. A map uses the components for layers it actually has, requires at least one matching component, and rejects references that are broken for a layer it does have. There is no external preset file or URL.
  - `extensionModules.distribVersions`: JavaScript file to display version provenance in the footer. The standalone bundle uses its own version file; configure this optional module only when its JavaScript file is served below `/static-config`.
  - `extensionModules.jumpTargets`: JavaScript file that supplies additional jump-to shortcuts.
  - `surveys`: optional array configuring the in-app survey banner (`id`, `link`, `linkHtml`, optional `start`/`end` dates, `emoji`, and `background`); omit or leave empty to disable surveys.
  - `backgroundLayers`: optional array of raster backgrounds shown in the Maps panel. Supported types are:
    - `xyz`: tiled raster sources with `urlTemplate`, `minZoom`, `maxZoom`, `tileSize`, optional `extent`, optional HTTP `headers`, and `defaultOpacity`. If `maxZoom` is omitted, erdblick now allows XYZ sources up to level 22; cap public providers explicitly when they stop earlier.
    - `wms`: Web Map Service backgrounds with `url`, `layers`, optional `version`, `crs`, `format`, `transparent`, optional HTTP `headers`, optional `vendorParameters`, and `defaultOpacity`.
  - `defaultBackgroundLayerId`: optional id of the background enabled by default for new views.
  - `coordinates-enabled`: optional boolean default for the browser-local **Show coordinates** preference. The bundled default is `true`. This controls only the coordinate readout; marker enable/reset and focus controls remain available.
  - `coordinates-legal-terms`: optional browser-reachable JSON, YAML, or YML document containing a non-empty `legal-terms` string. Supplying it forces the initial coordinate display off until the user accepts the terms.
- `config/styles/*.yaml`: style sheets that appear in the Styles dialog.
- `config/*.js`: optional modules referenced from `config.json`.
- `images/backgrounds/*`: optional bundled XYZ raster tiles. The default config includes OpenStreetMap as the active background, an online Esri World Imagery entry for higher zoom satellite imagery, and a coarse bundled Blue Marble overview under `bundle/images/backgrounds/world-overview/...` for offline fallback. The `world-overview` path is kept stable for compatibility even though the user-facing layer name is now `Blue Marble`.

The effective `mapPresets` list is configuration-owned and is not AppState or browser storage. A present server list replaces the static list, including when the server list is explicitly empty. When the server key is omitted, a valid static catalog remains effective. It is read-only without a writable server target; with a durable MapViewer YAML and `allow-post-config`, it becomes the initial writable catalog and the first change writes its complete value into the omitted key. If both sources omit the key, that same write capability exposes a writable empty catalog for first-time setup. The **Map Presets** tab is always visible. An empty native MapViewer catalog with configuration writes disabled reports: “Configuring map presets is not allowed. Modify the server configuration to allow access”. An empty static `config.json`-only deployment reports: “No map presets configured. Please, add map presets in the configuration”. When either read-only catalog is populated, a notice appears below the preset buttons and above the list. The native MapViewer notice repeats: “Configuring map presets is not allowed. Modify the server configuration to allow access”; the static-only notice reads: “Using static configuration. Modify the configuration to update map presets”. Valid survivors from malformed server input remain usable, but editing is disabled until the YAML is repaired.

Native MapViewer deployments advertise a narrow, revision-guarded map-preset write capability when `allow-post-config` is enabled and the server catalog is valid. The list does not need to exist initially: the first successful mutation creates `erdblick.mapPresets` in the durable YAML. Add, availability toggles, and raw Apply send the complete list to registered-field `PATCH /config` using `If-Match`; conflicts refetch the authoritative catalog. While writable, a sticky warning states: “Changes to map presets are saved to the server configuration,” and the native host prints `ERDBLICK MAP PRESETS EDITING IS ENABLED` at startup. Static-only deployments, `allow-post-config: false` catalogs, and Python-launched Docker sessions are read-only because the latter mounts a disposable transformed YAML copy. Per-view selected map/layer presets remain ordinary browser state.

The bundled overview layer is documented in `docs/erdblick-backgrounds.md`.

Standalone Angular builds copy these assets below `/static-config`. MapViewer instead publishes its own flat `config/` directory at that route, so style and extension-module files are not compiled into the frontend JavaScript.

Packaged deployments can replace the runtime `static-config/` directory beside the `mapviewer` executable. For example, a Docker image can mount replacements at the corresponding packaged paths:

```bash
docker run --rm -it -p 8089:8089 --name erdblick \
  -v $HOME/custom-config.json:/srv/mapviewer/static-config/config.json:ro \
  -v $HOME/custom-styles:/srv/mapviewer/static-config/styles:ro \
  erdblick:latest
```

Adapt the target paths to match the layout used by your own packaging.

If the hosting backend supplies `/config.erdblick`, prefer that for deployment-specific defaults that should vary by backend instance. Keep `config/config.json` for defaults that should travel with the erdblick deployment. Server-supplied paths use the same route assumptions as `config.json`; erdblick does not create new static routes for styles, modules, background assets, or legal-term documents by itself.

### MapViewer source-style editing

When a locally built `mapviewer` can still access the `config/` directory from which it was compiled, it serves that directory directly at `/static-config`. The server advertises this development mode in the `erdblickRuntime` field of `/config`, mounts `/static-config/styles` as writable, and prints a prominent startup warning. The erdblick frontend shows the same persistent warning and adds **Save to Source** to the style editor. That action overwrites the existing YAML file in `config/styles/`; it does not create arbitrary files or make other static-config assets writable.

The generated `config/config.json` remains a normal build artifact. Re-run CMake when `config.json.in` substitutions change. Editing or saving an existing YAML style requires neither a CMake step nor an Angular rebuild; reload or resynchronize the style in erdblick to read an external edit.

If the source directory is unavailable, MapViewer falls back to the filtered `static-config/` copy beside the executable. That mode is read-only and does not expose the source-save action.

## Serving styles and resources

Style entries that do not start with `http`, `bundle`, or `/` are resolved under `/static-config/styles/`. Root-relative paths are requested as written and must be exposed by the hosting backend. Imported styles (via the browser UI) always live in each user’s `localStorage`; clearing site data or using the reset actions in the Preferences and Styles dialogs removes them.

Backends may also provide an `additionalStyles` list in `/config.erdblick` to append deployment-specific style sheets after the base style list. Additional style URLs are loaded exactly like other browser resources: every URL must already be reachable through the web server. Erdblick itself does not expand wildcards, scan directories, mount host paths, or resolve relative filesystem paths against a backend YAML file. If a host application such as MapViewer accepts relative or absolute filesystem paths in its own YAML config, that application resolves them and publishes browser-reachable URLs before erdblick reads `/config.erdblick`.

Coordinate legal terms follow the same browser-resource rule. Configure `coordinates-legal-terms` with a URL whose response is either `{"legal-terms": "legal text"}` or equivalent YAML. Erdblick renders the value as plain text. If the document is missing, unreadable, or does not contain the required string, coordinate display remains disabled. Hosting products such as MapViewer may mount a local document and rewrite the configured filesystem path to a public URL.

Layer presets travel with their owning style sheet; there is no separately served preset document. Map presets are inline `mapPresets` configuration data and likewise are never resolved as browser-resource URLs. See `docs/erdblick-stylesystem.md` for the embedded layer-preset syntax and the configuration section above for map-level compositions.

Additional styles are loaded after base styles. If an additional style has the same YAML `name:` as a base style, the additional style is active and the Styles dialog marks it with an **Additional** tag. A locally modified additional style takes precedence over its original additional style, which takes precedence over the base style. For colliding base/additional styles, the **Additional** tag opens a read-only comparison against the base style.

Packaging-specific conveniences, such as MapViewer's `/custom-styles` mounts, native-host local path resolution, runtime static mount registration, and directory wildcard expansion, are implemented by the hosting application before erdblick sees the config.

Background-layer URLs follow normal browser semantics. Relative and root-relative paths such as `bundle/images/backgrounds/world-overview/{z}/{x}/{y}.jpg` or `/imagery/ortho/{z}/{x}/{y}.jpg` work immediately when your web server exposes those paths. Raw server filesystem paths are not supported in `config.json`; publish them through static aliases or reverse-proxy routes instead.

For a background that requires authentication, configure `headers` on its entry.
Erdblick sends them with XYZ tile requests and with both WMS requests. If the
service is on another origin, its CORS policy must allow the viewer's origin
and the configured headers.

Select a WMS background in a **2D** view. Erdblick requests the service
description (`GetCapabilities`) and map images (`GetMap`) for the configured
layers, version and coordinate system. Switching to **3D** hides the imagery.
Switching back to **2D** shows the selected background again. WMS backgrounds
are marked **experimental** in the layer picker.

## Browser and platform notes

A few practical browser and platform choices can make erdblick feel noticeably smoother and more reliable:

- Chromium-based browsers usually offer the highest WebGL throughput. Firefox and Safari work but may require higher tile limits to reach the same detail levels.
- Enable GPU acceleration in the browser to keep deck.gl responsive.
- Always serve the bundle through HTTP. Opening `index.html` directly from the filesystem fails because the UI fetches `/static-config/config.json` via XHR.
- In air-gapped deployments, host erdblick and the mapget backend on the same LAN and point `config.json` to internal URLs for external resources so the UI avoids external lookups.
