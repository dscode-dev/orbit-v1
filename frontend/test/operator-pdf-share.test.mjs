import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readFileSync(new URL('../apps/operator/lib/pdf-share.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function load(navigator) {
  const clicks = [];
  const document = {
    body: { appendChild() {} },
    createElement: () => ({ click() { clicks.push(this.download); }, remove() {} }),
  };
  const URLStub = { createObjectURL: () => 'blob:pdf', revokeObjectURL() {} };
  const mod = { exports: {} };
  runInNewContext(compiled, {
    module: mod,
    exports: mod.exports,
    require: () => ({}),
    navigator,
    document,
    URL: URLStub,
    File,
    DOMException,
    setTimeout: () => 0,
  });
  return { ...mod.exports, clicks };
}

const result = { blob: new Blob(['%PDF']), filename: null };

test('pdfFile names the file after the document when the backend sends no filename', () => {
  const { pdfFile } = load({});
  const file = pdfFile(result, 'ORC-000012');
  assert.equal(file.name, 'ORC-000012.pdf');
  assert.equal(file.type, 'application/pdf');
});

test('sharePdf opens the native share sheet when files can be shared', async () => {
  const shared = [];
  const { pdfFile, sharePdf, clicks } = load({ share: async (data) => shared.push(data), canShare: () => true });
  const outcome = await sharePdf(pdfFile(result, 'REC-000001'), 'REC-000001', 'Recibo REC-000001');
  assert.equal(outcome, 'shared');
  assert.equal(shared.length, 1);
  assert.equal(shared[0].files[0].name, 'REC-000001.pdf');
  assert.deepEqual(clicks, []);
});

test('sharePdf falls back to a download when the browser cannot share files', async () => {
  const { pdfFile, sharePdf, clicks } = load({ share: async () => assert.fail('should not share'), canShare: () => false });
  const outcome = await sharePdf(pdfFile(result, 'REC-000002'), 'REC-000002', 'Recibo');
  assert.equal(outcome, 'downloaded');
  assert.deepEqual(clicks, ['REC-000002.pdf']);
});

test('sharePdf treats closing the share sheet as a cancel, not an error', async () => {
  const { pdfFile, sharePdf } = load({ share: async () => { throw new DOMException('closed', 'AbortError'); } });
  assert.equal(await sharePdf(pdfFile(result, 'X'), 'X', 'X'), 'canceled');
});

test('sharePdf surfaces real share failures', async () => {
  const { pdfFile, sharePdf } = load({ share: async () => { throw new Error('boom'); } });
  await assert.rejects(sharePdf(pdfFile(result, 'X'), 'X', 'X'), /boom/);
});
