# Moodle MCP + Bot de Telegram

Monorepo en TypeScript que conecta **Moodle** (compatible con inicio de sesión institucional **SSO**) con un **servidor MCP local** (para Antigravity, Claude Desktop, Cursor u otros clientes MCP) y un **Bot de Telegram con agente IA y recordatorios automáticos**.

---

## Características principales

- **Consulta académica completa**: lista materias activas u ocultas, secciones, recursos, tareas, calificaciones, foros y mensajería interna. Los cursos pueden referenciarse por ID numérico o por nombre parcial (sin importar acentos ni mayúsculas).
- **Investigación de tareas y lectura de archivos**: convierte descripciones HTML de Moodle a Markdown limpio y descarga + extrae texto de archivos adjuntos **PDF** (`unpdf`), **DOCX** (`mammoth`), **HTML** (`cheerio` + `turndown`), código fuente y texto plano.
- **Recordatorios automáticos y personalizados**: motor con `node-cron` + base de datos SQLite local (`node:sqlite` en modo WAL) que notifica por Telegram antes de cada vencimiento (por defecto `72h`, `24h` y `3h` antes) evitando duplicados, además de recordatorios personalizados creados desde MCP o Telegram.
- **Escritura segura en 2 pasos obligatorios (TTL de 10 minutos)**:
  - Ninguna entrega, mensaje ni publicación en foro se ejecuta directamente.
  - Los archivos de entrega se suben primero al *draft area* de Moodle (`/webservice/upload.php`) y generan un `confirmationId` guardado en SQLite.
  - En el **servidor MCP**: patrón obligatorio `moodle_prepare_*` → `moodle_confirm_*`.
  - En el **Bot de Telegram**: botones inline `[💾 Guardar borrador]`, `[📤 Entregar definitivo]`, `[✅ Enviar mensaje]`, `[✅ Publicar en foro]` y `[❌ Cancelar]`.
- **Compatible con SSO institucional**: asistente interactivo para obtener el token oficial de *Moodle mobile web service* en campuses con Microsoft, Google o SAML.

---

## Requisitos previos

- **Node.js `>= 22.5`** (requerido por el módulo nativo `node:sqlite`).
- **Campus Moodle** con *Moodle mobile web service* habilitado.
- *(Opcional, solo para el Bot de Telegram)* Token de `@BotFather`, tu ID numérico de `@userinfobot` y una API key de **Google Gemini**, **OpenAI** o **Anthropic**.

---

## Arquitectura del Monorepo

```text
Moodle MCP/
├── packages/
│   ├── moodle-core/       # Cliente REST + subida multipart, parsers, SQLite local, SSO y confirmación en 2 pasos
│   ├── mcp-server/        # Servidor MCP oficial (@modelcontextprotocol/sdk) por stdio (24 herramientas + 2 recursos)
│   └── telegram-bot/      # Bot de Telegram (grammY) + Agente IA (Vercel AI SDK) + Scheduler (node-cron)
├── scripts/
│   ├── moodle-sso-auth.ts # Asistente interactivo para obtener y validar el token SSO
│   ├── moodle-probe.ts    # Diagnóstico del campus y capacidades Web Service disponibles
│   └── smoke-test.ts      # Prueba en vivo contra tu Moodle (cursos, pendientes, tareas y mensajes)
├── data/
│   └── moodle-mcp.db      # Base de datos SQLite local (generada automáticamente)
├── .env.example           # Plantilla de variables de entorno
└── package.json           # Workspaces y scripts del monorepo
```

### Base de datos local (`data/moodle-mcp.db`)

Gestionada con `node:sqlite` (WAL habilitado) con 4 tablas:
- `courses_cache`: caché local de materias para búsquedas rápidas por nombre.
- `custom_reminders`: recordatorios personalizados compartidos entre el servidor MCP y el bot de Telegram.
- `sent_notifications`: registro antispam de alertas ya enviadas por evento y umbral.
- `pending_confirmations`: cola persistente de acciones sensibles pendientes de aprobación (`pending`, `confirmed`, `cancelled`, `expired`).

---

## Puesta en marcha (Paso a paso)

### 1. Instalar dependencias y compilar

```bash
npm install
npm run build
```

### 2. Configurar variables de entorno y token SSO

Copia `.env.example` a `.env` o ejecuta directamente el asistente interactivo SSO:

```bash
npm run auth:sso
```

El asistente soporta los dos métodos oficiales para campuses con **SSO (Microsoft / Google / SAML)**:
1. **Método A**: entrar a `https://<tu-moodle>/user/managetoken.php` y copiar la clave de *Moodle mobile web service*.
2. **Método B**: iniciar el flujo oficial `admin/tool/mobile/launch.php`, autenticarte en el navegador y pegar el enlace `moodlemobile://token=...` para extraer el token automáticamente.

