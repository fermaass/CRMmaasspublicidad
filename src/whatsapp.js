// WhatsApp de la empresa (API oficial de WhatsApp Cloud, de Meta) con asistente de IA.
// Una instalación = una empresa = un número de ventas. Lo que llega por WhatsApp entra como lead (sin duplicar: se busca
// por teléfono), el asistente saluda y hace las preguntas de perfil del giro, y luego se asigna con las mismas reglas de
// siempre (autoAssign o Asignación). El vendedor contesta desde la ficha del lead, por el mismo número.
// El asistente solo llena el perfil: la etapa y los toques los sigue llevando el vendedor.
// Ver docs/modulo-whatsapp-ia.md y CLAUDE.md.
const crypto = require('node:crypto');
const { getSetting, setSetting, FOLLOWUP } = require('./db');
const { ingestLead, autoAssign, addEvent, notify, now } = require('./leads');

const GRAPH = 'https://graph.facebook.com/v21.0';
const WINDOW_MS = 24 * 3600e3; // WhatsApp solo deja escribirle libremente al cliente 24 h después de su último mensaje
const MAX_AI_TURNS = 6; // si el cliente no termina de contestar, a las 6 respuestas del asistente pasa con un asesor
const ACTIVE = ['nuevo', 'nuevo_perfil', 'cotizando'];
const DEFAULT_WELCOME = '¡Hola! Gracias por escribir a {empresa}. En un momento te atiende un asesor.';

// Ajustes guardados en Configuración. Los secretos nunca salen al navegador.
const SETTINGS = { phoneId: 'wa_phone_id', token: 'wa_token', appSecret: 'wa_app_secret', verifyToken: 'wa_verify_token',
  display: 'wa_display_phone', assistant: 'wa_assistant', welcome: 'wa_welcome', aiProvider: 'ai_provider', aiKey: 'ai_key', aiModel: 'ai_model' };
const AI_PROVIDERS = { gemini: { name: 'Google Gemini', model: 'gemini-2.5-flash' }, groq: { name: 'Groq', model: 'llama-3.3-70b-versatile' } };

// ---------- Llamadas a Meta ----------
async function graphJson(r) {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `WhatsApp respondió ${r.status}`);
  return j;
}
const metaApi = {
  async send(cfg, to, text) {
    const r = await fetch(`${GRAPH}/${encodeURIComponent(cfg.phoneId)}/messages`, {
      method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: text } }),
    });
    return (await graphJson(r)).messages?.[0]?.id || null;
  },
  async media(cfg, mediaId) {
    const auth = { Authorization: `Bearer ${cfg.token}` };
    const info = await graphJson(await fetch(`${GRAPH}/${encodeURIComponent(mediaId)}`, { headers: auth, signal: AbortSignal.timeout(10000) }));
    const r = await fetch(info.url, { headers: auth, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`WhatsApp respondió ${r.status}`);
    return { buffer: Buffer.from(await r.arrayBuffer()), mime: info.mime_type || r.headers.get('content-type') || 'application/octet-stream' };
  },
};

