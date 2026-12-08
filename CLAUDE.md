# Maass Leads: guía de desarrollo

## Módulo WhatsApp + IA

La especificación completa está en `docs/modulo-whatsapp-ia.md`. Esa especificación se escribió suponiendo un CRM que no es exactamente este. Antes de implementar cualquier parte, aplica estos ajustes.

### Lo que ya existe con otro nombre (extender, no duplicar)

| La especificación dice | En este código es |
|---|---|
| `prospecto` | tabla `leads` |
| `cita` | columnas de `leads`: `appt_at`, `appt_state`, `appt_set_at`, `appt_done_at`; se agenda con el toque `cita_agendada` |
| `usuario/asesor`, supervisor | tabla `users`; el supervisor es el rol `gerente` (también `admin`) |
| `forma_pago` | `credit_types` (varias opciones; incluye `contado`) en `public/followup.js` → `CREDIT_TYPES` |
| `precalificado`, `monto_aprobado` | `credit_status` (`no_sabe`, `tramite`, `precalificado`, `aprobado`) y `budget_amount` |
| `tiene_enganche`, `monto_enganche` | `down_payment` |
| `plazo_compra` | `start_window` (`mes`, `trimestre`, `despues`). Si hacen falta más opciones, amplía esta columna en vez de crear otra |
| `origen` | `source` + `channel_id` + `campaign` |
| `propiedad` | `catalog_items` de tipo producto (hoy `name` y `price`; el asistente detecta el producto por su nombre en el mensaje): ahí se agregarían zona, recámaras y demás |
| notificación al asesor | `src/push.js` (Web Push) y los avisos de `notify()` en `src/leads.js` |
| asignación round-robin | `autoAssign` en `src/leads.js` |
| horario de atención | setting `work_hours` (`businessMinutes` en `followup.js`) |
| tiempo sin respuesta del asesor | el SLA actual es de 15 minutos hábiles (`SLA_MINUTES`) |
| scheduler | `setInterval` en el arranque de `src/server.js` (respaldo y la revisión de WhatsApp) |
| storage de archivos | no hay; todo está en SQLite (los archivos de WhatsApp se piden a Meta al momento) |

### Cómo quedó acoplado (fase 1, en `src/whatsapp.js`)

1. **Una instalación por empresa.** La conexión de WhatsApp y del asistente va en `settings` (Configuración › Formulario y WhatsApp). No hay `inmobiliaria_id`. Los secretos (token, clave secreta de la app, clave de IA) nunca se mandan al navegador.
2. **Sin reasignación automática.** Si el vendedor no contesta en el SLA de siempre (15 min hábiles, contados desde la asignación), se avisa al gerente en Equipo hoy y a su celular (`tick()`, cada minuto). Cambiar de asesor lo sigue decidiendo el gerente y queda en el historial.
3. **Sin 🔥🟡🔵.** El asistente solo llena las preguntas de perfil del giro (bienes raíces: `credit_types`, `credit_status`, `budget_amount`, `down_payment`, `start_window`; otros giros: el perfil rápido). No mueve la etapa ni marca "contestó"; eso lo hace el vendedor con sus toques. No pisa lo que el vendedor ya capturó.
4. **IA gratuita:** Gemini o Groq, a elegir en Configuración; con `config.llm` se cambia en pruebas. Pendiente que el dueño revise los términos de uso de datos del plan gratuito.
5. **Archivos** (fotos, audios, documentos): no se guardan; se piden a Meta al abrirlos (`/api/whatsapp/media/:id`).
6. **Notificaciones:** se mantiene la regla del dueño (solo cuando llega un lead). Los mensajes nuevos se ven en la pestaña WhatsApp con contador.

Pendiente para fases siguientes: plantillas fuera de la ventana de 24 h, enviar archivos desde la bandeja, alerta de ventana por cerrar, asistente que siga contestando dudas después del perfilado, tablero del supervisor.

### Reglas del proyecto que aplican también a este módulo

- Las rutas de escritura son síncronas y corren dentro de una transacción (`src/tx.js`); una respuesta con estatus 400 o mayor deshace todo. Las llamadas externas (Meta, LLM) van fuera de la transacción, igual que el envío de push en `src/push.js`.
- `public/followup.js` se comparte entre servidor y cliente: ahí van las etiquetas y las reglas de etapa.
- Nada de librerías no oficiales de WhatsApp.
- Cada cambio lleva prueba en `test/`.