Verifica las funciones Web Service habilitadas en tu campus y prueba la lectura en vivo:

```bash
npm run probe
npx tsx scripts/smoke-test.ts
```

### 3. Conectar el Servidor MCP (Antigravity / Claude Desktop / Cursor)

Después de ejecutar `npm run build`, registra el servidor MCP apuntando a `packages/mcp-server/dist/index.js`.

> `@moodle-mcp/core` carga automáticamente el archivo `.env` desde la raíz del monorepo y resuelve `MOODLE_DB_PATH` de forma relativa al proyecto, aunque también puedes pasar o sobreescribir variables en `env`.

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["c:/Users/LENOVO/Documents/proyectos/Moodle MCP/packages/mcp-server/dist/index.js"],
      "env": {
        "MOODLE_BASE_URL": "https://tu-campus.edu",
        "MOODLE_TOKEN": "tu_token_aqui",
        "MOODLE_DB_PATH": "c:/Users/LENOVO/Documents/proyectos/Moodle MCP/data/moodle-mcp.db",
        "TIMEZONE": "America/Caracas"
      }
    }
  }
}
```

### 4. Levantar el Bot de Telegram y Recordatorios

1. Crea un bot en Telegram con `@BotFather` y copia el token en `TELEGRAM_BOT_TOKEN`.
2. Obtén tu ID numérico con `@userinfobot` y colócalo en `TELEGRAM_ALLOWED_USER_ID` (el bot bloqueará cualquier mensaje de otros usuarios).
3. Configura el proveedor y modelo de IA en `.env` (`LLM_PROVIDER`, `LLM_MODEL` y su API key).
4. Inicia el bot:

```bash
npm run bot
```

---

## Variables de entorno (`.env`)

| Variable | Requerida | Valor por defecto | Descripción |
| :--- | :---: | :--- | :--- |
| `MOODLE_BASE_URL` | Sí | — | URL base del campus Moodle (sin barra final) |
| `MOODLE_TOKEN` | Sí | — | Token del servicio Web Service (`moodle_mobile_app`) |
| `MOODLE_SERVICE` | No | `moodle_mobile_app` | Nombre del servicio Web Service de Moodle |
| `MOODLE_DB_PATH` | No | `./data/moodle-mcp.db` | Ruta de la base de datos SQLite local |
| `TIMEZONE` | No | `UTC` | Zona horaria IANA para fechas y recordatorios (ej. `America/Caracas`) |
| `TELEGRAM_BOT_TOKEN` | Bot | — | Token del bot obtenido en `@BotFather` |
| `TELEGRAM_ALLOWED_USER_ID` | Bot | — | ID numérico de Telegram autorizado a usar el bot |
| `LLM_PROVIDER` | No | `google` | Proveedor de IA para el agente: `google`, `openai` o `anthropic` |
| `LLM_MODEL` | No | `gemini-3.5-flash-lite` | Modelo del proveedor elegido |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Según LLM | — | API key de Google Gemini (si `LLM_PROVIDER=google`) |
| `OPENAI_API_KEY` | Según LLM | — | API key de OpenAI (si `LLM_PROVIDER=openai`) |
| `ANTHROPIC_API_KEY` | Según LLM | — | API key de Anthropic (si `LLM_PROVIDER=anthropic`) |
| `REMINDER_CRON` | No | `*/15 * * * *` | Expresión cron de revisión de recordatorios |
| `REMINDER_THRESHOLDS_HOURS` | No | `72,24,3` | Horas de antelación para alertas automáticas (separadas por coma) |

---

## Referencia del Servidor MCP

El servidor se ejecuta sobre `stdio` (con logs exclusivamente en `stderr`) y expone **2 recursos** y **24 herramientas**.

### Recursos MCP (2)

| Recurso | URI | Descripción |
| :--- | :--- | :--- |
| `courses` | `moodle://courses` | JSON con las materias activas del estudiante |
| `upcoming` | `moodle://upcoming` | JSON con los pendientes próximos (14 días) |

### Herramientas MCP (24)

#### Lectura e investigación (10)
| Herramienta | Descripción |
| :--- | :--- |
| `moodle_get_profile` | Perfil del estudiante conectado e información del campus |
| `moodle_get_courses` | Lista materias inscritas (`includeHidden` opcional) |
| `moodle_get_course_contents` | Secciones, temas, actividades y URLs de archivos de una materia |
| `moodle_read_course_file` | Descarga un archivo (PDF, DOCX, HTML, código, TXT) y extrae su texto limpio |
| `moodle_get_upcoming_deadlines` | Lista pendientes y entregas próximas ordenadas por fecha límite |
| `moodle_get_assignments` | Lista tareas de todas las materias o filtradas por materia / próximas |
| `moodle_get_assignment_details` | Enunciado completo, adjuntos, estado de entrega y feedback de una tarea |
| `moodle_get_grades` | Calificaciones y retroalimentación de una materia |
| `moodle_get_course_forums` | Lista los foros de una materia |
| `moodle_get_forum_discussions` | Lee publicaciones y avisos recientes de un foro |

