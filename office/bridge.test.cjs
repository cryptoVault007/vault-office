const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('./bridge.js'), 'utf8');

for (const platform of ['macos', 'windows', 'linux']) {
  test(platform + ' save transports exact bytes and declares the original byte count', async () => {
    const window = { addEventListener() {} };
    window.top = window;
    const script = { dataset: { session: 'fixture', platform }, removeAttribute() {} };
    const requests = [];
    vm.runInNewContext(source, {
      Blob, window, document: { currentScript: script },
      fetch: async (url, options) => {
        assert.equal(url, '/native/save?generation=7');
        requests.push(options);
        return { ok: true };
      }
    });
    const view = Uint8Array.from([0, 1, 255, 0]).subarray(1, 3);
    for (const bytes of [new Blob([view]), new Blob(), view, view.buffer]) {
      await window.vaultDocument.save(bytes, 7);
      const { headers, body } = requests.pop();
      const expected = bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
      assert.equal(headers['X-Vault-Content-Length'], String(expected.byteLength));
      assert.equal(headers['X-Vault-Window'], 'fixture');
      if (bytes instanceof Blob && platform === 'macos') {
        assert.ok(body instanceof ArrayBuffer);
        assert.deepEqual(Buffer.from(body), Buffer.from(expected));
      } else {
        assert.equal(body, bytes);
      }
    }
  });
}
