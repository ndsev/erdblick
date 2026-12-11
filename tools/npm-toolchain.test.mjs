/** Exercise security-patched archive consumers and Angular's critical CSS integration. */
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import path from "node:path";
import {test} from "node:test";
import {promisify} from "node:util";

const require = createRequire(import.meta.url);
const pacote = require("pacote");
const tar = createRequire(require.resolve("pacote/package.json"))("tar");
const run = promisify(execFile);

/** Give each test disposable files and a private package cache. */
async function fixture(t) {
    const root = await mkdtemp(path.join(tmpdir(), "erdblick-toolchain-"));
    t.after(() => rm(root, {recursive: true, force: true}));
    return {root, options: {cache: path.join(root, "cache"), ignoreScripts: true}};
}

/** Serve fixture bytes on a disposable loopback port. */
async function serve(t, handler) {
    const server = createServer(handler);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
    return `http://127.0.0.1:${server.address().port}`;
}

/** Build a small real package archive without consulting the registry. */
async function packageArchive(root, {link = false, padding = false} = {}) {
    const source = path.join(root, "package");
    await mkdir(source);
    await writeFile(path.join(source, "package.json"), JSON.stringify({name: "audit-fixture", version: "1.0.0"}));
    await writeFile(path.join(source, "index.js"), "module.exports = 42;\n");
    if (link) await symlink("../../outside", path.join(source, "link"));
    const archive = path.join(root, "fixture.tar");
    await tar.c({file: archive, cwd: root}, ["package"]);
    if (padding) await writeFile(archive, Buffer.concat([await readFile(archive), Buffer.alloc(256 * 1024)]));
    return archive;
}

test("pacote packs directories and preserves package files and executable bins", async t => {
    const {root, options} = await fixture(t);
    const source = path.join(root, "source");
    await mkdir(source);
    const manifest = {name: "audit-fixture", version: "1.0.0", bin: {audit: "cli.js"}, files: ["cli.js"]};
    await writeFile(path.join(source, "package.json"), JSON.stringify(manifest));
    await writeFile(path.join(source, "cli.js"), "#!/usr/bin/env node\nconsole.log('fixture');\n", {mode: 0o644});
    await writeFile(path.join(source, "excluded.txt"), "not packaged");
    // A package without dependencies needs no installed Arborist graph.
    const tree = {path: source, package: manifest, isProjectRoot: true, edgesOut: new Map()};
    const bytes = await pacote.tarball(source, {...options, tree});
    const archive = path.join(root, "packed.tgz");
    await writeFile(archive, bytes);
    const destination = path.join(root, "extracted");
    await pacote.extract(archive, destination, options);
    assert.match(await readFile(path.join(destination, "cli.js"), "utf8"), /fixture/);
    assert.equal(JSON.parse(await readFile(path.join(destination, "package.json"), "utf8")).name, manifest.name);
    await assert.rejects(stat(path.join(destination, "excluded.txt")), {code: "ENOENT"});
    if (process.platform !== "win32") assert.ok((await stat(path.join(destination, "cli.js"))).mode & 0o111);
});

test("pacote reads tarball manifests and completes integrity-checked cache reuse", async t => {
    const {root, options} = await fixture(t);
    const archive = await packageArchive(root, {padding: true});
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    assert.equal((await pacote.manifest(archive, {...options, integrity})).name, "audit-fixture");
    await pacote.extract(archive, path.join(root, "first"), {...options, integrity});
    await rm(archive);
    await pacote.extract(archive, path.join(root, "cached"), {...options, integrity, offline: true});
    assert.equal(await readFile(path.join(root, "cached/index.js"), "utf8"), "module.exports = 42;\n");
});

test("pacote rejects integrity mismatches even after the tar end marker", async t => {
    const {root, options} = await fixture(t);
    const archive = await packageArchive(root, {padding: true});
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    bytes[bytes.length - 1] = 1;
    await writeFile(archive, bytes);
    await assert.rejects(pacote.extract(archive, path.join(root, "bad"), {...options, integrity}), {code: "EINTEGRITY"});
});

test("pacote completes remote downloads and rejects late integrity failures", async t => {
    const {root, options} = await fixture(t);
    const archive = await packageArchive(root, {padding: true});
    const bytes = await readFile(archive);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const url = await serve(t, (request, response) => {
        response.write(bytes.subarray(0, bytes.length - 1));
        const tail = request.url === "/bad.tgz" ? Buffer.from([1]) : bytes.subarray(-1);
        setTimeout(() => response.end(tail), 20);
    });
    const result = await pacote.extract(url + "/good.tgz", path.join(root, "good"), {...options, integrity});
    assert.equal(result.integrity, integrity);
    assert.equal(await readFile(path.join(root, "good/index.js"), "utf8"), "module.exports = 42;\n");
    // Keep a separate cache so the successful download cannot satisfy this request.
    await assert.rejects(pacote.extract(url + "/bad.tgz", path.join(root, "bad"), {
        ...options, integrity, cache: path.join(root, "bad-cache"), fetchRetries: 0
    }), {code: "EINTEGRITY"});
});

test("pacote rejects missing and invalid archives", async t => {
    const {root, options} = await fixture(t);
    const archive = path.join(root, "invalid.tgz");
    await assert.rejects(pacote.extract(archive, path.join(root, "missing"), options), {code: "ENOENT"});
    await writeFile(archive, "not an archive");
    await assert.rejects(pacote.extract(archive, path.join(root, "invalid"), options), {code: "TAR_BAD_ARCHIVE"});
});