#### Mensajería — Lectura y búsqueda (3)
| Herramienta | Descripción |
| :--- | :--- |
| `moodle_get_conversations` | Lista tus conversaciones de mensajería interna en Moodle |
| `moodle_get_conversation_messages` | Lee mensajes recientes de una conversación |
| `moodle_search_users` | Busca profesores o compañeros por nombre para obtener su `userId` |

#### Recordatorios personalizados (3)
| Herramienta | Descripción |
| :--- | :--- |
| `moodle_list_reminders` | Lista recordatorios personalizados guardados en SQLite |
| `moodle_create_reminder` | Crea un recordatorio para una fecha/hora ISO 8601 (notificado en Telegram) |
| `moodle_delete_reminder` | Elimina un recordatorio personalizado por ID (`rem_...`) |

#### Escritura segura en 2 pasos y gestión de confirmaciones (8)
| Herramienta | Descripción |
| :--- | :--- |
| `moodle_prepare_assignment_submission` | **Paso 1**: sube archivos al draft area y genera un `confirmationId` |
| `moodle_confirm_assignment_submission` | **Paso 2**: guarda como borrador o entrega definitivamente una tarea preparada |
| `moodle_prepare_message` | **Paso 1**: prepara un mensaje interno y devuelve vista previa + `confirmationId` |
| `moodle_confirm_send_message` | **Paso 2**: envía el mensaje previamente preparado |
| `moodle_prepare_forum_reply` | **Paso 1**: prepara una respuesta en un foro y genera un `confirmationId` |
| `moodle_confirm_forum_reply` | **Paso 2**: publica la respuesta en el foro |
| `moodle_list_pending_actions` | Lista acciones pendientes esperando confirmación |
| `moodle_cancel_pending_action` | Cancela una acción pendiente antes de ejecutarse |

---

## Uso del Bot de Telegram

### Comandos rápidos

| Comando | Descripción |
| :--- | :--- |
| `/start` o `/help` | Muestra la bienvenida y el resumen de comandos |
| `/pendientes` | Lista las entregas próximas de los siguientes 14 días |
| `/materias` | Lista tus materias activas con su ID y nombre corto |
| `/recordatorios` | Muestra tus recordatorios personalizados pendientes |
| `/chequear` | Ejecuta inmediatamente una revisión del motor de alertas |
| `/limpiar` | Reinicia el historial de conversación y limpia archivos adjuntos en espera |

### Lenguaje natural y entrega de archivos

- Puedes escribir libremente al agente (por ejemplo: *"Investiga la tarea 2 de Cálculo y dime qué piden"*, *"¿Cuánto saqué en Redes?"*, *"Recuérdame mañana a las 6pm repasar para el parcial"*).
- Puedes enviar documentos directamente al chat (PDF, DOCX, ZIP, código, etc.); el bot conserva hasta los últimos **5 archivos en espera** y permite asociarlos a una tarea por mensaje o con pie de foto (*caption*).
- Antes de ejecutar entregas o mensajes, el bot envía una tarjeta de resumen con botones inline para elegir entre **Guardar borrador**, **Entregar definitivo**, **Confirmar** o **Cancelar**.

---

## Scripts disponibles

| Comando | Descripción |
| :--- | :--- |
| `npm run build` | Compila los 3 paquetes TypeScript (`core`, `mcp-server`, `telegram-bot`) |
| `npm run typecheck` | Verifica tipos de TypeScript en todo el monorepo sin emitir archivos |
| `npm test` | Ejecuta las pruebas unitarias con Vitest (`moodle-core` y `mcp-server`) |
| `npm run auth:sso` | Asistente interactivo para obtener y validar tu token SSO de Moodle |
| `npm run probe` | Diagnostica la instancia de Moodle y verifica capacidades Web Service |
| `npx tsx scripts/smoke-test.ts` | Ejecuta una prueba en vivo de lectura contra tu Moodle |
| `npm run mcp` | Inicia el servidor MCP compilado (por `stdio`) |
| `npm run mcp:dev` | Inicia el servidor MCP en desarrollo con `tsx` |
| `npm run bot` | Inicia el Bot de Telegram compilado + scheduler de recordatorios |
| `npm run bot:dev` | Inicia el Bot de Telegram en desarrollo con `tsx` |
