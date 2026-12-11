# npm tooling security patches

This temporary repack migrates Angular CLI's `pacote@21.5.1` archive consumer to
`tar@8.1.7`. The published pacote package still requires vulnerable tar 7.
Tar 8 changes extraction from a writable stream to a promise consuming an
iterable, and archive creation returns a web stream. A tar-only override would
break these callers. See the [tar migration guide](https://github.com/isaacs/node-tar#migration-from-version-7).

The application pins the archive as a development dependency. The `$pacote`
override reuses that root specification throughout the tree, making its relative
`file:` path resolve from the project root. Its package name and version remain
unchanged, while the local path and lockfile integrity identify the repack.
The original license is retained.

`node-gyp` uses the unmodified registry release `13.2.0`, which supports tar 8
and complete-download checksum verification. Its direct dependency and
`$node-gyp` override replace the older version requested by `@npmcli/run-script`.
No node-gyp archive or source patch is maintained here. The project requires
Node.js `^22.22.2 || ^24.15.0`, covering node-gyp's minimum versions within
Angular 21's supported Node lines. Node 24 is recommended.

## Patch scope

- `pacote-tar8.patch` bridges tar's web archive stream to Node streams and
  provides a Node stream iterator for extraction. A `PassThrough` forwards
  Minipass errors continuously, including between iterator reads. Extraction
  drains the entire download before resolving so checksum verification and
  cache writes cover bytes beyond the archive end marker. Existing file filters,
  retry logic, permissions and ignore-file handling remain in place.
- The repack's manifest pins `tar` to `8.1.7` and requires Node.js
  `^22.12.0 || >=24.0.0`; the project's newer Node requirement also covers
  the published node-gyp dependency. No install hooks or audit exclusions are added.

The other audit fixes are manifest overrides: `glob@14.0.9`,
`minimatch@11.0.12`, `hono@4.13.24`, and Angular build's `beasties@0.5.7`.
Beasties upgrades its selector dependencies to the patched `css-what@8.1.0`.
The toolchain suite exercises its integration through Angular's own critical
CSS processor, including CSP nonces.

## Reproduce and verify

From the erdblick root, with Python 3.12+ and `patch` installed:

```bash
python3 vendor/npm-tooling/repack.py
npm ci
npm run test:toolchain
npm audit
npm audit --omit=dev
```

The script downloads the exact registry archive, verifies its SHA-256,
applies the checked-in patch, and writes a deterministic archive. Repacking
unchanged inputs must match the checksums below and the committed lockfile.
After intentionally changing a patch, regenerate the lockfile integrity as
well, then verify a clean install. Do not edit installed `node_modules` as a fix.

The toolchain tests run automatically before `npm run lint`. They cover directory
packing, executable bins, manifests, complete cache reuse, checksum failures
after the tar end marker, remote downloads, missing/invalid archives, link
exclusion, ignore-file behavior, node-gyp header extraction and Angular CSS.
Also run the Angular unit suite and both frontend builds for dependency changes.

## Provenance

Registry source archive and its SHA-256:

| Source | SHA-256 |
| --- | --- |
| [pacote 21.5.1](https://registry.npmjs.org/pacote/-/pacote-21.5.1.tgz) | `d671739e5e4b8d1f1042fe3f337c0b471b01a9abd7bb9afb764305d919118612` |

Repacked archive:

```text
4b270f5156d8cd1c1b117e122d0fe9bdc4160d89c25a5e97082ed22ae53633d6  pacote-21.5.1-erdblick-tar8.tgz
```

## Removing the patches

Replace the pacote repack when Angular's dependency tree can consume a published
release using a patched tar version and supporting the project's Node.js range.
Remove its direct dependency and override together, then verify `npm ci`, both
audits and the toolchain tests against the published replacement. Adapt the
tests' package resolution if the packages are no longer hoisted. Remove the
node-gyp direct dependency and override when its parent dependencies select a
compatible release using patched tar. Remove the Beasties override when Angular
pins a compatible release using patched selector dependencies. Reassess the
remaining overrides during future upgrades.
