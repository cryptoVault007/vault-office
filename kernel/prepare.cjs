'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fileHash } = require('./sources.cjs');
const images = require('./dependencies/images.lock.json');

function imageName(id) {
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw Error('工具镜像身份无效');
  return 'vaultoffice-toolchain:' + id.slice(7);
}

function prepare() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('请在 Linux x64 运行 Docker 准备命令');
  process.chdir(__dirname);
  execFileSync(process.execPath, ['sources.cjs', '--fetch'], { stdio: 'inherit' });
  const run = (...args) => execFileSync('docker', args, { stdio: 'inherit' });
  for (const image of images) run('pull', '--platform', 'linux/amd64', image);
  const output = '../out/kernel';
  fs.mkdirSync(output, { recursive: true });
  const build = ['buildx', 'build', '--builder', 'default', '--platform', 'linux/amd64'];
  run(...build, '--file', 'patches/Dockerfile.tools', '--load', '--iidfile', output + '/toolchain.id',
    '--build-arg', 'UBUNTU=' + images[0], '--build-arg', 'NODE=' + images[1], '.');
  const id = fs.readFileSync(output + '/toolchain.id', 'utf8').trim(), tag = imageName(id);
  run('image', 'tag', id, tag);
  fs.writeFileSync('dependencies/toolchain.lock.json', JSON.stringify({ id }) + '\n');
  run(...build, '--file', 'patches/Dockerfile.dependencies', '--build-arg', 'TOOLCHAIN=' + tag,
    '--output', 'type=local,dest=dependencies', '.');
  console.log('依赖已准备。请审查两个归档，并在转移到另一台机器时保存工具镜像。');
  console.log('docker save -o out/kernel/toolchain.tar ' + tag);
}

function lock() {
  const { dependencies } = require('./build.cjs');
  const root = path.dirname(__dirname);
  const files = {};
  for (const name of dependencies) {
    const file = path.join(root, name);
    if (!fs.lstatSync(file).isFile() || !fs.statSync(file).size) throw Error('依赖为空或无效 ' + name);
    files[name] = fileHash(file);
  }
  fs.writeFileSync(path.join(__dirname, 'dependencies/inputs.lock.json'), JSON.stringify(files, null, 2) + '\n', { flag: 'wx' });
}

if (require.main === module) {
  if (process.argv[2] === '--prepare' && process.argv.length === 3) prepare();
  else if (process.argv[2] === '--lock' && process.argv.length === 3) lock();
  else throw Error('请指定 --prepare 或 --lock');
}
module.exports = { imageName };
