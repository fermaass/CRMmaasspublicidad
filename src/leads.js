const { phoneKey, STATUSES, PROFILES, LABELS, FOLLOWUP, getSetting } = require('./db');

const now = () => new Date().toISOString();

function addEvent(db, leadId, userId, type, content) {
  db.prepare('INSERT INTO lead_events (lead_id, user_id, type, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(leadId, userId ?? null, type, content ?? null, now());
}

function findExisting(db, { phone, email }) {
  const key = phoneKey(phone);
  if (key) {
    // El más reciente: si un cliente ya tiene una oportunidad nueva, el contacto se suma a esa.
    const byPhone = db.prepare('SELECT * FROM leads WHERE phone_key = ? ORDER BY id DESC LIMIT 1').get(key);
    if (byPhone) return byPhone;
  }
  if (email) {
    return db.prepare('SELECT * FROM leads WHERE email = ? ORDER BY id DESC LIMIT 1').get(String(email).trim()) || null;
  }
  return null;
}

// Nombre de campaña tal como está en la lista (sin importar mayúsculas). Si no existe y se permite, se agrega.
function campaignName(db, value, { create = false } = {}) {
  const name = value == null ? '' : String(value).trim().slice(0, 120);
  if (!name) return null;
  const found = db.prepare("SELECT name FROM catalog_items WHERE kind = 'campana' AND name = ? COLLATE NOCASE").get(name);
  if (found) return found.name;
  if (!create) throw new Error('Esa campaña no está en la lista');
  db.prepare("INSERT INTO catalog_items (kind, name) VALUES ('campana', ?)").run(name);
  return name;
}

/**
 * Alta de un lead (formulario o captura manual). Si el contacto ya existe no se duplica:
 * se registra el nuevo mensaje en su historial y, si estaba declinado o vendido, se reabre como nuevo
 * (conservando su perfil) para que ventas lo vea.
 */
// Nombres escritos todo en minúsculas o todo en mayúsculas ("laura GÓMEZ" no; "laura gomez" sí) quedan como "Laura Gomez".
const LOWER_WORDS = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e', 'da', 'van', 'von']);
function niceName(name) {
  if (!name) return name;
  const s = name.replace(/\s+/g, ' ').trim();
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return s;
  return s.toLowerCase().split(' ').map((w, i) => (i > 0 && LOWER_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

// Aviso para el gerente (Equipo hoy). kind: 'duplicado' (mismo teléfono o correo), 'posible' (mismo nombre), 'cliente' (ya compró).
function notify(db, leadId, kind, text) {
  db.prepare('INSERT INTO notifications (created_at, kind, lead_id, text) VALUES (?, ?, ?, ?)').run(now(), kind, leadId, text);
}
const ownerName = (db, userId) => (userId ? db.prepare('SELECT name FROM users WHERE id = ?').get(userId)?.name : null);

function ingestLead(db, data) {
  const clean = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, 2000));
  const lead = {
    name: niceName(clean(data.name)), phone: clean(data.phone), email: clean(data.email)?.toLowerCase() ?? null,
    campaign: clean(data.campaign), message: clean(data.message), source: data.source,
    channel_id: data.channel_id || null, product_id: data.product_id || null,
    utm_source: clean(data.utm_source), utm_medium: clean(data.utm_medium), utm_content: clean(data.utm_content),
  };
  if (!lead.phone && !lead.email) throw new Error('Se necesita teléfono o email');

  const existing = findExisting(db, lead);
  // Un cliente que ya compró y vuelve a escribir es una oportunidad nueva: no se toca su venta, su postventa ni su renovación.
  const repeatOf = existing && existing.status === 'vendido' ? existing : null;
  if (existing && !repeatOf) {
    const reopen = ['declinado', 'vendido'].includes(existing.status);
    db.prepare(`UPDATE leads SET
        name = COALESCE(name, ?), phone = COALESCE(phone, ?), phone_key = COALESCE(phone_key, ?),
        email = COALESCE(email, ?), campaign = COALESCE(?, campaign),
        channel_id = COALESCE(channel_id, ?), product_id = COALESCE(?, product_id),
        utm_source = COALESCE(?, utm_source), utm_medium = COALESCE(?, utm_medium), utm_content = COALESCE(?, utm_content),
        recontact_at = CASE WHEN ? THEN NULL ELSE recontact_at END,
        silent_streak = 0, -- volvió a escribir: ya no está "callado"
        status = ?, updated_at = ? WHERE id = ?`)
      .run(lead.name, lead.phone, phoneKey(lead.phone), lead.email, lead.campaign, lead.channel_id, lead.product_id,
        lead.utm_source, lead.utm_medium, lead.utm_content, reopen ? 1 : 0,
        reopen ? (existing.profile === 'cumple' ? 'nuevo_perfil' : 'nuevo') : existing.status, now(), existing.id);
    addEvent(db, existing.id, data.userId, 'contacto',
      `Nuevo contacto por ${LABELS[lead.source] || lead.source}${lead.campaign ? ` (${lead.campaign})` : ''}${lead.message ? `: ${lead.message}` : ''}`);
    if (reopen) addEvent(db, existing.id, data.userId, 'estado', `Reabierto (estaba ${existing.status})`);
    // Se queda con quien ya lo tenía; el gerente se entera (y de quién lo intentó registrar, si fue a mano).
    const owner = ownerName(db, existing.assigned_to);
    const by = data.userId && data.userId !== existing.assigned_to ? ownerName(db, data.userId) : null;
    if (data.notifyDuplicate !== false) notify(db, existing.id, 'duplicado', `${existing.name || lead.name || lead.phone || lead.email} llegó de nuevo por ${LABELS[lead.source] || lead.source}`
      + `${by ? ` (lo registró ${by})` : ''}. ${owner ? `Se quedó con ${owner}, que ya lo atendía.` : 'Sigue sin asignar.'}`);
    return { id: existing.id, created: false };
  }

  const ts = now();
  const { lastInsertRowid } = db.prepare(`INSERT INTO leads
      (name, phone, phone_key, email, source, campaign, message, channel_id, product_id,
       utm_source, utm_medium, utm_content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(lead.name, lead.phone, phoneKey(lead.phone), lead.email, lead.source, lead.campaign, lead.message,
      lead.channel_id, lead.product_id, lead.utm_source, lead.utm_medium, lead.utm_content, ts, ts);
  const id = Number(lastInsertRowid);
  addEvent(db, id, data.userId, 'creado', `Lead recibido por ${LABELS[lead.source] || lead.source}`);
  if (repeatOf) {
    // Se queda con el vendedor que ya lo atendió (si sigue activo): conoce al cliente.
    const seller = db.prepare("SELECT id, name FROM users WHERE id = ? AND active = 1 AND (role = 'vendedor' OR can_sell = 1)").get(repeatOf.assigned_to);
    db.prepare('UPDATE leads SET name = COALESCE(name, ?), email = COALESCE(email, ?), product_id = COALESCE(product_id, ?) WHERE id = ?')
      .run(repeatOf.name, repeatOf.email, repeatOf.product_id, id);
    addEvent(db, id, data.userId, 'contacto', `Ya es cliente: compró antes (lead #${repeatOf.id}). Esta es una oportunidad nueva.`);
    addEvent(db, repeatOf.id, data.userId, 'contacto', `Volvió a escribir${lead.message ? `: ${lead.message}` : ''}. Se abrió una oportunidad nueva (lead #${id}).`);
    if (seller) {
      db.prepare('UPDATE leads SET assigned_to = ?, assigned_at = ? WHERE id = ?').run(seller.id, ts, id);
      addEvent(db, id, null, 'asignacion', `Asignado a ${seller.name} (ya era su cliente)`);
      db.onAssign?.(id, seller.id, data.userId);
    }
    notify(db, id, 'cliente', `${repeatOf.name || lead.name || lead.phone} ya era cliente y volvió a escribir: oportunidad nueva${seller ? ` con ${seller.name}` : ''}.`);
  } else if (lead.name && lead.name.includes(' ')) {
    // Mismo nombre completo con otro teléfono o correo: no se junta (puede ser otra persona), pero se avisa para revisarlo.
    const twin = db.prepare(`SELECT id, assigned_to FROM leads WHERE id != ? AND lower(name) = lower(?) ORDER BY id DESC LIMIT 1`).get(id, lead.name);
    if (twin) {
      const owner = ownerName(db, twin.assigned_to);
      addEvent(db, id, null, 'contacto', `Posible duplicado: ya existe otro contacto con el mismo nombre (lead #${twin.id}).`);
      notify(db, id, 'posible', `Posible duplicado: ${lead.name} llegó con otro teléfono o correo y ya existe uno con ese nombre${owner ? ` (lo atiende ${owner})` : ''}. Revisa si es la misma persona.`);
    }
  }
  return { id, created: true, repeat_of: repeatOf?.id };
}

const ACTIVE = "('nuevo', 'nuevo_perfil', 'cotizando')";

// Carga de cada vendedor activo: leads en curso, pendientes vencidos y cuántos recibió en los últimos 7 días.
function workload(db) {
  const sellers = db.prepare(`SELECT u.id, u.name,
      COUNT(CASE WHEN l.status IN ${ACTIVE} THEN 1 END) AS activos,
      COUNT(CASE WHEN l.status IN ('nuevo', 'nuevo_perfil') THEN 1 END) AS por_cotizar,
      COUNT(CASE WHEN l.status = 'cotizando' THEN 1 END) AS cotizando,
      COUNT(CASE WHEN l.assigned_at >= ? THEN 1 END) AS asignados_semana
    FROM users u LEFT JOIN leads l ON l.assigned_to = u.id
    WHERE (u.role = 'vendedor' OR u.can_sell = 1) AND u.active = 1 GROUP BY u.id ORDER BY u.name`).all(new Date(Date.now() - 7 * FOLLOWUP.DAY).toISOString());
  const vencidos = {};
  for (const l of db.prepare(`SELECT * FROM leads WHERE assigned_to IS NOT NULL AND status IN ${ACTIVE}`).all()) {
    const a = FOLLOWUP.nextAction(l);
    if (a && FOLLOWUP.dayDiff(a.due) < 0) vencidos[l.assigned_to] = (vencidos[l.assigned_to] || 0) + 1;
  }
  sellers.forEach((s) => { s.vencidos = vencidos[s.id] || 0; });
  return sellers;
}

// A quién le toca: el vendedor con menos leads en curso; si empatan, el que recibió menos esta semana.
function suggestSeller(db) {
  return [...workload(db)].sort((a, b) => a.activos - b.activos || a.asignados_semana - b.asignados_semana || a.id - b.id)[0] || null;
}

function assignTo(db, leadId, seller, userId, how) {
  const ts = now();
  db.prepare('UPDATE leads SET assigned_to = ?, assigned_at = ?, updated_at = ? WHERE id = ?').run(seller.id, ts, ts, leadId);
  addEvent(db, leadId, userId, 'asignacion', `${how} a ${seller.name}`);
  db.onAssign?.(leadId, seller.id, userId); // notificación al celular de quien lo recibe
}

// Asignación automática al vendedor con menos carga. Está apagada salvo que se encienda en Asignación.
// Con una sola persona que atiende leads no hay nada que decidir: se le asigna siempre, aunque el reparto esté apagado.
// Si nadie tiene la función de asignar (no hay Asignador ni "También asigna leads"), también se reparte solo: nadie lo haría.
function autoAssign(db, leadId) {
  const sellers = workload(db);
  const nobodyAssigns = !db.prepare("SELECT 1 FROM users WHERE active = 1 AND (role = 'operador' OR can_assign = 1)").get();
  if (getSetting(db, 'auto_assign') !== '1' && sellers.length !== 1 && !nobodyAssigns) return null;
  const lead = db.prepare('SELECT l.assigned_to, u.active FROM leads l LEFT JOIN users u ON u.id = l.assigned_to WHERE l.id = ?').get(leadId);
  if (!lead || (lead.assigned_to && lead.active)) return null;
  const next = sellers.length === 1 ? sellers[0] : suggestSeller(db);
  if (!next) return null;
  assignTo(db, leadId, next, null, 'Asignado automáticamente');
  return next.name;
}

// Reparte todos los leads en curso sin dueño, uno por uno, siempre al de menor carga.
function balanceUnassigned(db, userId) {
  const ids = db.prepare(`SELECT id FROM leads WHERE assigned_to IS NULL AND status IN ${ACTIVE} ORDER BY created_at`).all();
  let n = 0;
  for (const { id } of ids) {
    const next = suggestSeller(db);
    if (!next) break;
    assignTo(db, id, next, userId, 'Asignado por carga pareja');
    n++;
  }
  return n;
}

/**
 * Aplica cambios de estado/perfil manteniéndolos coherentes:
 * - pasar a "nuevo_perfil" marca el perfil como "cumple"
 * - marcar "cumple" a un lead en "nuevo" lo pasa a "nuevo_perfil" (y al revés)
 * El perfil nunca se borra al declinar: es lo que permite recuperar leads para otras campañas.
 */
function resolveStatusProfile(current, changes) {
  let status = changes.status ?? current.status;
  let profile = changes.profile ?? current.profile;
  if (!STATUSES.includes(status)) throw new Error('Estado inválido');
  if (!PROFILES.includes(profile)) throw new Error('Perfil inválido');

  if (changes.status === 'nuevo_perfil') profile = 'cumple';
  if (status === 'nuevo' && profile === 'cumple') status = 'nuevo_perfil';
  if (status === 'nuevo_perfil' && profile !== 'cumple') status = 'nuevo';
  return { status, profile };
}

// Cuando un vendedor se desactiva o deja de ser vendedor, sus leads en curso quedan sin asignar para repartirlos.
function releaseLeads(db, userId, byUserId, name) {
  const ids = db.prepare(`SELECT id FROM leads WHERE assigned_to = ? AND status IN ${ACTIVE}`).all(userId);
  const ts = now();
  for (const { id } of ids) {
    db.prepare('UPDATE leads SET assigned_to = NULL, assigned_at = NULL, updated_at = ? WHERE id = ?').run(ts, id);
    addEvent(db, id, byUserId, 'asignacion', `Quedó sin vendedor: ${name} ya no está activo`);
  }
  return ids.length;
}

module.exports = { notify, niceName, releaseLeads, ingestLead, campaignName, autoAssign, workload, suggestSeller, balanceUnassigned, addEvent, resolveStatusProfile, now };
