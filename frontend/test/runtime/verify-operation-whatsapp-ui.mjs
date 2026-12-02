import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';

if (process.env.ORBIT_RUNTIME_VERIFY !== 'true') throw new Error('ORBIT_RUNTIME_VERIFY=true required');
const base = process.env.ORBIT_RUNTIME_FRONTEND ?? 'http://127.0.0.1:3018';
assert.ok(['localhost', '127.0.0.1'].includes(new URL(base).hostname));
const port = 9377, sockets = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) { for (let i = 0; i < 250; i++) { if (await check()) return; await pause(100); } throw new Error(`Timed out: ${label}`); }
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--disable-gpu', '--window-size=1600,1100', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${await mkdtemp('/private/tmp/orbit-whatsapp-chrome-')}`, 'about:blank'], { stdio: 'ignore' });
const customerId = '11111111-1111-4111-8111-111111111111';
function attendance(phone, status) {
  return { id: 'operation-1', number: 42, type: 'INSTALACAO', serviceTypes: ['INSTALACAO', 'CUSTOM'], requestedDocumentType: 'WORK_ORDER', status,
    customer: { id: customerId, name: 'Cliente José', tradeName: null, phone, secondaryPhone: null },
    address: { id: 'address-1', name: 'Matriz', street: 'Rua das Flores', number: '10', district: 'Boa Vista', city: 'Recife', state: 'PE' },
    equipment: null, operator: { id: 'tech-1', name: 'Técnico João' }, scheduledFor: '2026-12-03T17:00:00Z', completedAt: status === 'COMPLETED' ? '2026-12-03T19:00:00Z' : null,
    createdAt: '2026-12-02T12:00:00Z', updatedAt: '2026-12-02T12:00:00Z', startedAt: null, deletedAt: null,
    photos: [], cancellations: [], checklist: [], inspectedEquipments: [], auxiliaryAssignments: [], maintenanceChecklistItems: [], technicalOpinionObjectiveItems: [], technicalOpinionConclusionItems: [],
    documents: status === 'COMPLETED' ? [{ id: 'document-1', type: 'WORK_ORDER', number: 'OS-000042', status: 'READY', editorialStatus: 'READY' }] : [],
  };
}
const paginated = items => ({ items, pagination: { page: 1, limit: 100, total: items.length, totalPages: 1 } });
let current;
async function page({ role = 'OWNER', phone = '(81) 99999-8888', status = 'PENDING', fileSupport = false, mobile = false } = {}) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl); sockets.push(ws);
  await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
  let next = 0, failPhone = false, failPdf = false, createdOperation = null;
  const pending = new Map(), calls = [], operation = attendance(phone, status);
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++next; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  ws.addEventListener('message', async event => {
    const message = JSON.parse(event.data);
    if (message.id) { const item = pending.get(message.id); pending.delete(message.id); if (message.error) item.reject(Error(JSON.stringify(message.error))); else item.resolve(message.result); }
    if (message.method === 'Runtime.exceptionThrown') console.error('Browser error:', JSON.stringify(message.params.exceptionDetails));
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = message.params, url = new URL(request.url), path = url.pathname.replace('/api/v1', ''), method = request.method;
    const headers = [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Access-Control-Allow-Headers', value: 'Authorization, Content-Type, X-Request-Id' }, { name: 'Access-Control-Allow-Methods', value: 'GET,POST,PATCH,OPTIONS' }];
    if (method === 'OPTIONS') { await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: headers }); return; }
    const payload = request.postData ? JSON.parse(request.postData) : null; calls.push({ path, method, payload });
    let result = paginated([]), responseCode = 200;
    const customer = { ...operation.customer, type: 'COMPANY', isActive: true, addresses: [operation.address], contacts: [], attachments: [] };
    if (path === '/users/me') result = { user: { id: 'user-1', name: 'Usuário teste', email: 'test@example.test', role, isActive: true, mustChangePassword: false }, role,
      permissions: { canReports: true, canSchedules: true, canUsers: true }, organization: { id: 'org-1', legalName: 'Clima Certo', tradeName: 'Clima Certo', primaryColor: '#2563eb', secondaryColor: '#123456' } };
    else if (path === '/service-types') result = paginated([{ key: 'INSTALACAO', label: 'Instalação', isActive: true }, { key: 'CUSTOM', label: 'Desinstalação', isActive: true }]);
    else if (path === '/operations/stats') result = { total: 1, byStatus: {}, byType: {} };
    else if (path === '/operations' && method === 'POST') { result = { ...operation, id: 'operation-created', number: 43, ...payload, customer: operation.customer, address: payload.addressId ? operation.address : null, serviceTypes: [payload.type], requestedDocumentType: payload.documentType, photos: [], documents: [], assignment: null }; createdOperation = result; responseCode = 201; }
    else if (path === '/operations') result = paginated([operation]);
    else if (path.endsWith('/materials') || path.startsWith('/assignments/history/')) result = [];
    else if (path.startsWith('/operations/')) result = path.endsWith('/operation-created') ? createdOperation : operation;
    else if (path === '/customers') result = paginated([customer]);
    else if (path === `/customers/${customerId}` && method === 'PATCH') {
      if (failPhone) { responseCode = 500; result = 'Não foi possível salvar o telefone de teste'; }
      else { operation.customer.phone = payload.phone; result = { ...customer, phone: payload.phone }; }
    } else if (path === `/customers/${customerId}`) result = customer;
    else if (path === '/assignments/my') result = paginated([{ id: 'assignment-1', status: status === 'COMPLETED' ? 'COMPLETED' : 'ASSIGNED', assignedAt: '2026-12-02T12:00:00Z', operation }]);
    else if (path === '/documents/document-1/download') {
      if (failPdf) { responseCode = 403; result = 'PDF indisponível'; }
      else { await send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [...headers.filter(h => h.name !== 'Content-Type'), { name: 'Content-Type', value: 'application/pdf' }], body: Buffer.from('%PDF-synthetic').toString('base64') }); return; }
    }
    await send('Fetch.fulfillRequest', { requestId, responseCode, responseHeaders: headers,
      body: Buffer.from(JSON.stringify(responseCode < 400 ? { success: true, data: result } : { success: false, error: { code: 'TEST_ERROR', message: result } })).toString('base64') }).catch(error => { if (!error.message.includes('InterceptionId')) throw error; });
  });
  const evaluate = async (expression, userGesture = false) => { const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture }); if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails)); return response.result.value; };
  await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1600, height: mobile ? 844 : 1100, deviceScaleFactor: 1, mobile });
  await send('Emulation.setTimezoneOverride', { timezoneId: 'America/Recife' });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*api/v1/*', requestStage: 'Request' }] });
  const token = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    for(const scope of ['platform','operator']){localStorage.setItem('erp.'+scope+'.accessToken',${JSON.stringify(token)});localStorage.setItem('erp.'+scope+'.refreshToken','synthetic');}
    window.__opened=[];window.__shares=[];window.__shareOutcome='success';
    window.open=(url)=>{window.__opened.push({url,active:navigator.userActivation.isActive});return null;};
    Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>${fileSupport}});
    Object.defineProperty(navigator,'share',{configurable:true,value:(data)=>{window.__shares.push({text:data.text,name:data.files?.[0]?.name,active:navigator.userActivation.isActive});return window.__shareOutcome==='abort'?Promise.reject(new DOMException('closed','AbortError')):window.__shareOutcome==='error'?Promise.reject(new Error('blocked')):Promise.resolve();}});
  ` });
  await send('Page.navigate', { url: `${base}${mobile ? '/operator/services' : '/operacoes'}` });
  const text = () => evaluate('document.body?.innerText ?? ""');
  const waitText = content => until(async () => (await text()).includes(content), content);
  const click = label => evaluate(`(()=>{const button=Array.from(document.querySelectorAll('button')).find(el=>el.textContent.trim()===${JSON.stringify(label)}||el.getAttribute('aria-label')===${JSON.stringify(label)});if(!button||button.disabled)throw Error('Button missing/disabled: '+${JSON.stringify(label)});button.click();})()`);
  // CDP marks this as an actual UI gesture, preserving native-share activation.
  const tap = label => evaluate(`(()=>{const el=Array.from(document.querySelectorAll('button')).find(el=>el.textContent.trim()===${JSON.stringify(label)});if(!el||el.disabled)throw Error('Button missing/disabled');el.click();})()`, true);

  const phoneInput = value => evaluate(`(()=>{const input=document.querySelector('input[type="tel"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await waitText('Cliente José');
  return { calls, operation, send, evaluate, text, waitText, click, tap, phoneInput, failPhone: value => { failPhone = value; }, failPdf: value => { failPdf = value; } };
}
try {
  await until(async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } }, 'Chrome');
  let p = await page(); current = p;
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('Confirmar mensagem pelo WhatsApp'); await p.waitText('+5581999998888');
  assert.equal(await p.evaluate('window.__opened.length'), 0);
  assert.ok((await p.evaluate('document.querySelector("textarea").value')).includes('Boa Vista'));
  await p.click('Cancelar'); assert.equal(await p.evaluate('window.__opened.length'), 0);
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('+5581999998888'); await p.tap('Abrir conversa no WhatsApp');
  await until(() => p.evaluate('window.__opened.length===1'), 'confirmed WhatsApp opening');
  const opened = await p.evaluate('window.__opened[0]'); assert.equal(opened.active, true);
  const url = new URL(opened.url); assert.equal(url.pathname, '/5581999998888'); assert.ok(url.searchParams.get('text').includes('*Atendimento registrado*'));
  console.log('Web table, mandatory confirmation, cancellation, encoded template and preserved user gesture passed.');

  p = await page(); current = p;
  await p.click('Nova operação'); await p.waitText('Operação avulsa'); await p.click('Cliente');
  await until(() => p.evaluate("!!document.querySelector('[role=\"option\"]')"), 'customer options');
  await p.evaluate("Array.from(document.querySelectorAll('[role=\"option\"]')).find(el=>el.textContent.includes('Cliente José')).click()");
  for(let step=0;step<4;step++){await p.click('Avançar');await pause(80);}
  await p.click('Criar'); await p.waitText('Operação criada com sucesso.');
  await p.evaluate("document.querySelector('aside[aria-label=\"Nova operação\"] button[aria-label=\"Avisar cliente pelo WhatsApp\"]').click()");
  await p.waitText('Confirmar mensagem pelo WhatsApp');await p.waitText('+5581999998888');
  assert.ok(p.calls.some(c=>c.method==='POST'&&c.path==='/operations'));
  assert.ok(p.calls.some(c=>c.method==='GET'&&c.path==='/operations/operation-created'));
  assert.equal(await p.evaluate('window.__opened.length'),0);await p.click('Cancelar');
  console.log('Final creation step offers the same explicit WhatsApp confirmation.');


  p = await page({ phone: null }); current = p;
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('não possui telefone válido');
  await p.phoneInput('123'); await p.click('Salvar telefone'); await p.waitText('Informe um número válido');
  assert.equal(p.calls.filter(c => c.method === 'PATCH').length, 0);
  await p.phoneInput('(81) 99999-7777'); p.failPhone(true); await p.click('Salvar telefone'); await p.waitText('Não foi possível salvar o telefone de teste');
  assert.equal(await p.evaluate('window.__opened.length'), 0);
  p.failPhone(false); await p.click('Salvar telefone'); await p.waitText('+5581999997777');
  assert.deepEqual(p.calls.filter(c => c.method === 'PATCH').at(-1).payload, { phone: '+5581999997777' });
  assert.equal(await p.evaluate('window.__opened.length'), 0);
  await p.tap('Abrir conversa no WhatsApp'); await until(() => p.evaluate('window.__opened.length===1'), 'new phone opening');
  assert.equal(new URL((await p.evaluate('window.__opened[0]')).url).pathname, '/5581999997777');
  console.log('Missing phone, validation, save error, owner-only persistence and explicit confirmation after save passed.');

  p = await page({ role: 'OPERATOR', phone: null, mobile: true }); current = p;
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('Solicite ao proprietário');
  assert.equal(await p.evaluate('!!document.querySelector("input[type=tel]")'), false);
  assert.equal(p.calls.filter(c => c.method === 'PATCH').length, 0);
  await p.click('Cancelar');
  console.log('Operator mobile entry point and missing-phone permissions passed.');

  p = await page({ status: 'COMPLETED', fileSupport: false }); current = p;
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('somente com texto');
  assert.ok((await p.evaluate('document.querySelector("textarea").value')).includes('*Atendimento concluído*'));
  await p.tap('Abrir conversa no WhatsApp'); await until(() => p.evaluate('window.__opened.length===1'), 'text fallback');
  assert.equal(await p.evaluate('window.__shares.length'), 0);
  console.log('Completion text fallback without unsupported PDF attachment passed.');

  p = await page({ role: 'OPERATOR', status: 'COMPLETED', fileSupport: true, mobile: true }); current = p;
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('Texto e PDF da OS');
  await p.evaluate('document.querySelectorAll("input[type=radio]")[1].click()');
  await p.evaluate('window.__shareOutcome="abort"'); await p.tap('Compartilhar PDF e mensagem');
  await until(() => p.evaluate('window.__shares.length===1'), 'native share');
  assert.equal(await p.evaluate('window.__opened.length'), 0);
  assert.equal(await p.evaluate('!!document.querySelector("[role=alertdialog]")'), true);
  await p.evaluate('window.__shareOutcome="success"'); await p.tap('Compartilhar PDF e mensagem');
  await until(() => p.evaluate('!document.querySelector("[role=alertdialog]")'), 'confirmed PDF share');
  const shared = await p.evaluate('window.__shares[1]'); assert.ok(shared.name.endsWith('.pdf')); assert.ok(shared.text.includes('*Atendimento concluído*')); assert.equal(shared.active, true);
  console.log('Mobile PDF and text sharing, actual confirmation gesture and canceled-share safety passed.');

  p = await page({ status: 'COMPLETED', fileSupport: true }); current = p; p.failPdf(true);
  await p.click('Avisar cliente pelo WhatsApp'); await p.waitText('PDF da OS não está disponível'); await p.tap('Abrir conversa no WhatsApp');
  await until(() => p.evaluate('window.__opened.length===1'), 'PDF download failure fallback');
  console.log('Authenticated PDF download failure retains the text-only flow.');
} catch (error) { if (current) console.error(await current.text().catch(() => '')); throw error; }
finally { for (const socket of sockets) socket.close(); chrome.kill(); }
