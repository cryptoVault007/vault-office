'use strict';

const { fromBuffer } = require('yauzl');
const { constants } = require('node:buffer');
const { freemem } = require('node:os');
const parts = { docx: ['word/document.xml', 'wordprocessingml.document'],
  xlsx: ['xl/workbook.xml', 'spreadsheetml.sheet'], pptx: ['ppt/presentation.xml', 'presentationml.presentation'] };

async function validateOffice(bytes, extension) {
  if (extension === 'csv') {
    if (bytes.some(b => b === 127 || (b < 32 && b !== 9 && b !== 10 && b !== 13))) {
      throw Error('CSV 包含不支持的控制字符');
    }
    return;
  }
  if (extension === 'pdf') {
    // A PDF header may be preceded by a short preamble. The viewer parses the document itself.
    if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw Error('无法预览 PDF，文件格式不正确或已损坏');
    return;
  }
  const spec = parts[extension];
  if (!spec || !bytes.length) throw Error('文档格式不受支持或内容为空');
  const inflateBudget = Math.min(constants.MAX_LENGTH, Math.floor(freemem() / 3));
  const mainType = 'application/vnd.openxmlformats-officedocument.' + spec[1] + '.main+xml';
  await new Promise((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(Error('无法读取文档，文件可能已加密或损坏'));
      let root = false, declared = false, total = 0;
      function fail(message = '文档格式不受支持，或文件包含宏、加密内容或损坏数据') { zip.close(); reject(Error(message)); }
      zip.on('error', () => fail());
      zip.on('end', () => { zip.close(); if (root && declared) resolve(); else fail(); });
      if (zip.entryCount > 20000) return fail();
      zip.on('entry', entry => {
        const name = entry.fileName;
        total += entry.uncompressedSize;
        const activeContent = /(^|\/)(?:vbaProject\.bin$|vbaData\.xml$|(?:intl)?macrosheets\/|activeX\/)/i.test(name);
        if (entry.isEncrypted() || activeContent) return fail();
        if (total > inflateBudget) return fail('文档解压所需空间超过当前可用内存预算');
        if (name === spec[0]) root = true;
        if (name !== '[Content_Types].xml') return zip.readEntry();
        zip.openReadStream(entry, (err, stream) => {
          if (err) return fail();
          let found = false, tail = '';
          stream.setEncoding('utf8');
          stream.on('error', () => fail());
          stream.on('data', chunk => {
            const text = tail + chunk;
            if (/macroEnabled|vbaProject|macrosheet|activeX/i.test(text)) {
              stream.destroy();
              return fail();
            }
            found ||= text.includes(mainType);
            // Keep enough overlap to recognize a content type split across chunks.
            tail = text.slice(1 - mainType.length);
          });
          stream.on('end', () => {
            declared = found;
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}
module.exports = { validateOffice };
