import http from 'node:http';
import { Bot, InlineKeyboard, type Context } from 'grammy';
import { loadMoodleConfig, MoodleService, type PreparedAction } from '@moodle-mcp/core';
import { loadBotConfig } from './config.js';
import { MoodleTelegramAgent } from './agent/moodle-agent.js';
import { formatDailyBriefingText, ReminderScheduler } from './scheduler/reminder-scheduler.js';

const BOT_COMMANDS = [
  { command: 'menu', description: 'Abrir menú interactivo con botones' },
  { command: 'resumen', description: 'Briefing diario (vencidas, agenda y avisos)' },
  { command: 'semanal', description: 'Revisión semanal, carga académica y notas' },
  { command: 'pendientes', description: 'Ver entregas próximas del calendario' },
  { command: 'avisos', description: 'Últimos anuncios de tus profesores' },
  { command: 'notas', description: 'Calificaciones globales de tus materias' },
  { command: 'materias', description: 'Listar tus materias activas' },
  { command: 'recordatorios', description: 'Ver recordatorios personalizados' },
  { command: 'chequear', description: 'Revisar alertas y avisos nuevos ahora' },
  { command: 'limpiar', description: 'Reiniciar memoria de conversación' },
];

function buildMainMenuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('☀️ Resumen diario', 'menu:resumen')
    .text('📊 Semanal', 'menu:semanal')
    .row()
    .text('📋 Pendientes', 'menu:pendientes')
    .text('📢 Avisos', 'menu:avisos')
    .row()
    .text('🎓 Notas', 'menu:notas')
    .text('📚 Materias', 'menu:materias')
    .row()
    .text('⏰ Recordatorios', 'menu:recordatorios')
    .text('🔍 Chequear alertas', 'menu:chequear');
}

function buildConfirmationKeyboard(action: PreparedAction<unknown>): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (action.actionType === 'assignment_submission') {
    kb.text('💾 Guardar borrador', `act:draft:${action.confirmationId}`)
      .text('📤 Entregar definitivo', `act:final:${action.confirmationId}`)
      .row()
      .text('❌ Cancelar', `act:cancel:${action.confirmationId}`);
  } else if (action.actionType === 'send_message') {
    kb.text('✅ Enviar mensaje', `act:msg:${action.confirmationId}`).text(
      '❌ Cancelar',
      `act:cancel:${action.confirmationId}`
    );
  } else if (action.actionType === 'forum_reply') {
    kb.text('✅ Publicar en foro', `act:forum:${action.confirmationId}`).text(
      '❌ Cancelar',
      `act:cancel:${action.confirmationId}`
    );
  }
  return kb;
}

async function sendLongText(ctx: { reply: (text: string) => Promise<unknown> }, text: string) {
  const MAX = 3900;
  for (let i = 0; i < text.length; i += MAX) {
    await ctx.reply(text.slice(i, i + MAX));
  }
}