test("pacote preserves ignore-file renaming and npmignore precedence", async t => {
    const {root, options} = await fixture(t);
    const archive = await packageArchive(root);
    const source = path.join(root, "package");
    await writeFile(path.join(source, ".gitignore"), "git-only\n");
    await mkdir(path.join(source, "nested"));
    await writeFile(path.join(source, "nested/.gitignore"), "git\n");
    await writeFile(path.join(source, "nested/.npmignore"), "npm\n");
    await tar.c({file: archive, cwd: root}, ["package"]);
    const destination = path.join(root, "extracted");
    await pacote.extract(archive, destination, options);
    assert.equal(await readFile(path.join(destination, ".npmignore"), "utf8"), "git-only\n");
    assert.equal(await readFile(path.join(destination, "nested/.npmignore"), "utf8"), "npm\n");
    await assert.rejects(lstat(path.join(destination, ".gitignore")), {code: "ENOENT"});
});

test("pacote excludes archive symlinks", {skip: process.platform === "win32"}, async t => {
    const {root, options} = await fixture(t);
    const archive = await packageArchive(root, {link: true});
    const destination = path.join(root, "extracted");
    await pacote.extract(archive, destination, options);
    await assert.rejects(lstat(path.join(destination, "link")), {code: "ENOENT"});
    assert.equal(await readFile(path.join(destination, "index.js"), "utf8"), "module.exports = 42;\n");
});

/** Supply headers accepted by node-gyp's existing file filter. */
async function headersArchive(root) {
    const version = process.versions.node;
    const directory = "node-v" + version;
    const source = path.join(root, directory);
    await mkdir(path.join(source, "include/node"), {recursive: true});
    await writeFile(path.join(source, "include/node/node.h"), "/* fixture header */\n");
    await writeFile(path.join(source, "include/node/common.gypi"), "{}\n");
    await writeFile(path.join(source, "not-a-header.txt"), "excluded");
    const archive = path.join(root, directory + "-headers.tar.gz");
    await tar.c({file: archive, cwd: root, gzip: true}, [directory]);
    return {archive, version};
}

/** Run the installed CLI against only the requested disposable header cache. */
async function installHeaders(root, version, args) {
    const binary = path.join(path.dirname(require.resolve("node-gyp/package.json")), "bin/node-gyp.js");
    await run(process.execPath, [binary, "install", version, "--devdir", root, "--loglevel=error", ...args], {timeout: 20000});
}

test("node-gyp installs local header archives and filters other files", {skip: process.platform === "win32"}, async t => {
    const {root} = await fixture(t);
    const {archive, version} = await headersArchive(root);
    const destination = path.join(root, "local");
    await installHeaders(destination, version, ["--tarball", archive]);
    assert.match(await readFile(path.join(destination, version, "include/node/node.h"), "utf8"), /fixture header/);
    await assert.rejects(stat(path.join(destination, version, "not-a-header.txt")), {code: "ENOENT"});
});

test("node-gyp consumes complete downloads and rejects mismatched checksums", {skip: process.platform === "win32"}, async t => {
    const {root} = await fixture(t);
    const {archive, version} = await headersArchive(root);
    const bytes = Buffer.concat([await readFile(archive), Buffer.alloc(256 * 1024)]);
    const digest = createHash("sha256").update(bytes).digest("hex");
    let checksum = digest;
    const url = await serve(t, (request, response) => {
        if (request.url.endsWith("/SHASUMS256.txt")) {
            response.end(`${checksum}  node-v${version}-headers.tar.gz\n`);
        } else if (request.url.endsWith("-headers.tar.gz")) {
            response.write(bytes.subarray(0, bytes.length - 1));
            setTimeout(() => response.end(bytes.subarray(-1)), 20);
        } else {
            response.writeHead(404).end();
        }
    });
    await installHeaders(path.join(root, "download"), version, ["--dist-url", url]);
    assert.match(await readFile(path.join(root, "download", version, "include/node/node.h"), "utf8"), /fixture header/);
    checksum = "0".repeat(64);
    await assert.rejects(installHeaders(path.join(root, "mismatch"), version, ["--dist-url", url]), /not match remote/);
    await assert.rejects(stat(path.join(root, "mismatch", version)), {code: "ENOENT"});
});

test("Angular critical CSS retains matched rules and CSP nonces", async () => {
    const angular = path.dirname(require.resolve("@angular/build/package.json"));
    const {InlineCriticalCssProcessor} = require(path.join(angular, "src/utils/index-file/inline-critical-css.js"));
    for (const autoCsp of [false, true]) {
        const processor = new InlineCriticalCssProcessor({minify: true, autoCsp,
            readAsset: async () => ".used{color:red}.unused{color:blue}"});
        const result = await processor.process('<html><head><link rel="stylesheet" href="styles.css"></head>' +
            '<body><app-root ngCspNonce="test-nonce"><div class="used">Test</div></app-root></body></html>', {outputPath: tmpdir()});
        assert.deepEqual(result.errors, []);
        assert.ok(result.content.includes(".used{color:red}"));
        assert.ok(!result.content.includes(".unused{color:blue}"));
        assert.ok(result.content.includes('nonce="test-nonce"'));
    }
});
