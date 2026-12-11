import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { MoodleService } from '@moodle-mcp/core';

function okJson(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

export function createMoodleMcpServer(service: MoodleService): McpServer {
  const server = new McpServer({
    name: 'moodle-mcp',
    version: '0.1.0',
  });

  // =========================================================================
  // Recursos MCP (Resources)
  // =========================================================================

  server.resource('courses', 'moodle://courses', async (uri) => {
    const courses = await service.getCourses();
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(courses, null, 2),
        },
      ],
    };
  });

  server.resource('upcoming', 'moodle://upcoming', async (uri) => {
    const upcoming = await service.getUpcomingDeadlines({ daysAhead: 14 });
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(upcoming, null, 2),
        },
      ],
    };
  });

  // =========================================================================
  // Herramientas de Lectura e Investigación
  // =========================================================================

  server.tool(
    'moodle_get_profile',
    'Obtiene información del perfil del estudiante conectado y del campus Moodle.',
    {},
    async () => {
      try {
        const info = await service.getSiteInfo();
        return okJson({
          sitename: info.sitename,
          siteurl: info.siteurl,
          release: info.release,
          userid: info.userid,
          username: info.username,
          fullname: info.fullname,
        });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_courses',
    'Lista todas las materias/cursos en los que estás inscrito en Moodle.',
    {
      includeHidden: z
        .boolean()
        .optional()
        .describe('Incluir cursos ocultos o archivados (por defecto false).'),
    },
    async ({ includeHidden }) => {
      try {
        const courses = await service.getCourses({ includeHidden });
        return okJson({ count: courses.length, courses });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_course_contents',
    'Muestra las secciones, temas, actividades, recursos y enlaces a archivos de una materia.',
    {
      course: z
        .string()
        .describe('ID numérico del curso (en texto, ej. "27038") o parte del nombre de la materia (ej. "Cálculo").'),
    },
    async ({ course }) => {
      try {
        const resolved = await service.resolveCourseId(course);
        const sections = await service.getCourseContents(resolved.id);
        return okJson({ course: resolved, sections });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_read_course_file',
    'Descarga un archivo de Moodle (PDF, DOCX, HTML, TXT o código) usando su fileurl y extrae su texto limpio para estudiar o investigar una tarea.',
    {
      fileUrl: z.string().url().describe('URL del archivo obtenida desde el curso o la tarea.'),
      filename: z.string().optional().describe('Nombre sugerido del archivo con extensión.'),
      maxChars: z
        .number()
        .int()
        .min(1000)
        .max(100000)
        .optional()
        .describe('Límite máximo de caracteres a devolver (por defecto 30000).'),
    },
    async ({ fileUrl, filename, maxChars }) => {
      try {
        const doc = await service.readCourseFile(fileUrl, { filename, maxChars });
        return okJson(doc);
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_upcoming_deadlines',
    'Lista tus pendientes y entregas próximas en Moodle ordenadas por fecha límite.',
    {
      daysAhead: z
        .number()
        .int()
        .min(1)
        .max(180)
        .optional()
        .describe('Días hacia adelante a consultar (por defecto 14).'),
      includeOverdueDays: z
        .number()
        .int()
        .min(0)
        .max(30)
        .optional()
        .describe('Días hacia atrás para ver vencidos recientes (por defecto 2).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Máximo de eventos a devolver (por defecto 30).'),
    },
    async ({ daysAhead, includeOverdueDays, limit }) => {
      try {
        const deadlines = await service.getUpcomingDeadlines({
          daysAhead,
          includeOverdueDays,
          limit,
        });
        return okJson({ count: deadlines.length, deadlines });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_assignments',
    'Lista tareas (assignments) de todas tus materias o filtradas por una materia específica.',
    {
      course: z
        .string()
        .optional()
        .describe('Opcional: ID (en texto) o nombre de materia para filtrar.'),
      onlyUpcoming: z
        .boolean()
        .optional()
        .describe('Si es true, devuelve solo tareas cuya fecha límite aún no venció.'),
    },
    async ({ course, onlyUpcoming }) => {
      try {
        let courseIds: number[] | undefined;
        if (course !== undefined && course.trim() !== '') {
          const resolved = await service.resolveCourseId(course);
          courseIds = [resolved.id];
        }
        let assignments = await service.getAssignments(courseIds);
        if (onlyUpcoming) {
          const nowUnix = Math.floor(Date.now() / 1000);
          assignments = assignments.filter((a) => !a.dueTimestamp || a.dueTimestamp >= nowUnix);
        }
        return okJson({ count: assignments.length, assignments });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_assignment_details',
    'Obtiene el enunciado completo, archivos adjuntos, requisitos de entrega, estado actual y calificación/feedback de una tarea específica.',
    {
      assignmentId: z.number().int().positive().describe('ID de la tarea (assignment.id).'),
    },
    async ({ assignmentId }) => {
      try {
        const details = await service.getAssignmentDetails(assignmentId);
        return okJson(details);
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_grades',
    'Consulta tus calificaciones y retroalimentación de una materia específica, o el resumen global de todas tus materias si omites el parámetro course.',
    {
      course: z
        .string()
        .optional()
        .describe('Opcional: ID numérico del curso (en texto) o nombre de la materia. Si se omite, devuelve todas las materias.'),
    },
    async ({ course }) => {
      try {
        if (!course || !course.trim()) {
          const overview = await service.analytics.getAllGradesOverview();
          return okJson({ scope: 'all_courses', count: overview.length, courses: overview });
        }
        const resolved = await service.resolveCourseId(course);
        const grades = await service.getGrades(resolved.id);
        return okJson({ scope: 'single_course', course: resolved, grades });
      } catch (err) {
        return errText(err);
      }
    }
  );

  // =========================================================================
  // Analítica Académica, Avisos, Búsqueda Global y Briefings
  // =========================================================================

  server.tool(
    'moodle_get_course_announcements',
    'Obtiene los avisos y anuncios recientes publicados por los profesores en los foros de noticias de una materia o de todas tus materias.',
    {
      course: z.string().optional().describe('Opcional: ID o nombre de materia.'),
      sinceHours: z
        .number()
        .int()
        .min(1)
        .max(2160)
        .optional()
        .describe('Opcional: filtrar solo anuncios publicados en las últimas N horas.'),
      limitPerForum: z.number().int().min(1).max(20).optional().describe('Máximo por foro (por defecto 5).'),
    },
    async ({ course, sinceHours, limitPerForum }) => {
      try {
        const courseId = course?.trim() ? (await service.resolveCourseId(course)).id : undefined;
        const announcements = await service.analytics.getCourseAnnouncements({
          courseId,
          sinceHours,
          limitPerForum,
        });
        return okJson({ count: announcements.length, announcements });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_search_course_materials',
    'Busca apuntes, guías, PDFs, actividades o recursos por palabra clave en todas tus materias activas (o en una sola materia).',
    {
      query: z.string().min(2).describe('Palabras clave a buscar (ej. "normalización", "guía", "parcial").'),
      course: z.string().optional().describe('Opcional: limitar la búsqueda a una materia.'),
      maxResults: z.number().int().min(1).max(50).optional().describe('Máximo de resultados (por defecto 25).'),
    },
    async ({ query, course, maxResults }) => {
      try {
        const courseId = course?.trim() ? (await service.resolveCourseId(course)).id : undefined;
        const hits = await service.analytics.searchCourseMaterials(query, { courseId, maxResults });
        return okJson({ query, count: hits.length, hits });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_actionable_tasks',
    'Devuelve SOLO las tareas realmente pendientes (excluyendo las ya entregadas), priorizadas por urgencia (vencidas sin entregar, borradores pendientes y próximas).',
    {
      course: z.string().optional().describe('Opcional: filtrar por materia.'),
      includeOverdueDays: z.number().int().min(0).max(120).optional().describe('Días hacia atrás para vencidas (por defecto 30).'),
      upcomingDays: z.number().int().min(0).max(180).optional().describe('Días hacia adelante (por defecto 45).'),
    },
    async ({ course, includeOverdueDays, upcomingDays }) => {
      try {
        const courseId = course?.trim() ? (await service.resolveCourseId(course)).id : undefined;
        const tasks = await service.analytics.getActionableTasks({
          courseId,
          includeOverdueDays,
          upcomingDays,
        });
        return okJson({ count: tasks.length, tasks });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_overdue_assignments',
    'Lista únicamente las tareas cuya fecha límite ya venció y que TODAVÍA NO han sido entregadas.',
    {
      maxPastDays: z.number().int().min(1).max(180).optional().describe('Ventana en días hacia atrás (por defecto 45).'),
    },
    async ({ maxPastDays }) => {
      try {
        const overdue = await service.analytics.getOverdueAssignments(maxPastDays);
        return okJson({ count: overdue.length, overdue });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_study_load',
    'Analiza la distribución semanal de tareas pendientes para identificar semanas de carga baja, media o alta.',
    {
      weeksAhead: z.number().int().min(1).max(16).optional().describe('Semanas hacia adelante (por defecto 6).'),
    },
    async ({ weeksAhead }) => {
      try {
        const weeks = await service.analytics.getStudyLoad(weeksAhead);
        return okJson({ weeks });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_daily_briefing',
    'Resumen diario completo: tareas vencidas sin entregar, entregas de las próximas 48h, eventos del calendario, anuncios recientes (72h) y recordatorios.',
    {},
    async () => {
      try {
        const briefing = await service.analytics.getDailyBriefing();
        return okJson(briefing);
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_weekly_review',
    'Revisión semanal completa: vencidas sin entregar, entregas de los próximos 14 días, carga por semana, anuncios de la semana y resumen global de calificaciones.',
    {},
    async () => {
      try {
        const review = await service.analytics.getWeeklyReview();
        return okJson(review);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // =========================================================================
  // Descarga Segura de Archivos de Cursos (SHA-256)
  // =========================================================================

  server.tool(
    'moodle_list_course_files',
    'Lista todos los archivos descargables de una materia con sus tamaños, rutas y moduleId.',
    {
      course: z.string().describe('ID numérico (en texto) o nombre de la materia.'),
    },
    async ({ course }) => {
      try {
        const resolved = await service.resolveCourseId(course);
        const files = await service.downloads.listCourseFiles(resolved.id);
        return okJson({ course: resolved, count: files.length, files });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_download_course_file',
    'Descarga un archivo específico de una materia a una carpeta local con verificación SHA-256 (sin sobrescribir archivos modificados).',
    {
      course: z.string().describe('ID numérico (en texto) o nombre de la materia.'),
      filename: z.string().describe('Nombre exacto del archivo listado por moodle_list_course_files.'),
      moduleId: z.number().int().optional().describe('Opcional: moduleId para desambiguar nombres repetidos.'),
      outputDir: z.string().optional().describe('Opcional: carpeta destino local.'),
    },
    async ({ course, filename, moduleId, outputDir }) => {
      try {
        const resolved = await service.resolveCourseId(course);
        const files = await service.downloads.listCourseFiles(resolved.id);
        const target = files.find(
          (f) =>
            f.filename.toLowerCase() === filename.toLowerCase() &&
            (moduleId === undefined || f.moduleId === moduleId)
        );
        if (!target) {
          throw new Error(`No se encontró el archivo "${filename}" en "${resolved.fullname}".`);
        }
        const result = await service.downloads.downloadSingleFile(target, { outputDir });
        return okJson({ course: resolved, result });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_download_course_files',
    'Descarga en lote todos los archivos de una materia a disco local de forma resumible: omite archivos cuyo SHA-256 no cambió y nunca sobrescribe archivos locales modificados.',
    {
      course: z.string().describe('ID numérico (en texto) o nombre de la materia.'),
      outputDir: z.string().optional().describe('Opcional: carpeta destino local (por defecto ./downloads/curso_<id>).'),
    },
    async ({ course, outputDir }) => {
      try {
        const resolved = await service.resolveCourseId(course);
        const summary = await service.downloads.downloadCourseFiles(resolved.id, { outputDir });
        return okJson({ course: resolved, ...summary });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_course_forums',
    'Lista los foros de una materia (avisos, consultas, debates).',
    {
      course: z
        .string()
        .describe('ID numérico del curso (en texto) o parte del nombre de la materia.'),
    },
    async ({ course }) => {
      try {
        const resolved = await service.resolveCourseId(course);
        const forums = await service.getCourseForums(resolved.id);
        return okJson({ course: resolved, forums });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_forum_discussions',
    'Lee las publicaciones y avisos recientes dentro de un foro.',
    {
      forumId: z.number().int().positive().describe('ID del foro.'),
      limit: z.number().int().min(1).max(50).optional().describe('Máximo de hilos (por defecto 15).'),
    },
    async ({ forumId, limit }) => {
      try {
        const discussions = await service.getForumDiscussions(forumId, limit);
        return okJson({ forumId, count: discussions.length, discussions });
      } catch (err) {
        return errText(err);
      }
    }
  );

  // =========================================================================
  // Mensajería (Lectura y Búsqueda)
  // =========================================================================

  server.tool(
    'moodle_get_conversations',
    'Lista tus conversaciones de mensajería interna en Moodle.',
    {
      limit: z.number().int().min(1).max(50).optional().describe('Cantidad máxima (por defecto 20).'),
    },
    async ({ limit }) => {
      try {
        const conversations = await service.getConversations(limit);
        return okJson({ count: conversations.length, conversations });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_get_conversation_messages',
    'Lee los mensajes recientes de una conversación específica en Moodle.',
    {
      conversationId: z.number().int().positive().describe('ID de la conversación.'),
      limit: z.number().int().min(1).max(50).optional().describe('Cantidad de mensajes (por defecto 20).'),
    },
    async ({ conversationId, limit }) => {
      try {
        const messages = await service.getConversationMessages(conversationId, limit);
        return okJson({ conversationId, count: messages.length, messages });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_search_users',
    'Busca profesores o compañeros en Moodle por nombre para obtener su userId y enviarles un mensaje.',
    {
      query: z.string().min(2).describe('Nombre o apellido a buscar.'),
    },
    async ({ query }) => {
      try {
        const users = await service.searchUsersForMessage(query);
        return okJson({ count: users.length, users });
      } catch (err) {
        return errText(err);
      }
    }
  );

  // =========================================================================
  // Recordatorios Personalizados
  // =========================================================================

  server.tool(
    'moodle_list_reminders',
    'Lista tus recordatorios personalizados guardados localmente.',
    {
      includeSent: z.boolean().optional().describe('Incluir recordatorios ya enviados.'),
    },
    async ({ includeSent }) => {
      try {
        const reminders = service.listCustomReminders(includeSent);
        return okJson({ count: reminders.length, reminders });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_create_reminder',
    'Crea un recordatorio personalizado para una fecha y hora específica (el bot de Telegram te avisará automáticamente).',
    {
      title: z.string().min(1).describe('Título corto del recordatorio.'),
      remindAtIso: z
        .string()
        .describe('Fecha y hora en formato ISO 8601 (ej. 2026-12-15T18:00:00-04:00).'),
      notes: z.string().optional().describe('Notas adicionales.'),
      courseId: z.number().int().optional().describe('ID opcional de la materia relacionada.'),
      assignmentId: z.number().int().optional().describe('ID opcional de la tarea relacionada.'),
    },
    async (args) => {
      try {
        const reminder = service.createCustomReminder(args);
        return okJson({ created: true, reminder });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_delete_reminder',
    'Elimina un recordatorio personalizado por su ID.',
    {
      reminderId: z.string().min(1).describe('ID del recordatorio (ej. rem_1a2b3c4d).'),
    },
    async ({ reminderId }) => {
      try {
        const deleted = service.deleteCustomReminder(reminderId);
        return okJson({ reminderId, deleted });
      } catch (err) {
        return errText(err);
      }
    }
  );

  // =========================================================================
  // Escritura Segura en 2 Pasos (Preparar -> Confirmar)
  // =========================================================================

  server.tool(
    'moodle_prepare_assignment_submission',
    'PASO 1 (SEGURO): Prepara la entrega de una tarea subiendo los archivos al draft area de Moodle y generando un confirmationId. NO guarda ni entrega definitivamente todavía. Muestra siempre el resumen al usuario y espera su aprobación explícita antes de llamar a moodle_confirm_assignment_submission.',
    {
      assignmentId: z.number().int().positive().describe('ID de la tarea en Moodle.'),
      onlineText: z.string().optional().describe('Texto en línea para la entrega (si aplica).'),
      filePaths: z
        .array(z.string())
        .optional()
        .describe('Rutas locales absolutas o relativas de archivos a subir.'),
      submitForGrading: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Por defecto false (solo guarda borrador en Moodle). Pon true únicamente si el usuario pidió entrega definitiva.'
        ),
    },
    async (args) => {
      try {
        const prepared = await service.prepareAssignmentSubmission(args);
        return okJson({
          requiresUserConfirmation: true,
          instruction:
            'Muestra el resumen exacto al usuario y pregúntale si confirma antes de llamar a moodle_confirm_assignment_submission.',
          ...prepared,
        });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_confirm_assignment_submission',
    'PASO 2 (CONFIRMACIÓN): Ejecuta una entrega de tarea previamente preparada tras la confirmación explícita del usuario.',
    {
      confirmationId: z
        .string()
        .min(1)
        .describe('ID devuelto por moodle_prepare_assignment_submission (ej. conf_a1b2c3d4).'),
      submitForGrading: z
        .boolean()
        .optional()
        .describe(
          'Opcional: sobreescribe si se envía definitivamente (true) o solo se guarda como borrador (false).'
        ),
    },
    async ({ confirmationId, submitForGrading }) => {
      try {
        const result = await service.confirmAssignmentSubmission(confirmationId, {
          submitForGrading,
        });
        return okJson(result);
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_prepare_message',
    'PASO 1 (SEGURO): Prepara un mensaje interno en Moodle y devuelve un confirmationId con vista previa. NO envía el mensaje hasta que el usuario confirme y se llame a moodle_confirm_send_message.',
    {
      conversationId: z.number().int().positive().optional().describe('ID de conversación existente.'),
      toUserId: z.number().int().positive().optional().describe('ID del usuario destinatario.'),
      recipientLabel: z.string().optional().describe('Nombre legible del destinatario para mostrar en la vista previa.'),
      text: z.string().min(1).describe('Texto completo del mensaje a enviar.'),
    },
    async (args) => {
      try {
        const prepared = service.prepareMessage(args);
        return okJson({
          requiresUserConfirmation: true,
          instruction:
            'Muestra destinatario y contenido exacto al usuario y espera su confirmación antes de llamar a moodle_confirm_send_message.',
          ...prepared,
        });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_confirm_send_message',
    'PASO 2 (CONFIRMACIÓN): Envía un mensaje en Moodle previamente preparado tras la confirmación explícita del usuario.',
    {
      confirmationId: z.string().min(1).describe('ID devuelto por moodle_prepare_message.'),
    },
    async ({ confirmationId }) => {
      try {
        const result = await service.confirmSendMessage(confirmationId);
        return okJson(result);
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_prepare_forum_reply',
    'PASO 1 (SEGURO): Prepara una respuesta en un foro de Moodle y devuelve un confirmationId.',
    {
      postId: z.number().int().positive().describe('ID del post padre al cual responder.'),
      subject: z.string().min(1).describe('Asunto de la respuesta.'),
      message: z.string().min(1).describe('Contenido de la respuesta.'),
    },
    async (args) => {
      try {
        const prepared = service.prepareForumReply(args);
        return okJson({
          requiresUserConfirmation: true,
          instruction:
            'Muestra el resumen al usuario y espera confirmación antes de llamar a moodle_confirm_forum_reply.',
          ...prepared,
        });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_confirm_forum_reply',
    'PASO 2 (CONFIRMACIÓN): Publica una respuesta de foro previamente preparada.',
    {
      confirmationId: z.string().min(1).describe('ID devuelto por moodle_prepare_forum_reply.'),
    },
    async ({ confirmationId }) => {
      try {
        const result = await service.confirmForumReply(confirmationId);
        return okJson(result);
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_list_pending_actions',
    'Lista acciones sensibles preparadas que están esperando confirmación.',
    {},
    async () => {
      try {
        const pending = service.listPendingConfirmations();
        return okJson({ count: pending.length, pending });
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.tool(
    'moodle_cancel_pending_action',
    'Cancela una acción pendiente (entrega, mensaje o respuesta en foro) antes de que se ejecute.',
    {
      confirmationId: z.string().min(1).describe('ID de confirmación a cancelar.'),
    },
    async ({ confirmationId }) => {
      try {
        const res = service.cancelConfirmation(confirmationId);
        return okJson(res);
      } catch (err) {
        return errText(err);
      }
    }
  );

  return server;
}
