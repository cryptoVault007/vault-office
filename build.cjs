'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { version } = require('./package.json');
const { compactKernel } = require('./compact-kernel.cjs');

const targets = {
  win32: { x64: 'x86_64-pc-windows-msvc', ia32: 'i686-pc-windows-msvc' },
  linux: { x64: 'x86_64-unknown-linux-gnu', arm64: 'aarch64-unknown-linux-gnu' },
  darwin: { x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin' }
};
const notices = ['LICENSE','NOTICE','CHANGES.md','SOURCE.md','THIRD-PARTY.md'];
const applicationFiles = [
  ...notices,
  'src-tauri/src/proofing.m','src-tauri/src/proofing.rs','src-tauri/src/presenter.rs','office/paragraph.css','office/proofing.js',
  'src-tauri/src/macro_copy.rs','office/query-compat.js',
  'src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs','src-tauri/src/print_pdf.m','src-tauri/tauri.conf.json',
  ...['main','ui','pages','archive','file','sheet_defaults','sheet_tail','managed','wire','engine','windows','linux','integrity','word','presentation','office_zip','templates','recovery','workbook_parts'].map(n => 'src-tauri/src/' + n + '.rs'),
  ...['host.html','host.js','bridge.js','csv-worker.js','editor-controls.js','editor-validation.js','editor-clipboard.js','editor-dark.css','watermark.mjs','word-compat.js','presentation-compat.js','excel-compat.js','solver-compat.js','legacy-import.js'].map(n => 'office/' + n),
  'assets/icon.png','assets/icon.ico','assets/icon.icns'
];
const buildFiles = ['src-tauri/tauri.linux.conf.json','src-tauri/tauri.macos.conf.json','assets/unix-icon.png',
  ...['bridge','csv-worker','word-compat','excel-compat','solver-compat','presentation-compat','legacy-import','host-recovery','proofing'].map(n => 'office/' + n + '.test.cjs'),
  'ACCEPTANCE.md','build.cjs','compact-kernel.cjs','local-file.cjs','office/format.js','package.json','package-lock.json',
  'README.md','PROTOCOL.md','prepare-resources.cjs','pack-source.js','examples/managed-host.cjs','examples/sample.docx',
  'protocol.cjs','examples/protocol-v2.json','examples/protocol-v2.test.cjs',
  '.gitattributes','.gitignore','BUILD.md','kernel/build.cjs','kernel/sources.lock.json','kernel/release.test.cjs',
  'kernel/sources.cjs','kernel/patches/Dockerfile.offline','kernel/patches/compile.sh',
  'kernel/prepare.cjs','kernel/dependencies/images.lock.json','kernel/dependencies/repos.lock',
  'kernel/patches/Dockerfile.tools','kernel/patches/Dockerfile.dependencies',
  'notices/.gitattributes','notices/docs/font-licenses.md','notices/docs/changelogs/2026-08-22-font-licensing.md'];
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function sources(root = __dirname) {
  for (const name of notices) {
    if (!fs.readFileSync(path.join(root,name),'utf8').trim()) throw Error('编辑器声明为空：' + name);
  }
  return Object.fromEntries(applicationFiles.map(name => [name,hash(path.join(root,name))]));
}
function run(exe,args,cwd = __dirname) {
  const result = spawnSync(exe,args,{cwd,windowsHide:true,stdio:'inherit'});
  if (result.status !== 0) throw result.error || Error(exe + ' 退出 ' + (result.status ?? result.signal));
}
async function build({kernel,arch=process.arch,output=path.join(__dirname,'out'),sourceBuild=false}) {
  const platform = process.platform, triple = targets[platform]?.[arch];
  if (!triple) throw Error('不支持的本机构建目标 ' + platform + '/' + arch);
  const src = path.join(__dirname,'src-tauri');
  const sourceHashes = sources();
  const kernelPath = fs.realpathSync(kernel || path.join(__dirname,'resources/office.asar'));
  const receipt = sourceBuild && require('./prepare-resources.cjs').checkPrepared(kernelPath);
  run('cargo',['build','--release','--locked','--target',triple],src);
  const binary = path.join(path.resolve(src,process.env.CARGO_TARGET_DIR || 'target'),triple,'release',platform==='win32'?'vault-office.exe':'vault-office');
  fs.mkdirSync(output,{recursive:true});
  const dir = fs.mkdtempSync(path.resolve(output,'VaultOffice-' + (platform==='win32'?'':platform+'-') + arch + '-'));
  const app = platform==='darwin'?path.join(dir,'VaultOffice.app'):dir;
  const resourceDir = path.join(app, platform==='darwin'?'Contents/Resources':'resources');
  const exe = path.join(app,platform==='darwin'?'Contents/MacOS/VaultOffice':platform==='win32'?'VaultOffice.exe':'vault-office');
  fs.mkdirSync(path.dirname(exe),{recursive:true});
  fs.mkdirSync(resourceDir,{recursive:true});
  fs.copyFileSync(binary,exe);
  const installedKernel = path.join(resourceDir,'office.asar');
  console.error('正在压缩编辑器内核，这一步没有中间输出，完成后才会继续');
  await compactKernel(kernelPath,installedKernel);
  const kernelBuild = sourceBuild ? require('./prepare-resources.cjs').checkCompact(installedKernel,receipt) : {mode:'development'};
  fs.writeFileSync(path.join(resourceDir,'component.json'),JSON.stringify({name:'vault-office',runtime:'tauri2',protocol:2,protocolMin:2,protocolMax:2,
    version,arch,platform,sources:sourceHashes,kernelBuild,kernelSha256:hash(installedKernel),minWebView2Version:'109.0.1518.78'})+'\n');
  for (const name of notices) fs.copyFileSync(path.join(__dirname, name), path.join(resourceDir, name));
  if (platform==='darwin') {
    fs.copyFileSync(path.join(__dirname,'assets/icon.icns'),path.join(resourceDir,'VaultOffice.icns'));
    const plist = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
      '<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleIdentifier</key><string>org.vaultoffice.editor</string>' +
      '<key>CFBundleName</key><string>VaultOffice</string><key>CFBundleExecutable</key><string>VaultOffice</string>' +
      '<key>CFBundleIconFile</key><string>VaultOffice.icns</string><key>CFBundleVersion</key><string>'+version.split('-')[0]+'</string>' +
      '<key>CFBundleShortVersionString</key><string>'+version.split('-')[0]+'</string><key>CFBundleDocumentTypes</key><array>' +
      ['docx','xlsx','csv','pptx','pdf','doc','xls','ppt','xlsb','dotx','xltx','potx','ppsx','docm','xlsm','pptm']
        .map(ext => '<dict><key>CFBundleTypeName</key><string>'+ext+'</string><key>CFBundleTypeRole</key><string>'+
        (['docx','xlsx','csv','pptx'].includes(ext)?'Editor':'Viewer')+'</string><key>CFBundleTypeExtensions</key><array><string>'+ext+'</string></array></dict>').join('')+'</array></dict></plist>';
    fs.writeFileSync(path.join(app,'Contents/Info.plist'),plist);
    run('/usr/bin/codesign',['--force','--sign','-',app]);
    run('/usr/bin/codesign',['--verify','--strict',app]);
  }
  return {dir,exe,arch};
}
module.exports = {build,targets,applicationFiles,buildFiles,notices,sources};
if (require.main===module) {
  const [action,...args]=process.argv.slice(2);
  const [kernel,arch]=action==='start'?[]:args;
  const files=action==='start'?args:[];
  if (action !== 'start' && args.length > 2 && (args.length !== 3 || args[2] !== '--source-build')) throw Error('无效的内核构建参数');
  build({kernel,arch,sourceBuild:action !== 'start' && args[2] === '--source-build'}).then(({exe})=>{
    console.log(exe);
    if (action==='start') {const child=spawn(exe,files,{stdio:'inherit'});child.once('exit',code=>{process.exitCode=code??1;});}
  }).catch(error=>{console.error(error.message);process.exitCode=1;});
}