async function main() {
  const moodleConfig = loadMoodleConfig();
  const botConfig = loadBotConfig();

  const service = new MoodleService(moodleConfig);
  const bot = new Bot(botConfig.telegramBotToken);
  const agent = new MoodleTelegramAgent(service, botConfig);
  const scheduler = new ReminderScheduler(
    service,
    bot,
    botConfig.allowedUserId,
    botConfig.reminderCron,
    botConfig.reminderThresholdsHours,
    botConfig.dailyBriefingCron
  );

  // Seguridad: solo responder al dueño configurado en TELEGRAM_ALLOWED_USER_ID
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId !== botConfig.allowedUserId) {
      console.warn(`[telegram-bot] Acceso bloqueado a usuario no autorizado: ${userId}`);
      return;
    }
    await next();
  });

  // --- Handlers reutilizables entre comandos y botones del menú ---

  async function handleResumen(ctx: Context) {
    await ctx.replyWithChatAction('typing');
    try {
      const text = await formatDailyBriefingText(service);
      await sendLongText(ctx, text);
    } catch (err) {
      await ctx.reply(`❌ Error generando resumen diario: ${(err as Error).message}`);
    }
  }

  async function handleSemanal(ctx: Context) {
    await ctx.replyWithChatAction('typing');
    try {
      const review = await service.analytics.getWeeklyReview();
      const parts: string[] = ['📊 Revisión Semanal de Moodle'];

      parts.push(
        review.overdueTasks.length > 0
          ? `\n🔴 Vencidas SIN entregar (${review.overdueTasks.length}):\n` +
              review.overdueTasks
                .slice(0, 6)
                .map((t) => `• ${t.name} (${t.courseName})`)
                .join('\n')
          : '\n✅ 0 tareas vencidas sin entregar.'
      );

      if (review.studyLoad.length > 0) {
        parts.push(
          `\n🗓️ Carga académica por semana:\n` +
            review.studyLoad
              .map(
                (w) => `• ${w.weekLabel}: ${w.taskCount} tarea(s) — carga ${w.loadLevel.toUpperCase()}`
              )
              .join('\n')
        );
      }

      if (review.recentAnnouncements7d.length > 0) {
        parts.push(
          `\n📢 Avisos de los últimos 7 días (${review.recentAnnouncements7d.length}):\n` +
            review.recentAnnouncements7d
              .slice(0, 5)
              .map((a) => `• ${a.subject} — ${a.courseName}`)
              .join('\n')
        );
      }

      if (review.gradesOverview.length > 0) {
        parts.push(
          `\n🎓 Resumen de calificaciones:\n` +
            review.gradesOverview
              .map(
                (g) =>
                  `• ${g.courseName}: ${g.courseTotalFormatted ?? '-'} (${g.gradedItemsCount} ítems calificados)`
              )
              .join('\n')
        );
      }

      await sendLongText(ctx, parts.join('\n'));
    } catch (err) {
      await ctx.reply(`❌ Error generando revisión semanal: ${(err as Error).message}`);
    }
  }

  async function handlePendientes(ctx: Context) {
    await ctx.replyWithChatAction('typing');
    const deadlines = await service.getUpcomingDeadlines({ daysAhead: 14 });
    if (deadlines.length === 0) {
      await ctx.reply('🎉 No tienes entregas pendientes en los próximos 14 días.');
      return;
    }
    const lines = deadlines.map((d) => {
      const tag = d.isOverdue ? '⚠️ VENCIDA' : `⏳ ${d.hoursRemaining}h`;
      return `• [${tag}] ${d.name}\n  Materia: ${d.courseName ?? 'N/A'}\n  Fecha: ${d.dueDateFormatted ?? 'N/A'}`;
    });
    await sendLongText(ctx, `📋 Pendientes próximos (14 días):\n\n${lines.join('\n\n')}`);
  }

  async function handleAvisos(ctx: Context) {
    await ctx.replyWithChatAction('typing');
    try {
      const announcements = await service.analytics.getCourseAnnouncements({
        sinceHours: 168,
        limitPerForum: 3,
      });
      if (announcements.length === 0) {
        await ctx.reply('📢 No hay anuncios nuevos de profesores en los últimos 7 días.');
        return;
      }
      const lines = announcements.slice(0, 10).map(
        (a) =>
          `• ${a.subject}\n  Materia: ${a.courseName}\n  Autor: ${a.author ?? 'Profesor'} | ${a.createdFormatted ?? ''}\n  ${a.messageMarkdown.slice(0, 200)}`
      );
      await sendLongText(ctx, `📢 Avisos recientes (últimos 7 días):\n\n${lines.join('\n\n')}`);
    } catch (err) {
      await ctx.reply(`❌ Error consultando avisos: ${(err as Error).message}`);
    }
  }

  async function handleNotas(ctx: Context) {
    await ctx.replyWithChatAction('typing');
    try {
      const overview = await service.analytics.getAllGradesOverview();
      if (overview.length === 0) {
        await ctx.reply('No se encontraron materias para consultar calificaciones.');
        return;
      }
      const lines = overview.map((g) => {
        const recent =
          g.recentGradedItems.length > 0
            ? '\n  ' +
              g.recentGradedItems
                .map((i) => `↳ ${i.name}: ${i.gradeFormatted ?? '-'}`)
                .join('\n  ')
            : '';
        return `• ${g.courseName}\n  Total: ${g.courseTotalFormatted ?? '-'} ${g.courseTotalPercentage ? `(${g.courseTotalPercentage})` : ''}${recent}`;
      });
      await sendLongText(ctx, `🎓 Calificaciones globales:\n\n${lines.join('\n\n')}`);
    } catch (err) {
      await ctx.reply(`❌ Error consultando calificaciones: ${(err as Error).message}`);
    }
  }

  async function handleMaterias(ctx: Context) {
    await ctx.replyWithChatAction('typing');
    const courses = await service.getCourses();
    if (courses.length === 0) {
      await ctx.reply('No se encontraron materias activas.');
      return;
    }
    const lines = courses.map((c) => `• [${c.id}] ${c.fullname} (${c.shortname})`);
    await sendLongText(ctx, `📚 Tus materias:\n\n${lines.join('\n')}`);
  }

  async function handleRecordatorios(ctx: Context) {
    const list = service.listCustomReminders(false);
    if (list.length === 0) {
      await ctx.reply(
        'No tienes recordatorios personalizados pendientes. Los automáticos de Moodle siguen activos.'
      );
      return;
    }
    const lines = list.map(
      (r) => `• [${r.id}] ${r.title} — ${new Date(r.remind_at * 1000).toLocaleString()}`
    );
    await sendLongText(ctx, `⏰ Recordatorios activos:\n\n${lines.join('\n')}`);
  }

  async function handleChequear(ctx: Context) {
    const count = await scheduler.runCheck();
    await ctx.reply(
      count > 0
        ? `✅ Se enviaron ${count} alerta(s) pendiente(s).`
        : '✅ Todo al día, no hay alertas ni avisos nuevos por disparar.'
    );
  }

  // --- Comandos ---

  bot.command(['start', 'help', 'menu'], async (ctx) => {
    await ctx.reply(
      [
        '👋 ¡Hola! Soy tu asistente conectado a SAIA2 Moodle.',
        'Elige una opción rápida o escríbeme en lenguaje natural (también puedes adjuntar PDFs/DOCX para subir a una tarea):',
      ].join('\n\n'),
      { reply_markup: buildMainMenuKeyboard() }
    );
  });

  bot.command('resumen', handleResumen);
  bot.command('semanal', handleSemanal);
  bot.command('pendientes', handlePendientes);
  bot.command('avisos', handleAvisos);
  bot.command('notas', handleNotas);
  bot.command('materias', handleMaterias);
  bot.command('recordatorios', handleRecordatorios);
  bot.command('chequear', handleChequear);

  bot.command('limpiar', async (ctx) => {
    if (ctx.chat) agent.clearChat(ctx.chat.id);
    await ctx.reply('🧹 Historial de chat y archivos en espera limpiados.');
  });

  // Callbacks del menú interactivo
  bot.callbackQuery(/^menu:(.+)$/, async (ctx) => {
    const action = ctx.match[1];
    await ctx.answerCallbackQuery();

    switch (action) {
      case 'resumen':
        return handleResumen(ctx);
      case 'semanal':
        return handleSemanal(ctx);
      case 'pendientes':
        return handlePendientes(ctx);
      case 'avisos':
        return handleAvisos(ctx);
      case 'notas':
        return handleNotas(ctx);
      case 'materias':
        return handleMaterias(ctx);
      case 'recordatorios':
        return handleRecordatorios(ctx);
      case 'chequear':
        return handleChequear(ctx);
    }
  });

  // Botones inline de confirmación segura en 2 pasos
  bot.callbackQuery(/^act:(draft|final|msg|forum|cancel):(.+)$/, async (ctx) => {
    const [, action, confirmationId] = ctx.match;
    await ctx.answerCallbackQuery();

    try {
      if (action === 'cancel') {
        const res = service.cancelConfirmation(confirmationId);
        await ctx.editMessageText(
          res.cancelled
            ? `❌ Acción cancelada (${confirmationId}). No se envió nada a Moodle.`
            : `ℹ️ La acción ${confirmationId} ya no estaba pendiente.`
        );
        return;
      }

      if (action === 'draft' || action === 'final') {
        const res = await service.confirmAssignmentSubmission(confirmationId, {
          submitForGrading: action === 'final',
        });
        await ctx.editMessageText(
          res.submittedForGrading
            ? `✅ ¡Tarea "${res.assignmentName}" ENTREGADA definitivamente en Moodle!`
            : `💾 ¡Tarea "${res.assignmentName}" guardada como BORRADOR en Moodle!`
        );
        return;
      }

      if (action === 'msg') {
        const res = await service.confirmSendMessage(confirmationId);
        await ctx.editMessageText(`✅ Mensaje enviado a ${res.recipientLabel} en Moodle.`);
        return;
      }

      if (action === 'forum') {
        const res = await service.confirmForumReply(confirmationId);
        await ctx.editMessageText(`✅ Respuesta publicada en el foro (post ID ${res.postId}).`);
      }
    } catch (err) {
      await ctx.editMessageText(`❌ Error ejecutando confirmación: ${(err as Error).message}`);
    }
  });

  // Recepción de archivos adjuntos enviados desde Telegram para entregarlos en Moodle
  bot.on('message:document', async (ctx) => {
    const doc = ctx.message.document;
    await ctx.replyWithChatAction('typing');

    try {
      const fileInfo = await ctx.api.getFile(doc.file_id);
      if (!fileInfo.file_path) {
        await ctx.reply('❌ Telegram no proporcionó la ruta del archivo.');
        return;
      }

      const fileUrl = `https://api.telegram.org/file/bot${botConfig.telegramBotToken}/${fileInfo.file_path}`;
      const resp = await fetch(fileUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} descargando archivo de Telegram`);
      }

      const buffer = Buffer.from(await resp.arrayBuffer());
      const filename = doc.file_name || `archivo_${Date.now()}`;
      agent.addUploadedFile(ctx.chat.id, {
        filename,
        mimeType: doc.mime_type || 'application/octet-stream',
        buffer,
      });

      const caption = ctx.message.caption?.trim();
      if (!caption) {
        await ctx.reply(
          `📎 Recibí "${filename}". Ahora dime a qué tarea quieres subirlo (ej. "Súbelo a la Tarea 2 de Auditoría").`
        );
        return;
      }

      const turn = await agent.handleMessage(ctx.chat.id, caption);
      await sendLongText(ctx, turn.replyText);
      for (const action of turn.preparedActions) {
        await ctx.reply(
          `🔐 Confirmación requerida (${action.confirmationId}):\n\n${action.summary}`,
          {
            reply_markup: buildConfirmationKeyboard(action),
          }
        );
      }
    } catch (err) {
      await ctx.reply(`❌ Error procesando archivo: ${(err as Error).message}`);
    }
  });

  // Chat conversacional con el agente IA
  bot.on('message:text', async (ctx) => {
    if (ctx.message.text.startsWith('/')) return;
    await ctx.replyWithChatAction('typing');

    try {
      const turn = await agent.handleMessage(ctx.chat.id, ctx.message.text);
      await sendLongText(ctx, turn.replyText);

      for (const action of turn.preparedActions) {
        await ctx.reply(
          `🔐 Confirmación requerida (${action.confirmationId}):\n\n${action.summary}`,
          {
            reply_markup: buildConfirmationKeyboard(action),
          }
        );
      }
    } catch (err) {
      console.error('[telegram-bot] Error en agente:', err);
      await ctx.reply(`❌ Ocurrió un error: ${(err as Error).message}`);
    }
  });

  bot.catch((err) => {
    console.error('[telegram-bot] Error no capturado:', err);
  });

  scheduler.start();

  // Servidor HTTP ligero para healthchecks (requerido en Render Free / Koyeb / Railway)
  const port = process.env.PORT ? Number(process.env.PORT) : undefined;
  let healthServer: http.Server | undefined;
  if (port && Number.isFinite(port)) {
    healthServer = http.createServer((req, res) => {
      if (req.url === '/' || req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'moodle-telegram-bot',
            uptimeSeconds: Math.floor(process.uptime()),
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    healthServer.listen(port, '0.0.0.0', () => {
      console.log(`[health-server] Escuchando en http://0.0.0.0:${port}/health`);
    });
  }

  const shutdown = () => {
    scheduler.stop();
    healthServer?.close();
    bot.stop();
    service.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log(
    `[telegram-bot] Iniciando bot (proveedor IA: ${botConfig.llmProvider}/${botConfig.llmModel})...`
  );
  await bot.start({
    onStart: async (botInfo) => {
      try {
        await bot.api.setMyCommands(BOT_COMMANDS);
        await bot.api.setChatMenuButton({ menu_button: { type: 'commands' } });
        console.log(
          `[telegram-bot] Menú de ${BOT_COMMANDS.length} comandos registrado en Telegram.`
        );
      } catch (err) {
        console.warn('[telegram-bot] No se pudo registrar el menú de comandos:', err);
      }
      console.log(`[telegram-bot] Conectado a Telegram como @${botInfo.username} (ID: ${botInfo.id})`);
    },
  });
}

main().catch((err) => {
  console.error('[telegram-bot] Error fatal:', err);
  process.exit(1);
});
