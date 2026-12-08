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
| `propiedad` | `catalog_items` de tipo producto (hoy solo `name` y `budget`): ahí se agregan código, precio, zona y demás |
| notificación al asesor | `src/push.js` (Web Push) y los avisos de `notify()` en `src/leads.js` |
| asignación round-robin | `autoAssign` en `src/leads.js` |
| horario de atención | setting `work_hours` (`businessMinutes` en `followup.js`) |
| tiempo sin respuesta del asesor | el SLA actual es de 15 minutos hábiles (`SLA_MINUTES`) |
| scheduler | no hay; el único `setInterval` es el respaldo en `src/server.js` |
| storage de archivos | no hay; todo está en SQLite |

### Decisiones abiertas (preguntarle al dueño antes de construir)

1. **Multi-empresa.** Hoy cada instalación es una sola empresa: una base de datos, con la configuración en `settings`. La especificación pide `inmobiliaria_id` en todo y un webhook compartido que se enruta por `phone_number_id`. Hay dos caminos: seguir con una instalación por inmobiliaria (la configuración de WhatsApp va en `settings`, sin `inmobiliaria_id`) o convertir el CRM entero a multi-empresa, que toca todas las tablas y rutas.
2. **Reasignación automática.** La regla vigente del dueño es que solo el gerente cambia el asesor de un lead y que todo queda en el historial. La regla de rescate (reasignar a los 10 minutos) es una excepción hecha por el sistema: tiene que quedar registrada en el historial del lead. También hay que decidir si cuentan 10 minutos naturales o los 15 hábiles del SLA actual.
3. **Clasificación 🔥🟡🔵.** No existe. Ya existe "cumple perfil" (`reQualifies`). Hay que decidir si la clasificación convive con eso o lo reemplaza.
4. **Datos del cliente en el LLM gratuito.** Revisar los términos del plan gratuito del proveedor antes de mandarle conversaciones reales; el uso de datos para entrenamiento puede cambiar entre el plan gratuito y el de pago. Verificarlo, no suponerlo.

### Reglas del proyecto que aplican también a este módulo

- Las rutas de escritura son síncronas y corren dentro de una transacción (`src/tx.js`); una respuesta con estatus 400 o mayor deshace todo. Las llamadas externas (Meta, LLM) van fuera de la transacción, igual que el envío de push en `src/push.js`.
- `public/followup.js` se comparte entre servidor y cliente: ahí van las etiquetas y las reglas de etapa.
- Nada de librerías no oficiales de WhatsApp.
- Cada cambio lleva prueba en `test/`.
