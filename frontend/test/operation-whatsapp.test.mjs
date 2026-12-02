import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readFileSync(new URL('../packages/ui/operations/operation-whatsapp.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
function helpers(navigator = {}) {
  const mod = { exports: {} };
  runInNewContext(compiled, { module: mod, exports: mod.exports, navigator });
  return mod.exports;
}
const { whatsappPhone, customerWhatsappPhone, whatsappUrl, operationWhatsappMessage, whatsappWorkOrder } = helpers();

for (const [input, expected] of [
  ['(81) 99999-8888', '5581999998888'], ['81 3333-4444', '558133334444'],
  ['+55 (81) 99999-8888', '5581999998888'], ['5581999998888', '5581999998888'],
  ['0055 81 99999-8888', '5581999998888'], ['+1 (415) 555-2671', '14155552671'],
  [null, null], ['', null], ['99999-8888', null], ['(081) 99999-8888', null],
  ['https://evil.test/5581999998888', null], ['5581999998888&text=outro', null],
  ['++5581999998888', null], ['+5581+999998888', null], ['+0123456789', null],
]) test(`normalizes phone ${String(input)}`, () => assert.equal(whatsappPhone(input), expected));

test('uses a valid secondary phone when the main one is missing or invalid', () => {
  assert.equal(customerWhatsappPhone({ phone: 'sem telefone', secondaryPhone: '(81) 99999-8888' }), '5581999998888');
  assert.equal(customerWhatsappPhone({ phone: '(11) 98888-7777', secondaryPhone: '(81) 99999-8888' }), '5511988887777');
  assert.equal(customerWhatsappPhone(null), null);
});
test('encodes accents, line breaks and URL separators without replacing the recipient', () => {
  const text = 'Olá, José!\nServiço: Instalação & Desinstalação? #OS';
  const link = new URL(whatsappUrl('5581999998888', text));
  assert.equal(link.origin, 'https://wa.me');
  assert.equal(link.pathname, '/5581999998888');
  assert.equal(link.searchParams.get('text'), text);
  assert.equal([...link.searchParams].length, 1);
  assert.throws(() => whatsappUrl('javascript:alert(1)', text));
  assert.throws(() => whatsappUrl('5581999998888', '  '));
});
const operation = {
  id: 'op-1', number: 42, type: 'INSTALACAO', serviceTypes: ['INSTALACAO', 'CUSTOM'], status: 'PENDING', requestedDocumentType: 'WORK_ORDER',
  customer: { id: 'c-1', name: 'Cliente José', tradeName: null },
  address: { street: 'Rua das Flores', number: '10', complement: 'Sala 2', district: 'Boa Vista', city: 'Recife', state: 'PE' },
  operator: { name: 'Técnico João' }, equipment: { name: 'Split 12000' },
  scheduledFor: '2026-12-03T14:00:00-03:00', completedAt: null, documents: [], observations: 'Informação interna não deve ser enviada', serviceValue: 400,
};
const label = type => ({ INSTALACAO: 'Instalação', CUSTOM: 'Desinstalação' })[type] ?? type;
test('prepares a registered attendance message with customer, schedule, services, address and technician', () => {
  const text = operationWhatsappMessage(operation, 'Clima Certo', label);
  for (const content of ['Cliente José', 'Clima Certo', '*Atendimento registrado*', 'OP-000042', 'Instalação e Desinstalação', 'Boa Vista', 'Rua das Flores', 'Técnico João', 'Split 12000', 'Agendamento:']) assert.ok(text.includes(content), content);
  assert.ok(!text.includes('concluído'));
  assert.ok(!text.includes(operation.observations));
  assert.ok(!text.includes('400'));
});
test('does not announce completion while management review is still pending', () => {
  assert.ok(operationWhatsappMessage({ ...operation, status: 'REVIEW' }, '', label).includes('*Atendimento registrado*'));
});
test('completion text contains the actual completion time without claiming an attachment or delivery', () => {
  const text = operationWhatsappMessage({ ...operation, status: 'COMPLETED', completedAt: '2026-12-03T16:00:00-03:00' }, 'Clima Certo', label);
  assert.ok(text.includes('*Atendimento concluído*'));
  assert.ok(text.includes('Conclusão:'));
  assert.ok(!text.includes('Agendamento:'));
  assert.ok(!text.includes('anexo'));
  assert.ok(!text.includes('enviada'));
});
test('does not invent a schedule, equipment, technician or address', () => {
  const text = operationWhatsappMessage({ ...operation, serviceTypes: [], scheduledFor: null, address: null, operator: null, equipment: null }, '', label);
  assert.ok(text.includes('a combinar'));
  assert.ok(!text.includes('Técnico:'));
  assert.ok(!text.includes('Local:'));
  assert.ok(!text.includes('Equipamento:'));
});
test('only selects an approved OS PDF from an actually completed operation', () => {
  const pending = { id: 'pending', type: 'WORK_ORDER', editorialStatus: 'PENDING' };
  const ready = { id: 'ready', type: 'WORK_ORDER', editorialStatus: 'READY' };
  const complete = { ...operation, status: 'COMPLETED', documents: [pending, ready] };
  assert.equal(whatsappWorkOrder(complete), ready);
  assert.equal(whatsappWorkOrder({ ...complete, status: 'REVIEW' }), null);
  assert.equal(whatsappWorkOrder({ ...complete, requestedDocumentType: 'TECHNICAL_REPORT' }), null);
  assert.equal(whatsappWorkOrder({ ...complete, documents: [pending] }), null);
});
test('requires actual file-sharing support and handles unsupported and throwing browsers', () => {
  const file = { name: 'os.pdf' };
  assert.equal(helpers({}).canShareWhatsappPdf(file), false);
  assert.equal(helpers({ share() {} }).canShareWhatsappPdf(file), false);
  assert.equal(helpers({ share() {}, canShare: () => false }).canShareWhatsappPdf(file), false);
  assert.equal(helpers({ share() {}, canShare: () => true }).canShareWhatsappPdf(file), true);
  assert.equal(helpers({ share() {}, canShare: () => { throw new Error('blocked'); } }).canShareWhatsappPdf(file), false);
});
