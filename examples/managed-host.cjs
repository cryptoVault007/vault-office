'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { attach, sendFile, ManagedSaves, validId, interruptedClose } = require('../protocol.cjs');
const { openLocalFile } = require('../local-file.cjs');

async function run(exe) {
  if (process.argv.length !== 3 || !['VaultOffice.exe','VaultOffice','vault-office'].includes(path.basename(exe || ''))) {
    throw Error('用法：node examples/managed-host.cjs <自行构建的 VaultOffice.exe 路径>');
  }
  const executable = fs.realpathSync(exe);
  const resources = path.resolve(path.dirname(executable), process.platform === 'darwin' ? '../Resources' : 'resources');
  const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const digests = { exe: hash(executable), component: hash(path.join(resources,'component.json')), kernel: hash(path.join(resources,'office.asar')) };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-office-example-'));
  const target = path.join(work, 'sample.docx'), profile = path.join(work, 'profile');
  fs.mkdirSync(profile);
  fs.copyFileSync(path.join(__dirname, 'sample.docx'), target, fs.constants.COPYFILE_EXCL);
  const file = await openLocalFile(target);
  const env = { ...process.env, TMPDIR: profile, TEMP: profile, TMP: profile };
  const child = spawn(executable, ['--managed'], {
    cwd: profile, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
  });
  const challenge = randomUUID(), document = randomUUID();
  let lastReply = Date.now(), ready = false, active = true, closed = false;
  let clipboard;
  const saves = new ManagedSaves();
  const doc = { id: document, version: randomUUID(), generation: 0, routes: {
    check() { if (!active) throw Error('本次示例已关闭'); }, save: bytes => file.save(bytes)
  } };
  const caps = ['chunk', 'save', 'readonly-pdf', 'freeze', 'focus', 'revoke', 'activity', 'private-clipboard', 'save-receipts'];
  const wire = attach(child, receive, error => {
    if (active && !closed) {
      console.error(error?.message || '编辑器连接意外结束');
      process.exitCode = 1;
      stop();
    }
  });
  const pulse = setInterval(() => {
    if (Date.now() - lastReply > 15000) { console.error('编辑器心跳超时'); process.exitCode = 1; stop(); }
    else if (ready) wire.send('PING').catch(stop);
  }, 2000);
  function stop() {
    if (!active) return;
    active = false; clipboard = null; saves.clear();
    clearInterval(pulse);
    if (child.stdin.writable) void wire.send('REVOKE').catch(() => {});
    const timer = setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill(); }, 1000);
    timer.unref();
  }
  async function receive({ meta: m, bytes }) {
    if (!active) return;
    if (!ready) {
      if (m.type !== 'READY' || m.kernelSha256 !== digests.kernel || m.challenge !== challenge || m.pid !== child.pid || m.version !== 2 || !m.packaged ||
          !Array.isArray(m.caps) || !caps.every(cap => m.caps.includes(cap))) throw Error('握手未通过');
      ready = true;
      return sendFile(wire, 'OPEN', { id: document, version: doc.version, fileName: 'sample.docx', readonly: false }, await file.read(), () => active);
    }
    if (m.type === 'PONG') { lastReply = Date.now(); return; }
    if (m.type === 'OPENED' && m.id === document && !m.readonly) { console.log('编辑器已打开合成样本。关闭窗口结束，Ctrl+C 撤权。'); return; }
    if (m.type === 'OPEN_FAILED') throw Error('编辑器未能打开样本');
    if (m.type === 'STATE' || m.type === 'ACTIVITY') return;
    if (m.type === 'CHECK_ACCESS') {
      if (!validId(m.id) || m.document !== document) throw Error('文档绑定不符');
      let allowed = ['focus', 'external', 'write'].includes(m.operation);
      if (['peek', 'read', 'local'].includes(m.operation)) allowed = !!clipboard && m.source === clipboard.source && Date.now() < clipboard.until;
      if (m.operation === 'write') clipboard = { source: randomUUID(), until: Date.now() + 120000 };
      return wire.send('ACCESS_RESULT', { id: m.id, allowed, ...(m.operation === 'write' ? clipboard : {}) });
    }
    if (m.type === 'SAVE') { saves.begin(m, m.document === document ? doc : null, 1); return; }
    if (m.type === 'CHUNK') { saves.chunk(m, bytes); return; }
    if (m.type === 'END') {
      const { type, ...fields } = await saves.end(m.id, owner => active && owner === doc);
      if (active) await wire.send(type, fields);
      return;
    }
    if (m.type === 'CLOSED' && m.document === document) {
      if (interruptedClose(m)) throw Error('编辑窗口意外关闭，请核对最近保存的样本。');
      closed = true; stop(); return;
    }
    throw Error('未预期的协议消息');
  }
  process.once('SIGINT', stop);
  child.once('error', error => { console.error(error.message); process.exitCode = 1; stop(); });
  child.once('close', code => {
    active = false;
    clearInterval(pulse); saves.clear(); process.off('SIGINT', stop);
    if (code !== 0 && !closed) process.exitCode = 1;
    console.log('隔离副本位于', target);
  });
  console.log('本次演示只使用新建的合成副本', target);
  await wire.send('PROFILE', { path: profile, digests });
  await wire.send('HELLO', { version: 2, challenge, caps });
}

run(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
