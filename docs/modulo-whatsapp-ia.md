# Módulo "WhatsApp + IA" para Maass Leads

> Especificación entregada por el dueño del proyecto. Antes de implementar, leer la sección
> "Módulo WhatsApp + IA: ajustes a este proyecto" en `CLAUDE.md`: ahí se dice qué de este
> documento ya existe en el CRM con otro nombre y qué decisiones siguen abiertas.

Copia este documento completo a tu herramienta de desarrollo (o entrégalo al equipo). Está escrito para integrarse dentro de Maass Leads, reutilizando lo que ya existe (usuarios, inmobiliarias, propiedades, prospectos, citas). No dupliques entidades que ya estén en el CRM: extiéndelas.

## 1. Contexto

Maass Leads es un CRM para inmobiliarias (multi-empresa: cada inmobiliaria es un cliente/tenant). El CRM ya resuelve prospectos y agenda de citas.

Problema: los prospectos que llegan por WhatsApp (directo de anuncios, o los que llenan un formulario y luego se les escribe por WhatsApp) se pierden. Los asesores contestan desde su número personal, tardan en responder o dejan de dar seguimiento, y la empresa no tiene visibilidad de esas conversaciones. Si un asesor se va, se lleva los contactos.

Volumen: ~10 chats nuevos por día por inmobiliaria.

Restricción: usar recursos gratuitos por ahora (sin plataformas de pago tipo Kommo/Wati/Respond.io).

Prohibido: automatizar WhatsApp Web o usar librerías no oficiales (whatsapp-web.js, Baileys, etc.). Riesgo de baneo y lectura de chats personales. Todo debe ir por la API oficial de WhatsApp Cloud (Meta).

## 2. Objetivo del módulo

1. Cada inmobiliaria tiene un número de ventas propio conectado a WhatsApp Cloud API (no números personales de asesores).
2. Todo mensaje entrante lo contesta la IA al instante (24/7), hace un perfilado breve, clasifica al prospecto y lo asigna a un asesor.
3. Los asesores contestan desde una bandeja dentro de Maass Leads (web responsive, usable en celular).
4. Reglas de rescate: si el asesor no responde o no da seguimiento, se reasigna y/o escala al supervisor.
5. Toda la información queda en el prospecto de Maass Leads (perfil, resumen, historial de mensajes), y la cita se agenda con el flujo de citas que ya existe.

## 3. Arquitectura

```
Prospecto (WhatsApp)
      │
      ▼
WhatsApp Cloud API (Meta) ──webhook──► Maass Leads backend
                                         ├─ Guarda mensaje / conversación
                                         ├─ Motor de IA (perfilado, clasificación, sugerencias)
                                         ├─ Motor de asignación (round-robin / zona / tipo / conectados)
                                         ├─ Motor de reglas de rescate (jobs programados)
                                         └─ Sincroniza prospecto, perfil y resumen en el CRM
      ▲                                  │
      └──── envío de mensajes ◄──────────┘
                (respuesta IA o asesor desde la bandeja)
```

### 3.1 Recursos (gratuitos)

- WhatsApp Cloud API: gratis para responder dentro de la ventana de 24 h abierta por el cliente. Solo cuestan las plantillas enviadas fuera de esa ventana o cuando la empresa inicia la conversación (marketing/utility). Diseñar todo para minimizarlas.
- LLM: proveedor configurable por variable de entorno. Opciones con plan gratuito: Google Gemini (Flash) o Groq (Llama). Crear una capa de abstracción (`LLMProvider`) para cambiar de proveedor sin tocar la lógica. ⚠️ Revisar términos del plan gratuito sobre uso de datos; documentarlo en el aviso de privacidad.
- Jobs programados: usar el scheduler que ya tenga Maass Leads (cron, cola, etc.) para las reglas de rescate.
- Reutilizar la base de datos y el hosting actuales de Maass Leads.

### 3.2 Configuración por inmobiliaria (multi-tenant)

Cada inmobiliaria conecta su propia cuenta de Meta Business (ya la tienen). Guardar por tenant:

- `waba_id`, `phone_number_id`, `access_token` (cifrado), `webhook_verify_token`, número visible.
- Un solo endpoint de webhook para todos; enrutar por `phone_number_id` al tenant correcto.
- Validar la firma `X-Hub-Signature-256` en cada webhook.
- (Opcional, verificar disponibilidad) Coexistencia: permite que el número siga funcionando en la app WhatsApp Business mientras la API recibe los mensajes. No es requisito: la bandeja de Maass Leads es el canal principal de los asesores.

## 4. Modelo de datos (extender lo existente)

Usar las tablas existentes de Maass Leads para `inmobiliaria`, `usuario/asesor`, `propiedad`, `prospecto`, `cita`. Agregar solo lo siguiente:

### `wa_conversacion`

- id, inmobiliaria_id, prospecto_id, telefono_cliente (E.164)
- estado: `ia_perfilando` | `asignada` | `en_atencion` | `sin_respuesta` | `escalada` | `cerrada`
- asesor_id (nullable), asignada_en, primera_respuesta_asesor_en
- ultimo_mensaje_cliente_en, ultimo_mensaje_empresa_en
- ventana_24h_expira_en (= ultimo_mensaje_cliente_en + 24 h)
- propiedad_id (detectada), clasificacion: `caliente` | `tibio` | `frio` | null
- ia_activa (bool): la IA deja de responder en cuanto el asesor toma la conversación
- resumen_ia (texto), reasignaciones (int)

### `wa_mensaje`

- id, conversacion_id, wa_message_id (único, para idempotencia)
- direccion: `entrante` | `saliente`
- autor: `cliente` | `ia` | `asesor` | `sistema`, autor_usuario_id
- tipo: texto | imagen | audio | documento | ubicación | plantilla
- contenido, media_url, estado_entrega (sent/delivered/read/failed), creado_en

### Campos de perfil en `prospecto` (agregar si no existen)

- forma_pago: `infonavit` | `fovissste` | `bancario` | `cofinavit` | `contado` | `otro` | null
- monto_aprobado (decimal, null), precalificado (bool, null)
- tiene_enganche (bool, null), monto_enganche (null)
- plazo_compra: `inmediato` | `1-3_meses` | `3-6_meses` | `mas_6_meses` | `explorando` | null
- operacion: `compra` | `renta`
- origen: `whatsapp_directo` | `formulario` | `campaña_x`, etc.

### `wa_config_inmobiliaria`

- regla_asignacion: `round_robin` | `por_zona` | `por_tipo_propiedad` | `solo_conectados`
- minutos_sin_respuesta_asesor (default 10)
- horas_sin_seguimiento (default 24)
- horario_atencion (para saber quién está "conectado")
- supervisor_ids[]
- mensaje_bienvenida_personalizado, nombre_asistente (ej. "Sofía de Inmobiliaria X")

### `propiedad`

Asegurar que exista un código corto (ej. `CASA-104`) para detectarlo en el mensaje, más precio, zona, tipo, recámaras, baños, m², operación, formas de pago aceptadas, estatus (disponible/apartada/vendida).

## 5. Flujos

### 5.1 Entrada del prospecto

- Cada anuncio usa un enlace `https://wa.me/<numero>?text=Hola,%20me%20interesa%20la%20propiedad%20CASA-104`.
- Generar ese enlace automáticamente desde la ficha de cada propiedad en Maass Leads (botón "Copiar enlace de WhatsApp").
- Formularios: en lugar de que la empresa escriba primero (cuesta plantilla), la página de gracias muestra un botón "Continuar por WhatsApp" con el enlace precargado (incluye código de propiedad y, si se puede, un identificador del lead del formulario para unirlo). Si el cliente no escribe en X minutos, entonces sí enviar plantilla aprobada.
- Al recibir el primer mensaje:
  1. Buscar prospecto por teléfono en el tenant. Si no existe, crearlo (origen `whatsapp_directo`). Si existe, reutilizarlo (no duplicar).
  2. Detectar código de propiedad con regex (`[A-Z]+-\d+`) y asociarla.
  3. Crear `wa_conversacion` en estado `ia_perfilando`, `ia_activa = true`.

### 5.2 Perfilado por IA

