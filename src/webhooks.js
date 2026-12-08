const { transactionalRoutes } = require('./tx');
const express = require('express');
const { ingestLead, campaignName, autoAssign } = require('./leads');
const { getSetting } = require('./db');

const pick = (body, ...keys) => {
  for (const k of keys) if (body[k] != null && String(body[k]).trim() !== '') return body[k];
  return null;
};

// Límite por IP del formulario público: un visitante real manda uno o dos; un bot manda cientos.
const FORM_MAX = 20; const FORM_WINDOW_MS = 10 * 60e3;

function webhooksRouter(db, { wa } = {}) {
  const router = transactionalRoutes(express.Router(), db);
  const hits = new Map();
  const tooMany = (ip) => {
    const now = Date.now(); const h = hits.get(ip);
    if (!h || h.start + FORM_WINDOW_MS < now) { hits.set(ip, { start: now, n: 1 }); if (hits.size > 5000) hits.clear(); return false; }
    h.n += 1; return h.n > FORM_MAX;
  };

  // Formularios web, landing pages, Zapier/Make (Meta Lead Ads, Google Ads, etc.)
  router.options('/form', (req, res) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
    }).sendStatus(204);
  });

  router.post('/form', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    const body = req.body || {};
    const key = req.get('x-api-key') || req.query.key || body.key;
    const formKey = getSetting(db, 'form_api_key');
    if (!formKey || key !== formKey) return res.status(401).json({ error: 'Clave inválida' });
    if (tooMany(String(req.get('cf-connecting-ip') || req.ip || ''))) return res.status(429).json({ error: 'Demasiados envíos. Intenta más tarde.' });

    // Campo trampa para bots: si viene lleno, se responde OK pero no se guarda.
    if (body.website) return res.json({ ok: true });

    // Canal y producto se reconocen por nombre (sin importar mayúsculas); si no están en la lista,
    // se agregan al mensaje para no perder el dato.
    const extras = [];
    const byName = (kind, value) => {
      if (!value) return null;
      const item = db.prepare('SELECT id FROM catalog_items WHERE kind = ? AND active = 1 AND name = ? COLLATE NOCASE')
        .get(kind, String(value).trim());
      if (!item) extras.push(`${kind === 'canal' ? 'Se enteró por' : 'Producto'}: ${value}`);
      return item?.id ?? null;
    };
    const channelId = byName('canal', pick(body, 'canal', 'como_se_entero', 'cómo_se_enteró', 'como_nos_conocio'));
    const productId = byName('producto', pick(body, 'producto', 'product'));
    const message = [pick(body, 'mensaje', 'message', 'comentarios'), ...extras].filter(Boolean).join('\n') || null;

    try {
      const result = ingestLead(db, {
        channel_id: channelId,
        product_id: productId,
        source: 'formulario',
        name: pick(body, 'nombre', 'name', 'full_name'),
        phone: pick(body, 'telefono', 'teléfono', 'phone', 'phone_number', 'whatsapp'),
        email: pick(body, 'email', 'correo'),
        message,
        // Una campaña nueva (p. ej. un utm_campaign) se agrega sola a la lista para que marketing le ponga su inversión.
        // El utm_campaign del anuncio manda sobre la campaña fija del formulario.
        campaign: campaignName(db, pick(body, 'utm_campaign', 'campana', 'campaña', 'campaign'), { create: true }),
        utm_source: pick(body, 'utm_source'), utm_medium: pick(body, 'utm_medium'), utm_content: pick(body, 'utm_content', 'anuncio'),
      });
      autoAssign(db, result.id);
      // Nadie lo tiene: se avisa a quienes asignan.
      if (result.created && !db.prepare('SELECT assigned_to FROM leads WHERE id = ?').get(result.id).assigned_to) db.onUnassigned?.(result.id);
      const redirect = pick(body, 'redirect');
      if (redirect && /^https?:\/\//.test(redirect)) return res.redirect(303, redirect);
      res.status(result.created ? 201 : 200).json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // WhatsApp de la empresa (API oficial de Meta). GET: Meta comprueba la dirección con el token de verificación.
  // POST: mensajes y avisos de entrega. Se guarda todo aquí mismo y se responde rápido; el asistente contesta después.
  router.get('/whatsapp', (req, res) => {
    const challenge = wa?.verify(req.query);
    if (challenge == null) return res.sendStatus(403);
    res.type('text').send(challenge);
  });
  router.post('/whatsapp', (req, res) => {
    if (!wa || !wa.validSignature(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(401);
    const todo = wa.receive(req.body);
    res.sendStatus(200);
    setImmediate(() => wa.after(todo));
  });

  return router;
}

module.exports = { webhooksRouter };
