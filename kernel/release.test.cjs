'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createGzip } = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { applicationFiles, buildFiles } = require('../build.cjs');
const { version } = require('../package.json');
const { required, checkSources, verifyIdentity } = require('./build.cjs');
const { archives } = require('./sources.cjs');
const { imageName } = require('./prepare.cjs');
const { openKernel, resourceManifest, compactKernel } = require('../compact-kernel.cjs');
const { checkPrepared, checkCompact } = require('../prepare-resources.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('offline build rejects missing or mismatched inputs and incomplete identities', () => {
  checkSources(required, archives);
  for (const name of required) assert.throws(() => checkSources(required.filter(n => n !== name), archives), /缺少离线/);
  for (const name of Object.keys(archives)) assert.throws(() => checkSources(required, { ...archives, [name]: hash('') }), /摘要不符/);
  assert.throws(() => verifyIdentity({}), /源码提交/);
  const lock = require('./sources.lock.json');
  const commits = Object.fromEntries(Object.entries(lock).map(([name, item]) => [name, item.commit]));
  assert.throws(() => verifyIdentity({ revision: commits.document, commits }, {}), /内核输出无效/);
  assert.throws(() => checkPrepared('other/office.asar'), /本次构建/);
  assert.throws(() => imageName('latest'), /工具镜像/);
  assert.equal(imageName('sha256:' + hash('tool')), 'vaultoffice-toolchain:' + hash('tool'));
  for (const image of require('./dependencies/images.lock.json')) assert.match(image, /@sha256:[a-f0-9]{64}$/);
  for (const row of fs.readFileSync(path.join(__dirname, 'dependencies/repos.lock'), 'utf8').trim().split('\n')) {
    assert.match(row, /^(github\.com|bitbucket\.org)\/[\w.-]+\/[\w.-]+ [a-f0-9]{40}(?: [\w.-]+)?$/);
  }
});

test('offline image tools stay in the toolchain and out of the JS source cache', () => {
  const read = name => fs.readFileSync(path.join(__dirname, 'patches', name), 'utf8');
  const dependencies = read('Dockerfile.dependencies');
  assert.match(dependencies, /js-cache\.tar\.gz npm pnpm policy\/pnpm\/lockfile-verified\.jsonl$/m);
  assert.match(dependencies, /cd \/src\/document && XDG_CACHE_HOME=\/cache\/policy pnpm install/);
  assert.match(read('compile.sh'), /XDG_CACHE_HOME=\/cache\/policy pnpm install --offline/);
  assert.doesNotMatch(dependencies, /\/cache\/bin/);
  assert.match(read('compile.sh'), /install -D -m 755 "\/usr\/bin\/\$name"/);
  assert.match(read('Dockerfile.tools'), /optipng libjpeg-turbo-progs gifsicle/);
});

test('the offline SDK build preserves cross-bundle property names', () => {
  const script = fs.readFileSync(path.join(__dirname, 'patches/compile.sh'), 'utf8');
  assert.match(script, /^node node_modules\/grunt\/bin\/grunt --level=SIMPLE .*compile-word compile-cell compile-slide/m);
  for (const name of ['copyOutEnabled', 'DocInfo', 'getFormulasInfo']) assert.ok(script.includes("grep -Fq '" + name + "'"));
});