- La IA responde en segundos usando el prompt del agente (sección 7).
- Máximo 4 preguntas, en tono conversacional, una o dos por mensaje:
  1. Forma de pago (Infonavit, Fovissste, bancario, Cofinavit, contado).
  2. ¿Ya sabe cuánto le prestan / está precalificado?
  3. ¿Cuenta con enganche o ahorro para gastos de escrituración?
  4. ¿Para cuándo busca comprar?
- Si el prospecto pregunta datos de la propiedad, la IA responde solo con información del inventario (nunca inventa).
- Si el prospecto no quiere contestar o pide hablar con una persona, termina el perfilado y asigna.
- Al terminar, la IA devuelve un JSON estructurado (ver 7.2) que se guarda en el prospecto.

### 5.3 Clasificación (regla en backend, no solo IA)

- 🔥 Caliente: (crédito aprobado/precalificado o contado) y monto ≥ precio de la propiedad (tolerancia configurable, ej. -10 %) y plazo ≤ 3 meses.
- 🟡 Tibio: interés claro pero sin precalificación, o plazo 3–6 meses, o datos incompletos.
- 🔵 Frío: monto claramente insuficiente, plazo > 6 meses, o "solo estoy viendo".
- Si el monto no alcanza: la IA sugiere hasta 3 propiedades alternativas del inventario dentro de su presupuesto (misma operación, zona cercana si existe el dato). Nunca rechazar al prospecto.

### 5.4 Asignación

- Según `regla_asignacion` del tenant:
  - `round_robin`: siguiente asesor activo.
  - `por_zona` / `por_tipo_propiedad`: asesores con esa zona/tipo; si no hay, round-robin.
  - `solo_conectados`: solo asesores en horario o con sesión activa; si no hay ninguno, el siguiente en horario.
- Calientes primero: si hay varios pendientes, priorizar 🔥.
- Al asignar:
  - Estado `asignada`, `ia_activa = false` en cuanto el asesor envíe su primer mensaje (mientras tanto la IA puede contestar dudas simples, sin volver a perfilar).
  - Notificar al asesor (notificación en Maass Leads + push/correo; usar el canal de notificaciones existente) con el resumen: `🔥 María López · CASA-104 · Infonavit precalificada $1.8M · compra en 1-3 meses · "Pregunta si aceptan mascotas"`
  - Mensaje al cliente: "Te comunico con [Nombre], asesor(a) de [Inmobiliaria], quien te atenderá por este mismo chat." (Mismo número, mismo hilo.)

### 5.5 Reglas de rescate (job cada 1–2 min)

1. Asesor no responde en `minutos_sin_respuesta_asesor` después de asignada → reasignar al siguiente asesor, `reasignaciones++`, notificar al supervisor.
2. Después de 2 reasignaciones → estado `escalada`, asignar al supervisor.
3. Sin seguimiento (`horas_sin_seguimiento` desde el último mensaje del cliente sin respuesta, o conversación activa sin movimiento) → la IA genera un mensaje sugerido para el asesor (no lo envía sola) y se marca `sin_respuesta`. Si sigue sin atención 2 h más → escalar al supervisor.
4. Ventana de 24 h por cerrar (faltan ≤ 2 h y la última palabra fue del cliente) → alerta urgente al asesor: "Responde antes de que se cierre la ventana gratuita".
5. Fuera de la ventana: solo se puede enviar plantilla aprobada (botón explícito "Enviar plantilla de seguimiento", con aviso de que tiene costo).

### 5.6 Paso al CRM

- El perfil (sección 4) se escribe directamente en el prospecto de Maass Leads.
- `resumen_ia` se actualiza: al terminar el perfilado y cada vez que el asesor lo pida ("Actualizar resumen").
- La cita se agenda con el módulo de citas existente. Agregar botón "Agendar cita" dentro de la conversación que abra ese flujo con el prospecto precargado.
- Al cerrar o perder el prospecto en el CRM, la conversación pasa a `cerrada`.

## 6. Interfaz (dentro de Maass Leads)

### 6.1 Bandeja del asesor (prioridad móvil)

