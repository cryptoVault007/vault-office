'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { finished } = require('node:stream/promises');
const { brotliCompress, brotliDecompressSync, constants } = require('node:zlib');
const compress = require('node:util').promisify(brotliCompress);
const asar = require('@electron/asar');

// Only the desktop host loads editor.html. The pinned public distribution also
// ships a multilingual website. Its routes are separate from the SDK locales.
const siteFiles = new Set(('_headers _redirects 404.html about.html ai-document-assistant.html changelog.html contact.html ' +
  'edit-documents-without-account.html embed-demo.html embed-document-editor.html help.html history.html index.html ' +
  'no-signup-document-editor.html offline-document-editor.html onlyoffice-online-free.html private-document-editor.html ' +
  'webmcp-document-editor.html home.css landing.css landing-prefetch.js history-recent.js open-local.js lang-switch.js ' +
  '.vite/manifest.json assets/history-DoS7u3RD.js assets/history-PHZFphmp.css ' +
  'sw.js sw-register.js robots.txt sitemap.xml llms.txt llms-full.txt').split(' '));
const websiteOnly = name => siteFiles.has(name) || name.startsWith('social/') ||
  /^web-apps\/vendor\/monaco\/monaco(?:-for-ie)?\/(?:README|CHANGELOG)\.md$/.test(name) ||
  /^(?:convert|open|help|de|es|ja|ko|pt|zh-CN)\/[^/].*\.html$/.test(name);
const suffix = '.vault-br', maxBytes = 64 * 1024 ** 2;

function openKernel(file) {
  asar.uncache(file);
  const entries = new Map();
  for (const entry of asar.listPackage(file)) {
    const physical = entry.slice(1).split(path.sep).join('/');
    if (physical.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) throw Error('无效的资源路径');
    const stat = asar.statFile(file, path.normalize(physical), false);
    if (stat.files) continue;
    const name = physical.endsWith(suffix) ? physical.slice(0, -suffix.length) : physical;
    if (entries.has(name) || stat.unpacked || stat.link) throw Error('资源重复或指向归档外部: ' + name);
    entries.set(name, physical);
  }
  function read(name) {
    const physical = entries.get(name);
    if (!physical) throw Error('缺少 Office 资源: ' + name);
    const bytes = asar.extractFile(file, path.normalize(physical));
    if (physical === name) return bytes;
    const size = bytes.readUInt32LE(0);
    if (!size || size > maxBytes) throw Error('压缩资源长度无效: ' + name);
    const plain = brotliDecompressSync(bytes.subarray(4), { maxOutputLength: size });
    if (plain.length !== size) throw Error('资源解压长度不符: ' + name);
    return plain;
  }
  return { entries, read };
}

function resourceManifest({ entries, read }) {
  return Object.fromEntries([...entries.keys()].sort().map(name =>
    [name, createHash('sha256').update(read(name)).digest('hex')]));
}

function extractKernel(file, dir) {
  const kernel = openKernel(file);
  for (const name of kernel.entries.keys()) {
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, kernel.read(name));
  }
}

async function compactKernel(source, destination) {
  const { entries } = openKernel(source);
  async function pack(name) {
    const physical = entries.get(name);
    const bytes = asar.extractFile(source, path.normalize(physical));
    let stored = bytes, target = physical;
    if (physical === name && bytes.length >= 16 * 1024 && bytes.length <= maxBytes &&
        (/^fonts\/\d+$/.test(name) || /\.(?:bin|css|m?js|json|html|svg|wasm|ttf|otf)$/i.test(name))) {
      const compressed = await compress(bytes, { params: {
        [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length
      } });
      if (compressed.length + 1024 < bytes.length) {
        const length = Buffer.alloc(4);
        length.writeUInt32LE(bytes.length);
        stored = Buffer.concat([length, compressed]);
        target += suffix;
      }
    }
    return { path: target, type: 'file', unpacked: false, stat: { size: stored.length, mode: 0o644 },
      streamGenerator: () => Readable.from([stored]) };
  }
  const names = [...entries.keys()].filter(name => !websiteOnly(name)).sort(), files = [];
  const concurrency = process.arch === 'ia32' ? 1 : 2;
  for (let i = 0; i < names.length; i += concurrency) {
    files.push(...await Promise.all(names.slice(i, i + concurrency).map(pack)));
  }
  await finished(await asar.createPackageFromStreams(destination, files));
}

module.exports = { compactKernel, openKernel, extractKernel, websiteOnly, resourceManifest };