test('compaction preserves logical content hashes and detects a changed resource', async t => {
  const out = path.join(__dirname, '../out');
  fs.mkdirSync(out, { recursive: true });
  const dir = fs.mkdtempSync(path.join(out, 'compact-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'public'), archive = path.join(dir, 'office.asar'), compact = path.join(dir, 'compact.asar');
  fs.mkdirSync(src);
  const data = 'text'.repeat(6000);
  fs.writeFileSync(path.join(src, 'editor.html'), data);
  fs.writeFileSync(path.join(src, 'index.html'), 'site');
  await require('@electron/asar').createPackage(src, archive);
  assert.deepEqual(resourceManifest(openKernel(archive)), { 'editor.html': hash(data), 'index.html': hash('site') });
  await compactKernel(archive, compact);
  const result = openKernel(compact);
  assert.equal(result.entries.get('editor.html'), 'editor.html.vault-br');
  assert.deepEqual(resourceManifest(result), { 'editor.html': hash(data) });
  assert.throws(() => checkCompact(compact, { prepared: { 'editor.html': hash('tampered') } }), /压缩回读/);
});

test('isolated synthetic source package round trip and negative checks', async t => {
  const out = path.join(__dirname, '../out');
  fs.mkdirSync(out, { recursive: true });
  const dir = fs.mkdtempSync(path.join(out, 'archive-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {};
  for (const name of [...applicationFiles, ...buildFiles, ...required]) {
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const data = required.includes(name) ? Buffer.from('synthetic test\n') : fs.readFileSync(path.join(__dirname, '..', name));
    fs.writeFileSync(dest, data);
    files[name] = hash(data);
  }
  const lock = structuredClone(require('./sources.lock.json'));
  for (const source of Object.values(lock)) source.archiveSha256 = hash('synthetic test\n');
  const lockFile = 'kernel/sources.lock.json';
  fs.writeFileSync(path.join(dir, lockFile), JSON.stringify(lock));
  files[lockFile] = hash(JSON.stringify(lock));
  const pack = require(path.join(dir, 'pack-source.js'));
  const { verifyRelease } = pack;
  const review = path.join(dir, 'kernel/release-files.json');
  const draft = pack.inventory();
  assert.deepEqual(draft, { version, files, missing: [] });
  fs.unlinkSync(path.join(dir, 'kernel/patches/editor.patch'));
  assert.deepEqual(pack.inventory().missing, ['kernel/patches/editor.patch']);
  fs.writeFileSync(path.join(dir, 'kernel/patches/editor.patch'), 'synthetic test\n');
  await assert.rejects(pack.release(), /release-files/);
  for (const name of ['kernel/upstream/../test', 'kernel/upstream/X2T.tar.gz', 'electron/service/office/protocol.js', 'kernel/patches/a.key']) {
    fs.writeFileSync(review, JSON.stringify({ version, files: { ...files, [name]: hash('') } }));
    await assert.rejects(pack.release(), /归档条目/);
  }
  fs.writeFileSync(review, JSON.stringify({ version, files }));
  const first = await pack.release();
  const archive = first.destination;
  assert.equal((await verifyRelease(archive)).files, Object.keys(files).length);
  await assert.rejects(require('../pack-source.js').verifyRelease(archive), /上游源码摘要不符/);
  const report = JSON.parse(execFileSync(process.execPath, [path.join(dir, 'pack-source.js'), '--verify-release', archive]));
  assert.deepEqual(report, { version, files: Object.keys(files).length, sha256: first.sha256 });
  for (const suffix of ['', '.files.json', '.sha256']) fs.unlinkSync(archive + suffix);
  assert.equal((await pack.release()).sha256, first.sha256);
  fs.writeFileSync(archive + '.files.json', JSON.stringify({ version, files: { ...files, 'LICENSE': hash('wrong') } }));
  await assert.rejects(verifyRelease(archive), /摘要不符/);
  fs.writeFileSync(archive + '.files.json', JSON.stringify({ version, files }));
  fs.writeFileSync(archive + '.sha256', hash('wrong'));
  await assert.rejects(verifyRelease(archive), /源码包摘要不符/);

  for (const type of ['link', 'symlink', 'duplicate', 'traversal']) {
    const tar = require('tar-stream').pack();
    const written = pipeline(tar, createGzip(), fs.createWriteStream(archive));
    const header = { name: '.gitattributes', mode: 0o644, mtime: new Date(0) };
    if (type === 'duplicate') {
      for (let i = 0; i < 2; i++) tar.entry({ ...header }, fs.readFileSync(path.join(dir, header.name)));
    } else if (type === 'traversal') {
      tar.entry({ ...header, name: '../.gitattributes' }, Buffer.from('data'));
    } else {
      tar.entry({ ...header, type, linkname: 'other' }).end();
    }
    tar.finalize();
    await written;
    fs.writeFileSync(archive + '.sha256', hash(fs.readFileSync(archive)));
    await assert.rejects(verifyRelease(archive), /路径、顺序或属性/);
  }
});

test('Cargo lock and third-party notices cover the same crate versions', () => {
  const lock = fs.readFileSync(path.join(__dirname, '../src-tauri/Cargo.lock'), 'utf8');
  const notices = fs.readFileSync(path.join(__dirname, '../THIRD-PARTY.md'), 'utf8');
  const versions = Array.from(lock.matchAll(/^name = "([^"]+)"\r?\nversion = "([^"]+)"\r?\nsource = "registry\+/gm), ([, n, v]) => n + '@' + v);
  const rows = Array.from(notices.matchAll(/^\| ([\w-]+) \| (\d+[^ ]*) \| [^|]+ \|/gm), ([, n, v]) => n + '@' + v);
  assert.ok(versions.includes('roxmltree@0.21.1'));
  assert.deepEqual(rows.sort(), versions.sort());
});
