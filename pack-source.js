'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip, createGzip } = require('node:zlib');

const root = __dirname;
const { applicationFiles, buildFiles } = require('./build.cjs');
const { version } = require('./package.json');
const ownedFiles = [...applicationFiles, ...buildFiles].sort();

function pack(destination) {
  const files = ownedFiles;
  const base = fs.realpathSync(root);
  for (const name of files) {
    const file = path.join(base, name);
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw Error('无效的源码文件：' + name);
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  execFileSync('tar', ['-cf', destination, '-C', base, ...files], { stdio: 'inherit', windowsHide: true });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(destination)).digest('hex');
  fs.writeFileSync(destination + '.sha256', sha256 + '\n');
  return { destination, sha256, files: files.length };
}

function checkedNames(manifest) {
  if (manifest.version !== version || !manifest.files || Array.isArray(manifest.files)) throw Error('源码清单版本不一致');
  const names = Object.keys(manifest.files).sort();
  const seen = new Set();
  for (const name of names) {
    const key = name.normalize('NFC').toLowerCase();
    if (seen.has(key) || name !== name.normalize('NFC') || /[\\:\x00-\x1f<>"|?*]/.test(name) ||
        name.split('/').some(n => !n || /[. ]$/.test(n) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) ||
        /(^|\/)(\.git|\.env|node_modules|target|out|electron)(\/|$)|\.(exe|dll|asar|jsc|pfx|p12|key|log|dmp)$/i.test(name) ||
        (!ownedFiles.includes(name) && !/^kernel\/(upstream|patches|dependencies)\//.test(name)) ||
        !/^[a-f0-9]{64}$/.test(manifest.files[name])) throw Error('归档条目未经核准或路径无效');
    seen.add(key);
  }
  for (const name of ownedFiles) if (!Object.hasOwn(manifest.files, name)) throw Error('缺少编辑器源码 ' + name);
  require('./kernel/build.cjs').checkSources(names, manifest.files);
  return names;
}

async function digest(stream) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyRelease(archive) {
  const manifest = JSON.parse(fs.readFileSync(archive + '.files.json', 'utf8'));
  const names = checkedNames(manifest);
  const hash = crypto.createHash('sha256');
  const measured = new Transform({ transform(chunk, encoding, next) { hash.update(chunk); next(null, chunk); } });
  const extract = require('tar-stream').extract();
  let count = 0;
  // Never write untrusted archive paths to the filesystem or run the packaged scripts.
  await pipeline(fs.createReadStream(archive), measured, createGunzip(), extract, async entries => {
    for await (const entry of entries) {
      const h = entry.header;
      if (h.name !== names[count++] || h.type !== 'file' || h.linkname || (h.pax && Object.keys(h.pax).some(k => k !== 'path')) ||
          h.uid !== 0 || h.gid !== 0 || h.mode !== 0o644 || h.mtime.getTime() !== 0) throw Error('源码包路径、顺序或属性不符');
      if (await digest(entry) !== manifest.files[h.name]) throw Error('源码文件摘要不符 ' + h.name);
    }
  });
  if (count !== names.length) throw Error('源码包缺少条目');
  const sha256 = hash.digest('hex');
  if (sha256 !== fs.readFileSync(archive + '.sha256', 'utf8').trim()) throw Error('源码包摘要不符');
  return { version, files: count, sha256 };
}

function inventory() {
  const { required } = require('./kernel/build.cjs');
  const { fileHash } = require('./kernel/sources.cjs');
  const files = {}, missing = [];
  const base = fs.realpathSync(root);
  for (const name of [...ownedFiles, ...required].sort()) {
    const file = path.join(base, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { missing.push(name); continue; }
    if (!stat.isFile() || fs.realpathSync(file) !== file) throw Error('无效的源码文件 ' + name);
    files[name] = fileHash(file);
  }
  if (!missing.length) checkedNames({ version, files });
  return { version, files, missing };
}

async function release() {
  const review = path.join(root, 'kernel/release-files.json');
  if (!fs.existsSync(review)) throw Error('缺少经过审核的 kernel/release-files.json，无法生成正式源码包');
  const manifest = JSON.parse(fs.readFileSync(review, 'utf8'));
  const names = checkedNames(manifest);
  const base = fs.realpathSync(root);
  const dir = path.join(base, 'out/release');
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, 'VaultOffice-' + version + '-source.tar.gz');
  const stage = fs.mkdtempSync(path.join(dir, 'verify-'));
  const output = path.join(stage, path.basename(archive));
  const tar = require('tar-stream').pack();
  const written = pipeline(tar, createGzip({ level: 9 }), fs.createWriteStream(output, { flags: 'wx' })).catch(error => error);
  const created = [];
  try {
    for (const name of names) {
      const file = path.join(base, name);
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || fs.realpathSync(file) !== file) throw Error('归档文件身份无效 ' + name);
      const entry = tar.entry({ name, size: info.size, mode: 0o644, mtime: new Date(0) });
      await pipeline(fs.createReadStream(file), entry);
    }
    tar.finalize();
    const error = await written;
    if (error) throw error;
    fs.writeFileSync(output + '.sha256', await digest(fs.createReadStream(output)) + '\n');
    fs.writeFileSync(output + '.files.json', JSON.stringify({ version, files: Object.fromEntries(names.map(n => [n, manifest.files[n]])) }, null, 2) + '\n');
    const report = await verifyRelease(output);
    for (const suffix of ['.files.json', '.sha256', '']) {
      fs.copyFileSync(output + suffix, archive + suffix, fs.constants.COPYFILE_EXCL);
      created.push(archive + suffix);
    }
    return { ...report, destination: archive };
  } catch (error) {
    for (const file of created) fs.rmSync(file, { force: true });
    throw error;
  } finally {
    tar.destroy();
    await written;
    for (const suffix of ['.files.json', '.sha256', '']) fs.rmSync(output + suffix, { force: true });
    fs.rmdirSync(stage);
  }
}

async function main([action, archive]) {
  if (action === '--inventory' && !archive) {
    const draft = inventory();
    const destination = path.join(root, 'out/release-inventory.json');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, JSON.stringify(draft, null, 2) + '\n');
    if (draft.missing.length) process.exitCode = 1;
    return { destination, files: Object.keys(draft.files).length, missing: draft.missing };
  }
  if (action === '--release' && !archive) return release();
  if (action === '--verify-release' && archive) return verifyRelease(archive);
  if (action?.startsWith('--') || archive) throw Error('无效的源码打包参数');
  return pack(action || path.join(root, 'out', 'vault-office-sources.tar'));
}

if (require.main === module) main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result)))
  .catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { pack, inventory, release, verifyRelease };