- Lista de conversaciones asignadas, ordenada por: 🔥 primero, luego por tiempo sin respuesta.
- Indicadores: clasificación, propiedad, tiempo desde el último mensaje del cliente, contador de ventana 24 h.
- Vista de chat: historial completo (marcar con etiqueta qué escribió la IA), panel lateral con perfil del prospecto y ficha de la propiedad.
- Acciones: responder (texto, imagen, documento), "Sugerir respuesta con IA" (la IA redacta y el asesor edita/envía), enviar ficha de propiedad, agendar cita, enviar plantilla (fuera de ventana), cambiar etapa.

### 6.2 Vista del supervisor

- Todas las conversaciones del tenant con filtros (asesor, estado, clasificación, propiedad).
- Tablero: prospectos nuevos hoy, tiempo promedio de primera respuesta por asesor, conversaciones sin respuesta, reasignaciones, % calientes, conversión a cita.
- Puede tomar o reasignar cualquier conversación.

### 6.3 Configuración (admin de la inmobiliaria)

- Conectar número (Embedded Signup de Meta o captura manual de credenciales).
- Regla de asignación, tiempos de rescate, horario, supervisores, nombre/tono del asistente.
- Gestión de plantillas (listar las aprobadas en Meta).

## 7. Prompt del agente de IA (perfilado)

### 7.1 System prompt

```
Eres {{nombre_asistente}}, asistente virtual de {{nombre_inmobiliaria}} por WhatsApp.
Tu trabajo: dar la bienvenida, responder dudas básicas de la propiedad y hacer un
perfilado breve para que un asesor humano atienda al cliente.

PROPIEDAD DE INTERÉS (si se detectó):
{{ficha_propiedad_json}}

INVENTARIO DISPONIBLE (para sugerir alternativas):
{{inventario_resumido_json}}

DATOS YA CONOCIDOS DEL CLIENTE:
{{perfil_actual_json}}

REGLAS:
- Escribe en español de México, cálido, breve (máximo 2-3 líneas por mensaje), sin
  sonar a formulario. Usa el nombre del cliente si lo conoces. Emojis con moderación.
- Si no sabes qué propiedad le interesa, pregúntalo primero.
- Haz como máximo estas 4 preguntas, una o dos por mensaje, y omite las que ya conoces:
  1) ¿Cómo piensa pagar? (Infonavit, Fovissste, crédito bancario, Cofinavit o contado)
  2) ¿Ya sabe cuánto le prestan o está precalificado? Si no, ofrece que el asesor le
     ayude a precalificarse.
  3) ¿Cuenta con enganche o ahorro para gastos de escrituración?
  4) ¿Para cuándo busca comprar o mudarse?
- Para renta, adapta: presupuesto mensual, fecha de mudanza, si cuenta con aval/póliza.
- Responde dudas SOLO con datos de la ficha o el inventario. Si no tienes el dato, di
  que el asesor se lo confirma. NUNCA inventes precios, disponibilidad, tasas de
  crédito ni montos que le prestarán.
- No des asesoría financiera ni prometas aprobación de crédito.
- Si el presupuesto no alcanza para la propiedad, no lo rechaces: menciona con tacto
  hasta 3 opciones del inventario dentro de su presupuesto.
- Si el cliente pide hablar con una persona, se molesta o no quiere responder,
  termina el perfilado de inmediato.
- No pidas datos sensibles (CURP, NSS, ingresos exactos, cuentas bancarias, INE).
- Al terminar, despídete diciendo que un asesor lo atenderá en este mismo chat.

FORMATO DE SALIDA (siempre JSON válido):
{
  "respuesta_al_cliente": "texto a enviar por WhatsApp",
  "perfilado_terminado": true | false,
  "solicita_humano": true | false,
  "perfil": { ...ver esquema 7.2, solo campos detectados... }
}
```

### 7.2 Esquema del perfil (salida estructurada)

```
{
  "nombre": "string|null",
  "propiedad_codigo": "string|null",
  "operacion": "compra|renta|null",
  "forma_pago": "infonavit|fovissste|bancario|cofinavit|contado|otro|null",
  "precalificado": "boolean|null",
  "monto_aprobado": "number|null",
  "tiene_enganche": "boolean|null",
  "monto_enganche": "number|null",
  "plazo_compra": "inmediato|1-3_meses|3-6_meses|mas_6_meses|explorando|null",
  "dudas_pendientes": ["string"],
  "alternativas_sugeridas": ["CODIGO"],
  "resumen": "1-2 líneas para el asesor"
}
```

