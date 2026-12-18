'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const asar = require('@electron/asar');
const sync = require('node:fs');
const { openKernel, resourceManifest, websiteOnly } = require('./compact-kernel.cjs');
const { verifyIdentity } = require('./kernel/build.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const receiptFile = path.join(__dirname, 'out/kernel/prepared.json');

const revision = 'f671d5a4409056db6bba1e93620d1cd9c0726181';
// Select desktop UI assets from the pinned distribution. Document fonts, formula
// translations and proofing data have their own directories and stay intact.
const excludedPaths = [
  'sdkjs/visio', 'web-apps/apps/visioeditor', 'web-apps/apps/documenteditor/mobile',
  'web-apps/apps/spreadsheeteditor/mobile', 'web-apps/apps/presentationeditor/mobile',
  'web-apps/vendor/monaco/monaco-for-ie/min',
  'web-apps/vendor/monaco/monaco/monaco.d.ts', 'web-apps/vendor/monaco/monaco-for-ie/monaco.d.ts',
  'assets/de-CnnYtFoi.js', 'assets/es-CGCxoVG4.js', 'assets/ja-CQgFXENl.js', 'assets/ko-CtnEDWZC.js', 'assets/pt-KIzDcbDm.js',
  ...['documenteditor/forms', 'documenteditor/main', 'pdfeditor/main', 'presentationeditor/main', 'spreadsheeteditor/main']
    .flatMap(dir => ['app.js', 'code.js'].map(file => 'web-apps/apps/' + dir + '/ie/' + file)),
];
const exclusions = { paths: excludedPaths, interfaceLocales: ['en', 'zh', 'zh-tw'] };

function excludeResource(name, rules = exclusions) {
  if (rules.paths.some(file => name === file || name.startsWith(file + '/'))) return true;
  const locale = /^web-apps\/apps\/(?:documenteditor|spreadsheeteditor|presentationeditor|pdfeditor)\/(?:main|embed|forms)\/locale\/([^/]+)\.json$/.exec(name);
  return Boolean(locale && rules.interfaceLocales && !rules.interfaceLocales.includes(locale[1]));
}

const notices = {
  'docs/font-licenses.md': '796e51078f7eec56c62b17f99c3bb9f4afec21fa60ea85b3427eb9b525ca99b0',
  'docs/changelogs/2026-08-22-font-licensing.md': 'bdd44603a01ba22d19fc0fcefa29f4074df063d8109ad956c035f4eeb3b38684',
};

function verifyPrepared(kernel, receipt) {
  const archive = openKernel(kernel);
  const bytes = archive.read('build-identity.json');
  verifyIdentity(JSON.parse(bytes), receipt.public);
  if (hash(bytes) !== receipt.identitySha256 || receipt.inputSha256 !== hash(sync.readFileSync(kernel)) ||
      JSON.stringify(receipt.prepared) !== JSON.stringify(resourceManifest(archive))) throw Error('内核准备记录与归档不符');
  const expected = Object.fromEntries(Object.entries(receipt.public).filter(([name]) => !excludeResource(name)));
  Object.assign(expected, notices, { 'cryptovault-exclusions.json': hash(JSON.stringify(exclusions, null, 2) + '\n') });
  if (Object.keys(expected).length !== Object.keys(receipt.prepared).length ||
      Object.entries(expected).some(([name, digest]) => receipt.prepared[name] !== digest)) throw Error('裁剪前后资源不一致');
  return receipt;
}

function checkPrepared(kernel) {
  if (kernel !== path.join(__dirname, 'resources/office.asar') || sync.lstatSync(kernel).nlink !== 1) throw Error('必须使用本次构建的 office.asar');
  return verifyPrepared(kernel, JSON.parse(sync.readFileSync(receiptFile)));
}

function checkCompact(kernel, receipt) {
  const compact = resourceManifest(openKernel(kernel));
  const expected = Object.fromEntries(Object.entries(receipt.prepared).filter(([name]) => !websiteOnly(name)));
  if (JSON.stringify(compact) !== JSON.stringify(expected)) throw Error('内核压缩回读不一致');
  const resourceManifestSha256 = hash(JSON.stringify(compact));
  sync.writeFileSync(path.join(path.dirname(receiptFile), resourceManifestSha256 + '.json'), JSON.stringify(compact));
  return { mode: 'source', identitySha256: receipt.identitySha256, inputSha256: receipt.inputSha256, resourceManifestSha256 };
}

async function prepare(source, fromSource) {
  source = await fs.realpath(source);
  const bytes = await fs.readFile(path.join(source, 'build-identity.json'));
  const identity = JSON.parse(bytes);
  if (identity.revision !== revision) throw Error('上游资源版本不符');
  let files;
  if (fromSource) {
    if (source !== path.join(__dirname, 'out/kernel/public')) throw Error('正式资源仅接受离线内核输出');
    files = JSON.parse(await fs.readFile(path.join(source, '../public.json')));
    verifyIdentity(identity, files);
    if (files['build-identity.json'] !== hash(bytes)) throw Error('内核身份文件不符');
  }
  for (const name of ['editor.html', 'NOTICE', 'LICENSE', 'sdkjs', 'web-apps/apps/pdfeditor/main/index.html']) {
    await fs.access(path.join(source, name));
  }
  const resources = path.join(__dirname, 'resources');
  await fs.mkdir(resources, { recursive: true });
  const stage = await fs.mkdtemp(path.join(resources, 'prepare-'));
  try {
    const contents = path.join(stage, 'public');
    await fs.cp(source, contents, { recursive: true, filter: async file => {
      const name = path.relative(source, file).split(path.sep).join('/');
      if (excludeResource(name)) return false;
      const stat = await fs.lstat(file);
      if (!stat.isFile() && !stat.isDirectory()) throw Error('公开层包含不支持的文件类型');
      return true;
    } });
    for (const [name, sha256] of Object.entries(notices)) {
      const bytes = await fs.readFile(path.join(__dirname, 'notices', name));
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error('字体声明摘要不符');
      await fs.mkdir(path.dirname(path.join(contents, name)), { recursive: true });
      await fs.writeFile(path.join(contents, name), bytes);
    }
    await fs.writeFile(path.join(contents, 'cryptovault-exclusions.json'), JSON.stringify(exclusions, null, 2) + '\n');
    const archive = path.join(stage, 'office.asar');
    await asar.createPackage(contents, archive);
    if (fromSource) {
      const prepared = resourceManifest(openKernel(archive));
      const receipt = verifyPrepared(archive, { public: files, prepared, identitySha256: hash(bytes),
        inputSha256: hash(await fs.readFile(archive)) });
      await fs.writeFile(receiptFile, JSON.stringify(receipt, null, 2));
    }
    await fs.rename(archive, path.join(resources, 'office.asar'));
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

module.exports = { exclusions, excludeResource, checkPrepared, checkCompact };
if (require.main === module) {
  if (process.argv.length !== 3) throw Error('用法: node prepare-resources.cjs <公开层的 public 目录或 --source-build>');
  const fromSource = process.argv[2] === '--source-build';
  prepare(fromSource ? path.join(__dirname, 'out/kernel/public') : process.argv[2], fromSource)
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
