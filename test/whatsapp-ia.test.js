const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { openDb } = require('../src/db');
const { createApp } = require('../src/server');
const { parseAi, profileQuestions } = require('../src/whatsapp');
const F = require('../public/followup.js');

const listen = async (app) => { const s = app.listen(0); await new Promise((r) => s.once('listening', r)); return { s, url: `http://127.0.0.1:${s.address().port}` }; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = 'app-secret-de-prueba';

// Meta y el modelo de IA simulados: se guarda lo que se le mandaría al cliente.
async function setup({ ai = true, llm } = {}) {
  const sent = [];
  const waApi = { send: async (cfg, to, text) => { sent.push({ to, text }); return `wamid.out${sent.length}`; },
    media: async () => ({ buffer: Buffer.from('foto'), mime: 'image/jpeg' }) };
  const db = openDb(':memory:');
  const app = createApp({ db, config: { setupCode: 'WAIA-1234', formApiKey: 'k', waApi, llm, aiDelayMs: 0, pushSender: async () => {} } });
  const { s, url } = await listen(app);
  const call = async (method, path, body, cookie) => {
    const r = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null), headers: r.headers, text: null };
  };
  const ck = (await call('POST', '/api/setup', { name: 'Fer', email: 'f@x.mx', password: 'clave12345', company: 'Casas Cumbre', setup_code: 'WAIA-1234' })).headers.get('set-cookie').split(';')[0];
  await call('PATCH', '/api/company', { industry: 'bienes_raices', work_hours: { days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 1440 } }, ck);
  const ana = (await call('POST', '/api/users', { name: 'Ana López', email: 'a@x.mx', password: 'clave12345', role: 'vendedor' }, ck)).json.id;
  const ack = (await call('POST', '/api/login', { email: 'a@x.mx', password: 'clave12345' })).headers.get('set-cookie').split(';')[0];
  await call('POST', '/api/catalog', { kind: 'producto', name: 'CASA-104 Residencial Lomas', price: 1800000 }, ck);
  await call('PATCH', '/api/settings', { whatsapp: { phone_id: '1111', token: 'tok', app_secret: SECRET, display_phone: '+52 55 1234 5678', assistant: 'Sofía',
    ...(ai ? { ai_provider: 'gemini', ai_key: 'clave-ia' } : {}) } }, ck);
  let n = 0;
  const hook = async (body, signature) => {
    const raw = JSON.stringify(body);
    const sig = signature ?? `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`;
    const r = await fetch(`${url}/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig }, body: raw });
    return r.status;
  };
  const msg = (text, { from = '5215511112222', name = 'María Pérez', id = `wamid.in${++n}`, phone = '1111' } = {}) => ({ object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phone }, contacts: [{ wa_id: from, profile: { name } }],
      messages: [{ from, id, timestamp: '1', type: 'text', text: { body: text } }] } }] }] });
  return { db, app, s, url, call, ck, ack, ana, sent, hook, msg };
}

test('el asistente contesta, llena el perfil del giro, asigna y presenta al asesor; el asesor contesta desde la ficha', async () => {
  const replies = [
    { respuesta_al_cliente: '¡Hola María! Soy Sofía. ¿Cómo piensas pagar: Infonavit, crédito bancario o contado?', perfilado_terminado: false, solicita_humano: false, perfil: {} },
    { respuesta_al_cliente: 'Perfecto. Un asesor te atiende en este mismo chat.', perfilado_terminado: true, solicita_humano: false,
      perfil: { credit_types: ['infonavit', 'inventado'], credit_status: 'precalificado', budget_amount: '$1,800,000', start_window: 'trimestre', down_payment: 'no sé' },
      resumen: 'Infonavit precalificada $1.8M, compra en 1-3 meses' },
  ];
  const prompts = [];
  const llm = async (cfg, system, history) => { prompts.push({ system, history }); return JSON.stringify(replies.shift()); };
  const { db, app, s, call, ck, ack, ana, sent, hook, msg } = await setup({ llm });

  // Meta comprueba la dirección con el token de verificación.
  const st = (await call('GET', '/api/settings', null, ck)).json.whatsapp;
  assert.equal(st.connected, true); assert.equal(st.ai_on, true); assert.equal(st.has_token, true);
  assert.equal(JSON.stringify(st).includes('tok"'), false, 'los secretos no salen al navegador');
  assert.match(st.webhook_url, /\/webhooks\/whatsapp$/);
  const v = await fetch(`http://127.0.0.1:${s.address().port}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${st.verify_token}&hub.challenge=123`);
  assert.equal(await v.text(), '123');
  assert.equal((await fetch(`http://127.0.0.1:${s.address().port}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=1`)).status, 403);

  // Sin la firma de Meta no entra nada.
  assert.equal(await hook(msg('hola'), 'sha256=' + '0'.repeat(64)), 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);

  // Llega el primer mensaje del anuncio: lead nuevo por WhatsApp, con el producto detectado.
  assert.equal(await hook(msg('Hola, me interesa la casa-104 residencial lomas')), 200);
  await wait(100);
  const lead = db.prepare('SELECT * FROM leads').get();
  assert.equal(lead.source, 'whatsapp'); assert.equal(lead.name, 'María Pérez'); assert.equal(lead.phone, '+525511112222');
  assert.equal(db.prepare('SELECT name FROM catalog_items WHERE id = ?').get(lead.product_id).name, 'CASA-104 Residencial Lomas');
  assert.equal(lead.assigned_to, null, 'mientras el asistente pregunta todavía no se asigna');
  assert.equal(sent.length, 1, JSON.stringify(sent)); assert.equal(sent[0].to, '5215511112222'); assert.match(sent[0].text, /Soy Sofía/);
  assert.match(prompts[0].system, /Casas Cumbre/); assert.match(prompts[0].system, /CASA-104 Residencial Lomas \(precio de lista \$1,800,000\)/);
  assert.match(prompts[0].system, /credit_types: ¿Cómo piensa pagar\?/);

  // Meta reenvía el mismo webhook: no se duplica.
  const again = msg('x'); again.entry[0].changes[0].value.messages[0].id = db.prepare("SELECT wa_msg_id FROM wa_messages WHERE direction = 'in'").get().wa_msg_id;
  await hook(again); await wait(50);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wa_messages WHERE direction = 'in'").get().n, 1);

  // Contesta: el asistente termina, el perfil queda en el lead (lo inválido se ignora) y se asigna; se presenta a Ana.
  await hook(msg('Infonavit, ya estoy precalificada por 1.8 millones, para dentro de 2 meses'));
  await wait(200);
  const l = db.prepare('SELECT * FROM leads WHERE id = ?').get(lead.id);
  assert.equal(l.credit_types, 'infonavit'); assert.equal(l.credit_status, 'precalificado'); assert.equal(l.budget_amount, 1800000);
  assert.equal(l.start_window, 'trimestre'); assert.equal(l.down_payment, null);
  assert.equal(l.status, 'nuevo', 'el asistente no mueve la etapa: eso lo hace el vendedor con sus toques');
  assert.equal(l.assigned_to, ana);
  assert.equal(prompts[1].history.at(-1).role, 'user');
  assert.deepEqual(sent.slice(1).map((x) => x.text), ['Perfecto. Un asesor te atiende en este mismo chat.', 'Te comunico con Ana, de Casas Cumbre, quien te atenderá por este mismo chat.']);
  const events = db.prepare('SELECT content FROM lead_events WHERE lead_id = ?').all(lead.id).map((e) => e.content);
  assert.ok(events.some((e) => /Perfil \(asistente de WhatsApp\): Infonavit · Precalificado · Presupuesto \$1,800,000 · 1 a 3 meses/.test(e)), events.join('\n'));
  assert.ok(events.some((e) => /Resumen del asistente de WhatsApp: Infonavit precalificada/.test(e)));

  // Avisos de entrega: enviado → entregado → leído (y no regresa si llegan desordenados).
  const status = (id, stt) => ({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1111' }, statuses: [{ id, status: stt }] } }] }] });
  await hook(status('wamid.out1', 'read')); await hook(status('wamid.out1', 'delivered'));
  assert.equal(db.prepare("SELECT status FROM wa_messages WHERE wa_msg_id = 'wamid.out1'").get().status, 'read');

  // Ana ve la conversación en la ficha y contesta; el asistente ya no habla.
  const chat = (await call('GET', `/api/leads/${lead.id}/whatsapp`, null, ack)).json;
  assert.equal(chat.can_send, true); assert.equal(chat.window_open, true);
  assert.deepEqual(chat.messages.map((m) => m.author), ['cliente', 'ia', 'cliente', 'ia', 'sistema']);
  assert.equal((await call('POST', `/api/leads/${lead.id}/whatsapp`, { text: 'Hola María, soy Ana. ¿Te queda el sábado a las 11 para ver la casa?' }, ack)).status, 201);
  assert.equal(sent.at(-1).text, 'Hola María, soy Ana. ¿Te queda el sábado a las 11 para ver la casa?');
  const after = (await call('GET', `/api/leads/${lead.id}/whatsapp`, null, ack)).json;
  assert.equal(after.messages.at(-1).author, 'asesor'); assert.equal(after.messages.at(-1).user_name, 'Ana López');
  await hook(msg('Sí, el sábado'));
  await wait(100);
  assert.equal(sent.length, 4, 'el asistente ya no contesta después del asesor');

  // Bandeja: Ana ve su conversación esperando respuesta; otro vendedor no la ve ni puede contestar.
  const list = (await call('GET', '/api/whatsapp/chats', null, ack)).json;
  assert.equal(list.chats.length, 1); assert.ok(list.chats[0].waiting_since); assert.equal(list.chats[0].last.body, 'Sí, el sábado');
  await call('POST', '/api/users', { name: 'Beto', email: 'b@x.mx', password: 'clave12345', role: 'vendedor' }, ck);
  const bck = (await call('POST', '/api/login', { email: 'b@x.mx', password: 'clave12345' })).headers.get('set-cookie').split(';')[0];
  assert.equal((await call('GET', '/api/whatsapp/chats', null, bck)).json.chats.length, 0);
  assert.equal((await call('POST', `/api/leads/${lead.id}/whatsapp`, { text: 'hola' }, bck)).status, 404);

  // Regla de rescate: si pasan más de 15 min (en horario) sin contestarle, se avisa al gerente. No se reasigna solo.
  // Se cuenta desde que se le asignó (no desde que el cliente empezó a hablar con el asistente).
  db.prepare("UPDATE wa_chats SET waiting_since = ?").run(new Date(Date.now() - 40 * 60e3).toISOString());
  assert.equal(app.locals.wa.tick(), 0, 'recién asignado: todavía está en tiempo');
  db.prepare('UPDATE leads SET assigned_at = ?').run(new Date(Date.now() - 20 * 60e3).toISOString());
  assert.equal(app.locals.wa.tick(), 1);
  assert.equal(app.locals.wa.tick(), 0, 'una sola vez por espera');
  const note = db.prepare("SELECT * FROM notifications WHERE kind = 'whatsapp'").get();
  assert.match(note.text, /Ana López no le ha contestado a María Pérez por WhatsApp/);
  assert.equal(db.prepare('SELECT assigned_to FROM leads WHERE id = ?').get(lead.id).assigned_to, ana);

  // Pasadas 24 h del último mensaje del cliente, WhatsApp no deja escribirle libremente.
  db.prepare('UPDATE wa_chats SET last_in_at = ?').run(new Date(Date.now() - 25 * 3600e3).toISOString());
  assert.equal((await call('POST', `/api/leads/${lead.id}/whatsapp`, { text: 'hola' }, ack)).status, 409);
  s.close();
});

test('sin asistente: bienvenida fija y se asigna de una vez; si la IA falla, también', async () => {
  const { db, s, sent, hook, msg, ana } = await setup({ ai: false });
  await hook(msg('Buenas tardes', { from: '5213312345678', name: 'Luis' }));
  await wait(100);
  const l = db.prepare('SELECT * FROM leads').get();
  assert.equal(l.assigned_to, ana);
  assert.equal(sent[0].text, '¡Hola! Gracias por escribir a Casas Cumbre. En un momento te atiende un asesor.');
  assert.match(sent[1].text, /Te comunico con Ana/);
  s.close();

  // El modelo no responde (límite del plan gratuito, caído): saludo fijo y pasa con un asesor.
  const b = await setup({ llm: async () => { throw new Error('429 límite'); } });
  await b.hook(b.msg('Hola'));
  await wait(150);
  assert.equal(b.sent[0].text, '¡Hola! Gracias por escribir a Casas Cumbre. En un momento te atiende un asesor.');
  assert.equal(b.db.prepare('SELECT assigned_to FROM leads').get().assigned_to, b.ana);
  assert.equal(b.db.prepare('SELECT ai_state FROM wa_chats').get().ai_state, 'listo');
  b.s.close();
});

test('un cliente que ya estaba en el CRM no se duplica ni avisa como duplicado', async () => {
  const { db, s, call, hook, msg } = await setup({ ai: false });
  const id = (await call('POST', '/webhooks/form?key=k', { nombre: 'Rosa Díaz', telefono: '55 4444 3333' })).json.id;
  await hook(msg('Hola, llené el formulario', { from: '5215544443333', name: 'Rosa' }));
  await wait(100);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT lead_id FROM wa_chats').get().lead_id, id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'duplicado'").get().n, 0);
  s.close();
});

test('lo que contesta el modelo se revisa contra las opciones del giro', () => {
  F.configure({ industry: 'general' });
  const qs = profileQuestions();
  assert.deepEqual(Object.keys(qs), ['decision_maker', 'budget_status', 'start_window']);
  assert.equal(parseAi('no es json', qs), null);
  assert.equal(parseAi(JSON.stringify({ respuesta_al_cliente: '' }), qs), null);
  const out = parseAi('```json\n{"respuesta_al_cliente":"Hola","perfil":{"decision_maker":"si","budget_status":"millones"},"perfilado_terminado":true}\n```', qs);
  assert.deepEqual(out.profile, { decision_maker: 'si' }); assert.equal(out.done, true);
});