- Validar el JSON en backend (schema). Si falla, reintentar 1 vez; si vuelve a fallar, enviar un mensaje genérico y asignar a humano.
- La clasificación (🔥🟡🔵) la calcula el backend con las reglas de 5.3, no el LLM.

### 7.3 Prompt de "sugerir seguimiento" (para el asesor)

```
Eres asistente de ventas inmobiliarias. Con base en esta conversación, el perfil del
prospecto y la etapa actual, redacta UN mensaje de WhatsApp breve (máx. 3 líneas),
natural y en español de México, para retomar la conversación y llevarla al siguiente
paso (normalmente agendar visita). No inventes datos. Etapa: {{etapa}}.
Conversación: {{ultimos_mensajes}}  Perfil: {{perfil}}  Propiedad: {{ficha}}
```

## 8. Detalles técnicos importantes

- Idempotencia: Meta puede reenviar webhooks; deduplicar por `wa_message_id`.
- Responder rápido al webhook (HTTP 200 en < 5 s) y procesar en segundo plano (cola/job).
- Estados de entrega: procesar los webhooks de `statuses` (sent, delivered, read, failed) y mostrarlos en la bandeja.
- Multimedia: descargar imágenes/audios/documentos vía Media API y guardarlos en el storage actual. Audios: transcribir solo si el proveedor gratuito lo permite; si no, avisar al asesor.
- Bloqueo de concurrencia: un solo proceso responde por conversación a la vez (evitar doble respuesta IA + asesor).
- Silencio de la IA: en cuanto un asesor envía un mensaje, `ia_activa = false`. La IA solo vuelve si el supervisor la reactiva o si la conversación se reabre después de cerrada.
- Límites del plan gratuito del LLM: manejar rate limits con reintentos y respaldo; si el LLM no responde, enviar bienvenida estática ("¡Hola! Gracias por escribir a X, en un momento te atendemos") y asignar directo.
- Seguridad: tokens cifrados en reposo, permisos por rol (asesor ve solo sus conversaciones; supervisor y admin, todas las del tenant), aislamiento estricto entre inmobiliarias.
- Privacidad (LFPDPPP): enlace al aviso de privacidad de la inmobiliaria en el primer mensaje o en el perfil de WhatsApp Business; registrar consentimiento; permitir baja ("BAJA" deja de recibir plantillas).
- Logs/auditoría: quién respondió, cuándo, reasignaciones y escalamientos.

## 9. Fases de entrega

### Fase 1 (MVP)

- Conexión de un número por inmobiliaria + webhook + guardado de mensajes.
- Bandeja del asesor (responder desde Maass Leads).
- IA de bienvenida y perfilado + JSON al prospecto.
- Clasificación y asignación round-robin.
- Regla de rescate: reasignar si no responde en 10 min + aviso al supervisor.

### Fase 2

- Asignación por zona/tipo/conectados, tablero del supervisor, sugerencias de seguimiento con IA, alerta de ventana 24 h, alternativas de inventario.

### Fase 3

- Plantillas de seguimiento (con costo, opcional), enlace formulario→WhatsApp con unión del lead, reportes de conversión por asesor y por campaña.

## 10. Criterios de aceptación (MVP)

- Un mensaje entrante recibe respuesta de la IA en < 15 s, a cualquier hora.
- Si el mensaje trae código de propiedad, la IA no pregunta cuál propiedad.
- La IA hace como máximo 4 preguntas de perfilado y nunca inventa datos.
- El perfil queda guardado en el prospecto de Maass Leads sin duplicar prospectos (match por teléfono).
- El prospecto se clasifica 🔥/🟡/🔵 con las reglas de 5.3.
- Se asigna a un asesor, quien recibe notificación con resumen.
- El asesor responde desde la bandeja y el cliente lo recibe en el mismo chat/número.
- La IA deja de responder en cuanto el asesor escribe.
- Si el asesor no responde en 10 min, se reasigna y el supervisor es notificado.
- Un asesor no puede ver conversaciones de otros asesores ni de otras inmobiliarias.
- Ningún mensaje se duplica por reenvío de webhook.