// ---------- Llamadas al modelo de IA (cambiar de proveedor no toca la lógica) ----------
// history: [{ role: 'user' | 'assistant', text }]. Devuelve el texto (JSON) que contestó el modelo.
async function llmCall(cfg, system, history) {
  const model = cfg.aiModel || AI_PROVIDERS[cfg.aiProvider]?.model;
  const signal = AbortSignal.timeout(15000);
  if (cfg.aiProvider === 'gemini') {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.aiKey },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] },
        contents: history.map((h) => ({ role: h.role === 'user' ? 'user' : 'model', parts: [{ text: h.text }] })),
        generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || `Gemini respondió ${r.status}`);
    return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  }
  if (cfg.aiProvider === 'groq') {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.aiKey}` },
      body: JSON.stringify({ model, temperature: 0.4, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, ...history.map((h) => ({ role: h.role, content: h.text }))] }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || `Groq respondió ${r.status}`);
    return j.choices?.[0]?.message?.content || '';
  }
  throw new Error('Sin proveedor de IA');
}

// ---------- Perfil que pregunta el asistente: el mismo del giro ----------
// Bienes raíces: las 4 preguntas de la especificación sobre las columnas que ya existen. Otros giros: el perfil rápido.
function profileQuestions() {
  if (FOLLOWUP.realEstate()) {
    const P = FOLLOWUP.RE_PROFILE;
    return {
      credit_types: { ask: '¿Cómo piensa pagar?', options: P.credit_types.options, multi: true },
      credit_status: { ask: '¿Ya sabe cuánto le prestan o está precalificado? (si no, el asesor le ayuda a precalificarse)', options: P.credit_status.options },
      budget_amount: { ask: 'Cuánto le prestan o su presupuesto total, en pesos', money: true },
      down_payment: { ask: '¿Cuenta con enganche o ahorro para gastos de escrituración? Cuánto, en pesos', money: true },
      start_window: { ask: '¿Para cuándo busca comprar o mudarse?', options: P.start_window.options },
    };
  }
  return Object.fromEntries(Object.entries(FOLLOWUP.quickProfile()).map(([k, q]) => [k, { ask: q.label, options: q.options }]));
}

// Revisa lo que contestó el modelo. Lo que no cuadra con las opciones se ignora; sin respuesta al cliente, no sirve.
function parseAi(raw, questions) {
  let j;
  try { j = JSON.parse(String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return null; }
  const reply = typeof j?.respuesta_al_cliente === 'string' ? j.respuesta_al_cliente.trim().slice(0, 1500) : '';
  if (!reply) return null;
  const profile = {};
  for (const [k, q] of Object.entries(questions)) {
    const v = j.perfil?.[k];
    if (v == null || v === '') continue;
    if (q.money) {
      const n = Number(String(v).replace(/[$,\s]/g, ''));
      if (Number.isFinite(n) && n > 0) profile[k] = Math.round(n);
    } else if (q.multi) {
      const vals = [...new Set((Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter((x) => Object.hasOwn(q.options, x)))];
      if (vals.length) profile[k] = vals.join(',');
    } else if (Object.hasOwn(q.options, String(v))) profile[k] = String(v);
  }
  return { reply, profile, done: j.perfilado_terminado === true, human: j.solicita_humano === true,
    summary: typeof j.resumen === 'string' ? j.resumen.trim().slice(0, 400) : '' };
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const money = (n) => `$${Number(n).toLocaleString('es-MX')}`;

// Texto del mensaje que llegó (y su archivo, si trae).
function parseIncoming(m) {
  const t = m.type;
  const media = m[t] && typeof m[t] === 'object' && m[t].id ? m[t] : null;
  const body = t === 'text' ? m.text?.body
    : t === 'button' ? m.button?.text
    : t === 'interactive' ? (m.interactive?.button_reply?.title || m.interactive?.list_reply?.title)
    : t === 'location' ? [m.location?.name, m.location?.address, `https://maps.google.com/?q=${m.location?.latitude},${m.location?.longitude}`].filter(Boolean).join(' · ')
    : t === 'contacts' ? (m.contacts || []).map((c) => [c.name?.formatted_name, ...(c.phones || []).map((p) => p.phone)].filter(Boolean).join(' ')).join('; ')
    : media?.caption || media?.filename || null;
  return { type: t || 'otro', body: body ? String(body).slice(0, 4000) : null, mediaId: media?.id || null, mime: media?.mime_type || null };
}

