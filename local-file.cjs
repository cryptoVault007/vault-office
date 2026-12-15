'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { validateOffice } = require('./office/format.js');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const changed = () => Error('原文件已被移动、替换或修改。请重新打开文件。');
const sameVersion = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);

function fileVersion(file) {
  // Windows path-based stat can report dev=0 while fstat reports the real volume.
  const fd = fs.openSync(file, 'r');
  try { return fs.fstatSync(fd, { bigint: true }); }
  finally { fs.closeSync(fd); }
}

async function openLocalFile(inputPath) {
  const selected = path.resolve(inputPath);
  const file = await fs.promises.realpath(selected);
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!['docx', 'xlsx', 'csv', 'pptx', 'pdf'].includes(ext)) throw Error('请选择 DOCX、XLSX、CSV、PPTX 或 PDF 文件。');
  let version = fileVersion(file);
  if (!version.isFile()) throw Error('请选择普通文件。');
  let readonly = ext === 'pdf' || version.nlink > 1n || (version.mode & 0o222n) === 0n;
  try { await fs.promises.access(file, fs.constants.W_OK); } catch { readonly = true; }
  let contentHash;
  async function read() {
    const handle = await fs.promises.open(file, 'r');
    try {
      if (!sameVersion(version, await handle.stat({ bigint: true }))) throw changed();
      const bytes = await handle.readFile();
      if (!sameVersion(version, await handle.stat({ bigint: true }))) throw changed();
      await validateOffice(bytes, ext);
      if (!readonly) contentHash = digest(bytes);
      return bytes;
    } finally { await handle.close(); }
  }

  let saving = false;
  async function save(bytes) {
    if (readonly) throw Error('当前文件只读。');
    if (!contentHash || saving) throw Error('文档尚未就绪或正在保存。');
    saving = true;
    const temp = path.join(path.dirname(file), '.vault-office-' + randomUUID() + '.tmp');
    let temporaryCreated = false;
    try {
      await validateOffice(bytes, ext);
      const handle = await fs.promises.open(temp, 'wx', 0o600);
      temporaryCreated = true;
      try {
        await handle.writeFile(bytes);
        await handle.chmod(Number(version.mode & 0o777n));
        await handle.sync();
      } finally { await handle.close(); }
      const nextHash = digest(bytes);
      // Recheck the selected path, file identity and original bytes immediately before atomic replacement.
      if (fs.realpathSync(selected) !== file || !sameVersion(version, fileVersion(file))) throw changed();
      if (digest(await fs.promises.readFile(file)) !== contentHash) throw changed();
      if (fs.realpathSync(selected) !== file || !sameVersion(version, fileVersion(file))) throw changed();
      fs.renameSync(temp, file);
      temporaryCreated = false;
      contentHash = nextHash;
      version = fileVersion(file);
    } finally {
      saving = false;
      if (temporaryCreated) await fs.promises.unlink(temp);
    }
  }
  return { file, fileName: path.basename(file), readonly, read, save };
}

module.exports = { openLocalFile };
