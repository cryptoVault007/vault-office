'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { execFileSync } = require('node:child_process');
const sources = require('./sources.lock.json');
const { archives, fileHash } = require('./sources.cjs');
const { imageName } = require('./prepare.cjs');

const root = path.dirname(__dirname);
const dependencies = ['dependencies/toolchain.lock.json', 'dependencies/x2t-sources.tar.gz',
  'dependencies/js-cache.tar.gz', 'patches/editor.patch'].map(name => 'kernel/' + name);
const required = [...Object.keys(archives), ...dependencies, 'kernel/dependencies/inputs.lock.json'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8');

function checkSources(names, hashes) {
  const files = new Set(names);
  const missing = required.filter(name => !files.has(name));
  if (missing.length) throw Error('缺少离线内核构建输入 ' + missing.join(', '));
  for (const [name, hash] of Object.entries(archives)) {
    if (hashes && hashes[name] !== hash) throw Error('上游源码摘要不符 ' + name);
  }
}

function inputs() {
  const images = JSON.parse(read('dependencies/images.lock.json'));
  if (!Array.isArray(images) || images.length !== 2 || !images.every(image => /^[\w./:-]+@sha256:[a-f0-9]{64}$/.test(image))) {
    throw Error('构建工具镜像必须锁定到内容摘要');
  }
  const lock = JSON.parse(read('dependencies/inputs.lock.json'));
  for (const name of dependencies) {
    if (!/^[a-f0-9]{64}$/.test(lock[name])) throw Error('缺少依赖摘要 ' + name);
  }
  const scripts = ['build.cjs', 'sources.cjs', 'sources.lock.json', 'patches/Dockerfile.offline', 'patches/compile.sh',
    'dependencies/images.lock.json', 'dependencies/repos.lock', 'prepare.cjs', 'patches/Dockerfile.tools', 'patches/Dockerfile.dependencies'];
  const files = { ...archives, ...Object.fromEntries(dependencies.map(n => [n, lock[n]])) };
  for (const name of scripts) files['kernel/' + name] = sha(read(name));
  for (const name of ['dependencies/toolchain.lock.json', 'patches/editor.patch']) {
    if (files['kernel/' + name] !== sha(read(name))) throw Error('镜像清单或源码补丁摘要不符 ' + name);
  }
  const { id } = JSON.parse(read('dependencies/toolchain.lock.json'));
  return { image: imageName(id), id, files };
}

const programs = [
  'editor.html', 'NOTICE', 'LICENSE', 'web-apps/apps/api/documents/api.js',
  ...['document', 'spreadsheet', 'presentation', 'pdf'].flatMap(app =>
    ['index.html', 'app.js'].map(file => 'web-apps/apps/' + app + 'editor/main/' + file)),
  ...['word', 'cell', 'slide'].flatMap(app => ['sdk-all-min.js', 'sdk-all.js'].map(file => 'sdkjs/' + app + '/' + file)),
  ...['common/libfont/engine/fonts', 'common/hash/hash/engine', 'common/spell/spell/spell',
    'common/zlib/engine/zlib', 'pdf/src/engine/drawingfile'].flatMap(file => ['.js', '.wasm'].map(ext => 'sdkjs/' + file + ext)),
  ...['x2t.js', 'x2t.wasm.br', 'x2t.worker.js', 'x2t_helper.js'].map(file => 'sdkjs/common/wasm/x2t/' + file)
];

function verifyIdentity(identity, files) {
  if (identity.revision !== sources.document.commit ||
      Object.entries(sources).some(([name, { commit }]) => identity.commits?.[name] !== commit)) {
    throw Error('内核产物的源码提交与 sources.lock.json 不符');
  }
  for (const name of programs) {
    if (!/^[a-f0-9]{64}$/.test(files[name]) || files[name] === sha('')) throw Error('内核输出无效 ' + name);
  }
  if (files['sdkjs/common/wasm/x2t/x2t.js'] === 'c6abc06f17947cade616ad534ac8ad4fe37f45794e02adae14db728bbc509618') {
    throw Error('不能复用旧版预编译转换器');
  }
  const output = Object.fromEntries(Object.keys(files).sort().filter(n => n !== 'build-identity.json').map(n => [n, files[n]]));
  if (identity.outputSha256 !== sha(JSON.stringify(output)) || identity.inputsSha256 !== sha(JSON.stringify(inputs()))) {
    throw Error('内核输入或产物清单不符');
  }
}

// Preserve the pinned upstream per-library qmake instructions, excluding its
// online fetch, unrelated test-server image and mutable BuildKit cache mounts.
function dockerfile(original) {
  function between(start, end) {
    const i = original.indexOf(start), j = original.indexOf(end, i);
    if (i < 0 || j <= i) throw Error('x2t 构建段缺失 ' + start);
    return original.slice(i, j);
  }
  const build = [
    between('FROM base AS openssl', 'RUN git clone'),
    'COPY --from=inputs /deps/openssl /core/Common/3dParty/openssl/openssl\n',
    between('WORKDIR /core/Common/3dParty/openssl/openssl', 'RUN git clone https://github.com/boostorg'),
    'COPY --from=inputs /deps/boost /boost\nWORKDIR /boost\n',
    between('RUN . /emsdk/emsdk_env.sh \\\n && CXXFLAGS=', 'FROM base AS fb2file'),
    between('FROM base AS htmlfile2', 'FROM base AS log-symbols'),
    between('FROM base AS build\n', 'RUN mkdir /test')
  ].join('\n').replace(/^COPY (?!--from=)/gm, 'COPY --from=inputs /src/x2t/')
    .replace(/^COPY --from=(?:apple3rdparty|md|html|heif|harfbuzz|hyphen|brotli) /gm, 'COPY --from=thirdparty ')
    .replace(/^RUN --mount=.*\\\n\s*/gm, 'RUN ');
  if (/git clone|--mount=|https?:\/\/|npm install|wget /i.test(build)) throw Error('x2t 编译段仍存在外部输入');
  const recipe = read('patches/Dockerfile.offline').replace('# X2T_BUILD', () => build);
  const stages = new Set(Array.from(recipe.matchAll(/^FROM \S+ AS (\S+)/gm), m => m[1]));
  for (const [, source] of recipe.matchAll(/^COPY --from=(\S+)/gm)) {
    if (!stages.has(source)) throw Error('构建阶段缺失或引用外部镜像 ' + source);
  }
  return recipe;
}

function buildOffline() {
  checkSources(required.filter(name => fs.existsSync(path.join(root, name))));
  const input = inputs();
  for (const [name, digest] of Object.entries(input.files)) {
    const file = path.join(root, name);
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file || fileHash(file) !== digest) throw Error('离线输入摘要不符 ' + name);
  }
  const original = execFileSync('tar', ['-xOzf', 'upstream/x2t.tar.gz', 'onlyoffice-x2t-wasm-' + sources.x2t.commit + '/Dockerfile'],
    { cwd: __dirname, encoding: 'utf8' });
  const recipe = dockerfile(original);
  const dest = path.join(root, 'out/kernel/public');
  if (fs.existsSync(dest)) throw Error('请在无历史内核输出的干净源码目录构建');
  const actual = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', input.image], { encoding: 'utf8' });
  if (actual.trim() !== input.id) throw Error('工具镜像已变化');
  execFileSync('docker', ['buildx', 'build', '--builder', 'default', '--network=none', '--pull=false', '--no-cache',
    '--build-arg', 'TOOLCHAIN=' + input.image, '--build-arg', 'BUILD_REVISION=' + sources.document.commit,
    '--file', '-', '--output', 'type=local,dest=../out/kernel/public', '.'],
    { cwd: __dirname, input: recipe, stdio: ['pipe', 'inherit', 'inherit'] });
  const file = path.join(dest, 'build-identity.json');
  const converter = gunzipSync(fs.readFileSync(path.join(dest, 'sdkjs/common/wasm/x2t/x2t.wasm.br')), { maxOutputLength: 128 * 1024 ** 2 });
  if (!WebAssembly.validate(converter) || sha(converter) === '7db02f5c74976a82c3fe630c371a163d5df669a6c84fddc553f03e76f67d3dd2') {
    throw Error('无效的 WASM 或复用旧版预编译转换器');
  }
  const identity = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (identity.revision !== sources.document.commit) throw Error('页面版本错误');
  const entries = fs.readdirSync(dest, { recursive: true }).sort();
  const files = {};
  for (const name of entries) {
    const target = path.join(dest, name), stat = fs.lstatSync(target);
    if (stat.isDirectory() || target === file) continue;
    if (!stat.isFile()) throw Error('内核含非常规文件 ' + name);
    files[name] = fileHash(target);
  }
  identity.commits = Object.fromEntries(Object.entries(sources).map(([n, s]) => [n, s.commit]));
  identity.inputsSha256 = sha(JSON.stringify(input));
  identity.outputSha256 = sha(JSON.stringify(files));
  verifyIdentity(identity, files);
  fs.writeFileSync(file, JSON.stringify(identity, null, 2) + '\n');
  files['build-identity.json'] = fileHash(file);
  fs.writeFileSync(path.join(dest, '../public.json'), JSON.stringify(files, null, 2) + '\n');
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== '--offline') throw Error('仅支持 node kernel/build.cjs --offline');
  buildOffline();
}
module.exports = { checkSources, required, dependencies, verifyIdentity, dockerfile };