function setupWhatsapp(db, { api = metaApi, llm = llmCall, aiDelayMs = 2500, push } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS wa_chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_id TEXT NOT NULL UNIQUE, -- número del cliente tal como lo manda WhatsApp (solo dígitos)
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      name TEXT,
      ai_state TEXT, -- 'perfilando' (el asistente está preguntando), 'listo' o NULL (sin asistente)
      ai_turns INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      last_in_at TEXT, last_out_at TEXT,
      waiting_since TEXT, -- primer mensaje del cliente que nadie del equipo ha contestado
      alerted_at TEXT, -- ya se avisó al gerente de esta espera
      handoff_to INTEGER, -- a quién se le presentó al cliente ("te comunico con…")
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS wa_chats_lead ON wa_chats(lead_id);
    CREATE TABLE IF NOT EXISTS wa_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES wa_chats(id) ON DELETE CASCADE,
      wa_msg_id TEXT UNIQUE, -- Meta reenvía webhooks: con esto no se guarda dos veces
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      author TEXT NOT NULL CHECK (author IN ('cliente', 'ia', 'asesor', 'sistema')),
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      body TEXT, media_id TEXT, mime TEXT,
      status TEXT, -- sent, delivered, read, failed
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS wa_messages_chat ON wa_messages(chat_id, id);`);
  if (!getSetting(db, SETTINGS.verifyToken)) setSetting(db, SETTINGS.verifyToken, crypto.randomBytes(18).toString('base64url'));

  const cfg = () => Object.fromEntries(Object.entries(SETTINGS).map(([k, key]) => [k, getSetting(db, key) || '']));
  const connected = (c = cfg()) => Boolean(c.phoneId && c.token && c.appSecret);
  const aiOn = (c = cfg()) => Boolean(AI_PROVIDERS[c.aiProvider] && c.aiKey);
  const company = () => getSetting(db, 'company_name') || 'nuestra empresa';
  const welcome = (c = cfg()) => (c.welcome || DEFAULT_WELCOME).replace(/\{empresa\}/g, company());
  const windowOpen = (chat) => Boolean(chat?.last_in_at && Date.now() - new Date(chat.last_in_at).getTime() < WINDOW_MS);
  // Lo que se hace fuera de una petición (asistente, avisos) también es todo o nada.
  const atomic = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (err) { db.exec('ROLLBACK'); throw err; }
  };
  const chatOf = (id) => db.prepare('SELECT * FROM wa_chats WHERE id = ?').get(id);

  // Firma de Meta (X-Hub-Signature-256): solo se acepta lo que viene de verdad de WhatsApp.
  function validSignature(rawBody, header) {
    const secret = cfg().appSecret;
    if (!secret || !rawBody || !/^sha256=[0-9a-f]{64}$/.test(String(header || ''))) return false;
    const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`);
    const got = Buffer.from(String(header));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  }
  const verify = (q) => (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] && q['hub.verify_token'] === cfg().verifyToken ? String(q['hub.challenge'] || '') : null);

  // Producto mencionado en el mensaje (los anuncios usan "Hola, me interesa <producto>"): el nombre más largo que aparezca.
  function productIn(text) {
    const t = norm(text);
    if (!t) return null;
    return db.prepare("SELECT id, name FROM catalog_items WHERE kind = 'producto' AND active = 1").all()
      .filter((p) => norm(p.name).length >= 3 && t.includes(norm(p.name)))
      .sort((a, b) => b.name.length - a.name.length)[0]?.id ?? null;
  }

  // ---------- Lo que manda Meta (dentro de la transacción de la petición: rápido y sin llamadas externas) ----------
  // Devuelve lo que hay que hacer después de responder (asistente, bienvenida, aviso a quien asigna).
  function receive(body) {
    const c = cfg();
    const todo = [];
    for (const entry of body?.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        if (change.field !== 'messages' || String(v.metadata?.phone_number_id || '') !== c.phoneId) continue;
        for (const st of v.statuses || []) {
          // Entregado y leído no regresan a "enviado" si los avisos llegan desordenados.
          db.prepare(`UPDATE wa_messages SET status = ? WHERE wa_msg_id = ? AND COALESCE(status, '') != 'read'
            AND NOT (COALESCE(status, '') = 'delivered' AND ? = 'sent')`).run(String(st.status || ''), String(st.id || ''), String(st.status || ''));
        }
        const names = Object.fromEntries((v.contacts || []).map((k) => [String(k.wa_id), k.profile?.name]));
        for (const m of v.messages || []) {
          const r = incoming(m, names[String(m.from)], c);
          if (r) todo.push(r);
        }
      }
    }
    return todo;
  }

  function incoming(m, name, c) {
    const waId = String(m.from || '').replace(/\D/g, '');
    if (!waId || (m.id && db.prepare('SELECT 1 FROM wa_messages WHERE wa_msg_id = ?').get(String(m.id)))) return null;
    const msg = parseIncoming(m);
    const ts = now();
    let chat = db.prepare('SELECT * FROM wa_chats WHERE wa_id = ?').get(waId);
    const lead = chat && db.prepare('SELECT id, status FROM leads WHERE id = ?').get(chat.lead_id);
    let started = false; let fresh = false;
    // Conversación nueva, o el lead ya se cerró (vendido o declinado): entra como cualquier contacto, con las reglas de
    // duplicados de siempre (se reabre el declinado; el que ya compró abre una oportunidad nueva).
    if (!chat || !lead || ['declinado', 'vendido'].includes(lead.status)) {
      const r = ingestLead(db, { source: 'whatsapp', name, phone: `+${FOLLOWUP.waNumber(waId) || waId}`,
        message: msg.body ? `Por WhatsApp: ${msg.body}` : 'Escribió por WhatsApp', product_id: productIn(msg.body),
        // Si ya estaba en el CRM (p. ej. llenó el formulario y siguió por WhatsApp) es el mismo cliente, no un duplicado.
        notifyDuplicate: false });
      started = true; fresh = r.created;
      const ai = fresh && aiOn(c) ? 'perfilando' : null;
      if (!chat) {
        const id = db.prepare('INSERT INTO wa_chats (wa_id, lead_id, name, ai_state, created_at) VALUES (?, ?, ?, ?, ?)').run(waId, r.id, name || null, ai, ts).lastInsertRowid;
        chat = chatOf(Number(id));
      } else {
        db.prepare(`UPDATE wa_chats SET lead_id = ?, name = COALESCE(?, name)${fresh ? ', ai_state = ?, ai_turns = 0, summary = NULL, handoff_to = NULL' : ''} WHERE id = ?`)
          .run(...(fresh ? [r.id, name || null, ai, chat.id] : [r.id, name || null, chat.id]));
        chat = chatOf(chat.id);
      }
    }
    db.prepare(`INSERT INTO wa_messages (chat_id, wa_msg_id, direction, author, type, body, media_id, mime, created_at)
      VALUES (?, ?, 'in', 'cliente', ?, ?, ?, ?, ?)`).run(chat.id, m.id ? String(m.id) : null, msg.type, msg.body, msg.mediaId, msg.mime, ts);
    db.prepare(`UPDATE wa_chats SET last_in_at = ?, name = COALESCE(name, ?),
      alerted_at = CASE WHEN waiting_since IS NULL THEN NULL ELSE alerted_at END, waiting_since = COALESCE(waiting_since, ?) WHERE id = ?`)
      .run(ts, name || null, ts, chat.id);
    db.prepare('UPDATE leads SET updated_at = ? WHERE id = ?').run(ts, chat.lead_id);
    // Sin asistente se asigna de una vez, igual que un formulario.
    let unassigned = false;
    if (started && chat.ai_state !== 'perfilando') {
      autoAssign(db, chat.lead_id);
      unassigned = fresh && !db.prepare('SELECT assigned_to FROM leads WHERE id = ?').get(chat.lead_id).assigned_to;
    }
    return { chatId: chat.id, leadId: chat.lead_id, welcome: fresh && chat.ai_state !== 'perfilando', ai: chat.ai_state === 'perfilando', unassigned };
  }

  // Después de responder a Meta.
  function after(todo) {
    for (const t of todo) {
      if (t.unassigned) db.onUnassigned?.(t.leadId);
      if (t.welcome) sendText(t.chatId, welcome(), 'sistema').catch((err) => console.error('WhatsApp (bienvenida):', err.message));
      if (t.ai) runAi(t.chatId);
    }
  }

  // ---------- Enviar ----------
  async function sendText(chatId, text, author, userId = null) {
    const c = cfg();
    const chat = chatOf(chatId);
    if (!chat) throw new Error('No existe la conversación');
    const id = await api.send(c, chat.wa_id, text);
    const ts = now();
    atomic(() => {
      db.prepare(`INSERT INTO wa_messages (chat_id, wa_msg_id, direction, author, user_id, type, body, status, created_at)
        VALUES (?, ?, 'out', ?, ?, 'text', ?, 'sent', ?)`).run(chatId, id, author, userId, text, ts);
      // Contestó alguien del equipo: ya no espera y el asistente se calla.
      if (author === 'asesor') {
        db.prepare("UPDATE wa_chats SET last_out_at = ?, waiting_since = NULL, alerted_at = NULL, ai_state = CASE WHEN ai_state = 'perfilando' THEN 'listo' ELSE ai_state END WHERE id = ?").run(ts, chatId);
      } else db.prepare('UPDATE wa_chats SET last_out_at = ? WHERE id = ?').run(ts, chatId);
    });
    return id;
  }

  // ---------- Asistente ----------
  const busy = new Set(); const again = new Set();
  const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
  // Un solo turno del asistente a la vez por conversación; si el cliente manda varios mensajes seguidos, se contesta todo junto.
  async function runAi(chatId) {
    if (busy.has(chatId)) { again.add(chatId); return; }
    busy.add(chatId);
    try {
      if (aiDelayMs) await sleep(aiDelayMs);
      do { again.delete(chatId); await aiTurn(chatId); } while (again.has(chatId));
    } catch (err) {
      console.error('Asistente de WhatsApp:', err.message);
    } finally { busy.delete(chatId); }
  }

  function systemPrompt(lead) {
    const c = cfg();
    const qs = profileQuestions();
    const products = db.prepare("SELECT id, name, price FROM catalog_items WHERE kind = 'producto' AND active = 1 ORDER BY name").all();
    const item = (p) => `${p.name}${p.price > 0 ? ` (precio de lista ${money(p.price)})` : ''}`;
    const interest = products.find((p) => p.id === lead.product_id);
    const known = Object.entries(qs).filter(([k]) => lead[k] != null && lead[k] !== '').map(([k, q]) => `${k}: ${lead[k]}`);
    const re = FOLLOWUP.realEstate();
    return `Eres ${c.assistant || 'el asistente virtual'} de ${company()} por WhatsApp. Giro: ${FOLLOWUP.industry().name}.
Tu trabajo: dar la bienvenida, responder dudas básicas con los datos que tienes y hacer un perfilado breve para que un asesor humano atienda al cliente por este mismo chat.

LE INTERESA: ${interest ? item(interest) : 'no se sabe todavía'}
LO QUE VENDEMOS: ${products.length ? products.map(item).join('; ') : 'sin lista cargada'}
NOMBRE DEL CLIENTE: ${lead.name || 'no se sabe'}
DATOS YA CONOCIDOS: ${known.length ? known.join('; ') : 'ninguno'}

PREGUNTAS DE PERFIL (omite las que ya se conocen; una o dos por mensaje; máximo 4 preguntas en toda la conversación):
${Object.entries(qs).map(([k, q]) => `- ${k}: ${q.ask}${q.options ? `. Valores posibles: ${Object.entries(q.options).map(([v, t]) => `${v} (${t})`).join(', ')}${q.multi ? '; puede ser más de uno, separados por coma' : ''}` : '. Número en pesos'}`).join('\n')}

REGLAS:
- Escribe en español de México, cálido y breve (máximo 2-3 líneas por mensaje), sin sonar a formulario. Usa el nombre del cliente si lo conoces. Emojis con moderación.
- Si no sabes qué le interesa, pregúntalo primero.${re ? '\n- Para renta, adapta: presupuesto mensual, fecha de mudanza y si cuenta con aval o póliza.' : ''}
- Responde dudas SOLO con los datos de arriba. Si no tienes el dato, di que el asesor se lo confirma. NUNCA inventes precios, disponibilidad, tasas ni montos de crédito.
- No des asesoría financiera ni prometas aprobación de crédito.
- Si el cliente pide hablar con una persona, se molesta o no quiere responder, termina el perfilado de inmediato.
- No pidas datos sensibles (CURP, NSS, ingresos exactos, cuentas bancarias, INE).
- Al terminar, despídete diciendo que un asesor lo atenderá en este mismo chat.

FORMATO DE SALIDA (siempre JSON válido, nada más):
{"respuesta_al_cliente": "texto a enviar por WhatsApp", "perfilado_terminado": true o false, "solicita_humano": true o false,
 "perfil": {solo las claves de arriba que el cliente ya contestó, con uno de sus valores posibles o un número}, "resumen": "1-2 líneas para el asesor"}`;
  }

  // Últimos mensajes como conversación; los seguidos del mismo lado se juntan (algunos modelos lo piden así).
  function history(chatId) {
    const rows = db.prepare('SELECT * FROM (SELECT * FROM wa_messages WHERE chat_id = ? ORDER BY id DESC LIMIT 20) ORDER BY id').all(chatId);
    const out = [];
    for (const m of rows) {
      const role = m.direction === 'in' ? 'user' : 'assistant';
      const text = m.body || `[${m.type}]`;
      if (!out.length && role !== 'user') continue;
      if (out.length && out[out.length - 1].role === role) out[out.length - 1].text += `\n${text}`;
      else out.push({ role, text });
    }
    return out;
  }

  async function aiTurn(chatId) {
    const c = cfg();
    let chat = chatOf(chatId);
    if (!chat || chat.ai_state !== 'perfilando' || !aiOn(c)) return;
    const last = db.prepare('SELECT direction FROM wa_messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId);
    if (last?.direction !== 'in') return;
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(chat.lead_id);
    const qs = profileQuestions();
    let out = null;
    for (let i = 0; i < 2 && !out; i++) {
      try { out = parseAi(await llm(c, systemPrompt(lead), history(chatId)), qs); } catch (err) { console.error('Asistente de WhatsApp:', err.message); }
    }
    // El asesor contestó mientras el modelo pensaba: el asistente ya no habla.
    chat = chatOf(chatId);
    if (!chat || chat.ai_state !== 'perfilando') return;
    if (!out) {
      // Sin respuesta del modelo (límite del plan gratuito, caído…): saludo fijo y pasa con un asesor.
      if (!chat.ai_turns) await sendText(chatId, welcome(c), 'sistema').catch((err) => console.error('WhatsApp:', err.message));
      return finishAi(chatId, '');
    }
    await sendText(chatId, out.reply, 'ia');
    const turns = atomic(() => {
      saveProfile(chat.lead_id, out.profile, qs);
      db.prepare('UPDATE wa_chats SET ai_turns = ai_turns + 1, summary = COALESCE(?, summary) WHERE id = ?').run(out.summary || null, chatId);
      return chatOf(chatId).ai_turns;
    });
    if (out.done || out.human || turns >= MAX_AI_TURNS) finishAi(chatId, out.summary);
  }

  // Lo que contestó queda en el perfil del lead (sin pisar lo que ya capturó el vendedor). La etapa no se mueve.
  function saveProfile(leadId, profile, qs) {
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(leadId);
    const set = Object.entries(profile).filter(([k]) => lead[k] == null || lead[k] === '');
    if (!set.length) return;
    db.prepare(`UPDATE leads SET ${set.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...set.map(([, v]) => v), now(), leadId);
    const text = (k, v) => (qs[k].money ? `${k === 'down_payment' ? 'Enganche' : 'Presupuesto'} ${money(v)}` : String(v).split(',').map((x) => qs[k].options[x]).join(', '));
    addEvent(db, leadId, null, 'perfil', `Perfil (asistente de WhatsApp): ${set.map(([k, v]) => text(k, v)).join(' · ')}`);
  }

  function finishAi(chatId, summary) {
    const leadId = atomic(() => {
      const chat = chatOf(chatId);
      db.prepare("UPDATE wa_chats SET ai_state = 'listo', summary = COALESCE(?, summary) WHERE id = ?").run(summary || null, chatId);
      const s = summary || chat.summary;
      if (s) addEvent(db, chat.lead_id, null, 'nota', `Resumen del asistente de WhatsApp: ${s}`);
      autoAssign(db, chat.lead_id);
      return chat.lead_id;
    });
    if (!db.prepare('SELECT assigned_to FROM leads WHERE id = ?').get(leadId)?.assigned_to) db.onUnassigned?.(leadId);
  }

  // Al asignarlo: se le presenta el asesor al cliente, por el mismo chat (solo si aún no le ha escrito nadie del equipo).
  function leadAssigned(leadId, sellerId) {
    setTimeout(() => {
      const chat = db.prepare('SELECT * FROM wa_chats WHERE lead_id = ?').get(leadId);
      const lead = db.prepare('SELECT assigned_to FROM leads WHERE id = ?').get(leadId);
      if (!chat || !lead || lead.assigned_to !== sellerId || chat.handoff_to === sellerId || chat.ai_state === 'perfilando' || !windowOpen(chat) || !connected()) return;
      if (db.prepare("SELECT 1 FROM wa_messages WHERE chat_id = ? AND author = 'asesor'").get(chat.id)) return;
      const seller = db.prepare('SELECT name FROM users WHERE id = ?').get(sellerId)?.name;
      if (!seller) return;
      db.prepare('UPDATE wa_chats SET handoff_to = ? WHERE id = ?').run(sellerId, chat.id);
      sendText(chat.id, `Te comunico con ${seller.split(/\s+/)[0]}, de ${company()}, quien te atenderá por este mismo chat.`, 'sistema')
        .catch((err) => console.error('WhatsApp (presentación):', err.message));
    }, 50);
  }

  // ---------- Regla de rescate (cada minuto) ----------
  // El cliente escribió y el vendedor no le contesta en el tiempo de siempre (15 min hábiles): aviso al gerente en Equipo hoy
  // y a su celular. No se reasigna solo: cambiar de asesor lo decide el gerente y queda en el historial.
  // El horario de atención es de Ciudad de México aunque el servidor esté en otra zona.
  const MX_OFFSET_MIN = 360;
  const mxBusinessMinutes = (iso) => {
    const shift = (MX_OFFSET_MIN - new Date().getTimezoneOffset()) * 60e3;
    return FOLLOWUP.businessMinutes(new Date(new Date(iso).getTime() - shift).toISOString(), Date.now() - shift);
  };
  function tick() {
    if (!connected()) return 0;
    const rows = db.prepare(`SELECT c.id, c.lead_id, c.waiting_since, l.assigned_at, COALESCE(l.name, l.phone) AS lead_name, u.name AS seller
      FROM wa_chats c JOIN leads l ON l.id = c.lead_id JOIN users u ON u.id = l.assigned_to
      WHERE c.waiting_since IS NOT NULL AND c.alerted_at IS NULL AND COALESCE(c.ai_state, '') != 'perfilando'
        AND l.status IN (${ACTIVE.map(() => '?').join(',')})`).all(...ACTIVE);
    let n = 0;
    for (const r of rows) {
      const since = r.assigned_at && r.assigned_at > r.waiting_since ? r.assigned_at : r.waiting_since;
      const mins = mxBusinessMinutes(since);
      if (mins <= FOLLOWUP.SLA_MINUTES) continue;
      const text = `${r.seller} no le ha contestado a ${r.lead_name} por WhatsApp (lleva ${mins} min en horario de atención esperando).`;
      atomic(() => {
        notify(db, r.lead_id, 'whatsapp', text);
        db.prepare('UPDATE wa_chats SET alerted_at = ? WHERE id = ?').run(now(), r.id);
      });
      n++;
      if (push) {
        for (const m of db.prepare("SELECT id FROM users WHERE active = 1 AND role IN ('admin', 'gerente')").all()) {
          push.sendTo(m.id, { title: 'Cliente sin respuesta en WhatsApp', body: text, url: `/?lead=${r.lead_id}`, tag: `wa-${r.lead_id}` }).catch(() => {});
        }
      }
    }
    return n;
  }

  // ---------- Para las pantallas ----------
  function settingsView(base) {
    const c = cfg();
    return { connected: connected(c), webhook_url: `${base}/webhooks/whatsapp`, verify_token: c.verifyToken, phone_id: c.phoneId,
      display_phone: c.display, assistant: c.assistant, welcome: c.welcome, default_welcome: DEFAULT_WELCOME,
      has_token: Boolean(c.token), has_app_secret: Boolean(c.appSecret), ai_provider: c.aiProvider, ai_model: c.aiModel, has_ai_key: Boolean(c.aiKey),
      ai_on: aiOn(c), providers: Object.entries(AI_PROVIDERS).map(([key, p]) => ({ key, name: p.name, model: p.model })) };
  }
  // Solo cambia lo que viene; un secreto vacío se queda como estaba.
  function saveSettings(b) {
    const text = (v, max) => String(v ?? '').trim().slice(0, max);
    if (b.phone_id !== undefined) setSetting(db, SETTINGS.phoneId, text(b.phone_id, 40).replace(/\D/g, ''));
    if (b.display_phone !== undefined) setSetting(db, SETTINGS.display, text(b.display_phone, 30));
    if (b.assistant !== undefined) setSetting(db, SETTINGS.assistant, text(b.assistant, 80));
    if (b.welcome !== undefined) setSetting(db, SETTINGS.welcome, text(b.welcome, 1000));
    if (b.ai_model !== undefined) setSetting(db, SETTINGS.aiModel, text(b.ai_model, 80));
    if (b.ai_provider !== undefined) {
      if (b.ai_provider && !AI_PROVIDERS[b.ai_provider]) throw new Error('Proveedor de IA inválido');
      setSetting(db, SETTINGS.aiProvider, b.ai_provider || '');
    }
    for (const [k, key] of [['token', SETTINGS.token], ['app_secret', SETTINGS.appSecret], ['ai_key', SETTINGS.aiKey]]) {
      if (typeof b[k] === 'string' && b[k].trim()) setSetting(db, key, b[k].trim().slice(0, 1000));
    }
    if (b.disconnect) setSetting(db, SETTINGS.token, '');
  }

  return { receive, after, verify, validSignature, sendText, leadAssigned, tick, connected, windowOpen, settingsView, saveSettings,
    cfg, media: (mediaId) => api.media(cfg(), mediaId), runAi };
}

module.exports = { setupWhatsapp, parseAi, profileQuestions, WINDOW_MS };
