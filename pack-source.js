'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = __dirname;
const { applicationFiles, buildFiles } = require('./build.cjs');

function pack(destination) {
  const files = [...applicationFiles, ...buildFiles].sort();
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

if (require.main === module) {
  const dest = process.argv[2] || path.join(root, 'out', 'vault-office-sources.tar');
  console.log(JSON.stringify(pack(dest)));
}

module.exports = { pack };
