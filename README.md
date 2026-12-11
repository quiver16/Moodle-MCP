# Moodle MCP + Bot de Telegram

Conexión completa entre **Moodle** (compatible con inicio de sesión institucional **SSO** Microsoft / Google / SAML), un **servidor MCP local** (32 herramientas) y un **Bot de Telegram con agente IA, menú interactivo y recordatorios automáticos 24/7**.

---

## Características principales

- **Materias, contenido y búsqueda global**: lista cursos, secciones, módulos, foros, avisos de profesores y busca apuntes/PDFs por palabra clave en todas tus materias a la vez.
- **Investigación de tareas**: lee enunciados completos en Markdown y descarga + extrae texto limpio de adjuntos **PDF, DOCX, HTML, código y TXT** (`unpdf`, `mammoth`, `cheerio`, `turndown`).
- **Analítica académica real**: filtra tareas ya entregadas para mostrarte solo **pendientes accionables**, **vencidas sin entregar**, **carga semanal**, **calificaciones globales**, **briefing diario** y **revisión semanal**.
- **Descarga masiva segura al disco**: baja todos los archivos de una materia con manifiesto **SHA-256** (omite archivos sin cambios, valida el host y nunca sobrescribe archivos editados localmente).
- **Subida de tareas y mensajería segura (2 pasos obligatorios)**:
  - Toda entrega se sube primero al área de borrador (`/webservice/upload.php`) y requiere confirmación explícita.
  - En el **servidor MCP**: patrón `moodle_prepare_*` → `moodle_confirm_*`.
  - En el **Bot de Telegram**: botones inline `[💾 Guardar borrador]`, `[📤 Entregar definitivo]` y `[❌ Cancelar]`.
- **Bot de Telegram proactivo**:
  - Menú nativo de comandos + menú táctil (`/menu`, `/resumen`, `/semanal`, `/pendientes`, `/avisos`, `/notas`, `/materias`, `/recordatorios`, `/chequear`, `/limpiar`).
  - Alertas automáticas antes de cada vencimiento (`72h`, `24h`, `3h`), alertas de **anuncios nuevos** de profesores y **resumen diario matutino** (`DAILY_BRIEFING_CRON`).
  - Recepción de archivos PDF/DOCX enviados por chat para subirlos directo a una tarea.
  - Acceso restringido exclusivamente a tu `TELEGRAM_ALLOWED_USER_ID`.

---

## Arquitectura del Monorepo

- `packages/moodle-core`: Cliente REST de Moodle, subida multipart, parsers de documentos, SQLite nativo (`node:sqlite`, requiere Node 22.5+), asistente SSO, analítica académica, gestor de descargas SHA-256 y confirmación segura en 2 pasos.
- `packages/mcp-server`: Servidor MCP oficial (`@modelcontextprotocol/sdk`) por `stdio` con **32 herramientas** y **2 recursos** (`moodle://courses`, `moodle://upcoming`).
- `packages/telegram-bot`: Bot de Telegram (`grammY`) + Agente IA (`Vercel AI SDK`, soporta **Gemini**, **OpenAI** y **Anthropic**) + `node-cron` + endpoint `/health` listo para Render/Docker.
- `scripts/`: CLI de diagnóstico (`moodle-probe.ts`), asistente SSO (`moodle-sso-auth.ts`) y prueba de solo lectura (`smoke-test.ts`).

---

## Requisitos

- **Node.js 22.5+** (recomendado Node 24+, incluye `node:sqlite` nativo sin compilación C++).
- Tu instancia Moodle debe tener habilitados los **Web Services móviles** (`moodle_mobile_app`).

---

## Instalación y puesta en marcha local

### 1. Clonar, instalar y compilar

```bash
npm install
npm run build
```

### 2. Configurar acceso SSO a tu Moodle

Copia `.env.example` a `.env` o ejecuta el asistente interactivo:

```bash
npm run auth:sso
```

Métodos soportados para campus con **SSO (Microsoft / Google / SAML)**:
1. **Desde tu perfil**: entra a `https://<tu-moodle>/user/managetoken.php` y copia (o reinicia si tu Moodle 4.3+/5.x la oculta) la clave de **`Moodle mobile web service`**.
2. **Flujo SSO oficial**: abre la URL `admin/tool/mobile/launch.php` que genera `npm run auth:sso`, inicia sesión y pega la URL `moodlemobile://token=...` para extraer el token automáticamente.

Verifica las capacidades habilitadas en tu campus:

```bash
npm run probe
```

### 3. Conectar el Servidor MCP (Antigravity / Claude Desktop / Cursor)

Tras ejecutar `npm run build`, registra el servidor MCP apuntando a la ruta absoluta de `packages/mcp-server/dist/index.js`:

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["/ruta/absoluta/a/moodle-mcp/packages/mcp-server/dist/index.js"],
      "env": {
        "MOODLE_BASE_URL": "https://tu-campus.edu",
        "MOODLE_TOKEN": "tu_token_aqui",
        "MOODLE_DB_PATH": "/ruta/absoluta/a/moodle-mcp/data/moodle-mcp.db",
        "TIMEZONE": "America/Caracas"
      }
    }
  }
}
```

### 4. Levantar el Bot de Telegram localmente

1. Crea un bot en Telegram con `@BotFather` y copia el token en `TELEGRAM_BOT_TOKEN` dentro de `.env`.
2. Obtén tu ID numérico con `@userinfobot` y colócalo en `TELEGRAM_ALLOWED_USER_ID`.
3. Configura `LLM_PROVIDER` (`google`, `openai` o `anthropic`), `LLM_MODEL` y tu API key correspondiente.
4. Ejecuta:

```bash
npm run bot
```

---

## Despliegue gratuito 24/7 en Render Free

Este repositorio incluye `Dockerfile` (Node 24) y `render.yaml` listos para **Render** (plan Free, sin tarjeta):

1. Sube el repositorio a GitHub (`.env` está excluido en `.gitignore`; **nunca subas tokens**).
2. En [Render Dashboard](https://dashboard.render.com), crea **New + → Blueprint** (o **Web Service** con runtime **Docker**, plan **Free**) apuntando a tu repo.
3. Configura tus variables secretas en el panel de Render (`MOODLE_BASE_URL`, `MOODLE_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_ID` y tu API key de IA).
4. Para evitar que Render Free duerma el contenedor tras 15 min de inactividad, crea un monitor gratuito en [cron-job.org](https://cron-job.org) haciendo `GET` cada 10 minutos a:
   `https://<tu-servicio>.onrender.com/health`

> **Nota**: Telegram solo permite una instancia haciendo *long polling* por token. Detén tu bot local antes de encender el de Render.

---

## Scripts disponibles

| Comando | Descripción |
| :--- | :--- |
| `npm run auth:sso` | Asistente interactivo para obtener y validar tu token SSO de Moodle |
| `npm run probe` | Diagnostica tu Moodle y verifica qué funciones Web Service están activas |
| `npm run build` | Compila los 3 paquetes TypeScript |
| `npm test` | Ejecuta la suite de pruebas unitarias (Vitest) |
| `npm run mcp` | Inicia el servidor MCP compilado (por `stdio`) |
| `npm run bot` | Inicia el Bot de Telegram + scheduler de recordatorios |

---

## Licencia

[MIT](./LICENSE)
