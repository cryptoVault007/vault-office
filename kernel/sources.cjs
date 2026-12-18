'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const sources = require('./sources.lock.json');

const archives = Object.fromEntries(Object.entries(sources).map(([name, source]) =>
  ['kernel/upstream/' + name + '.tar.gz', source.archiveSha256]));

function fileHash(file) {
  const fd = fs.openSync(file, 'r');
  const sha = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let size;
    while ((size = fs.readSync(fd, buffer))) sha.update(buffer.subarray(0, size));
    return sha.digest('hex');
  } finally { fs.closeSync(fd); }
}

function fetch(dir, download) {
  if (download) fs.mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(sources)) {
    const file = path.join(dir, name + '.tar.gz');
    if (!fs.existsSync(file) && download) {
      const url = source.repository.replace('https://github.com/', 'https://codeload.github.com/') + '/tar.gz/' + source.commit;
      const tmp = file + '.' + process.pid;
      try {
        execFileSync('curl', ['-q', '--fail', '--show-error', '--silent', '--retry', '2', '--proto', '=https', '-o', tmp, url], { stdio: 'inherit' });
        if (fileHash(tmp) !== source.archiveSha256) throw Error('下载摘要错误 ' + name);
        fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
      } finally { fs.rmSync(tmp, { force: true }); }
    }
    if (!fs.lstatSync(file).isFile() || fileHash(file) !== source.archiveSha256) throw Error('固定源码摘要错误 ' + name);
    console.log(name, source.commit, source.archiveSha256);
  }
}

if (require.main === module) {
  const [mode, dir] = process.argv.slice(2);
  if (!['--fetch', '--verify'].includes(mode) || process.argv.length > 4) throw Error('请指定 --fetch 或 --verify');
  fetch(dir || path.join(__dirname, 'upstream'), mode === '--fetch');
}

module.exports = { archives, fileHash };
