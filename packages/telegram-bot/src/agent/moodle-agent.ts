import { generateText, stepCountIs, tool, type ModelMessage, type LanguageModel } from 'ai';
import { google } from '@ai-sdk/google';
import { openai } from '@ai-sdk/openai';
import { anthropic } from '@ai-sdk/anthropic';
import { z } from 'zod';
import type { MoodleService, PreparedAction } from '@moodle-mcp/core';
import type { BotConfig } from '../config.js';

export interface PendingFileBuffer {
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

export interface AgentTurnResult {
  replyText: string;
  preparedActions: Array<PreparedAction<unknown>>;
}

function resolveModel(config: BotConfig): LanguageModel {
  switch (config.llmProvider) {
    case 'google':
      return google(config.llmModel);
    case 'openai':
      return openai(config.llmModel);
    case 'anthropic':
      return anthropic(config.llmModel);
  }
}

export class MoodleTelegramAgent {
  private readonly model: LanguageModel;
  private readonly historyByChat = new Map<number, ModelMessage[]>();
  private readonly uploadedFilesByChat = new Map<number, PendingFileBuffer[]>();

  constructor(
    private readonly service: MoodleService,
    private readonly config: BotConfig
  ) {
    this.model = resolveModel(config);
  }

  public addUploadedFile(chatId: number, file: PendingFileBuffer): void {
    const list = this.uploadedFilesByChat.get(chatId) ?? [];
    list.push(file);
    // Conservar máximo los últimos 5 archivos adjuntos en espera
    if (list.length > 5) list.shift();
    this.uploadedFilesByChat.set(chatId, list);
  }

  public clearChat(chatId: number): void {
    this.historyByChat.delete(chatId);
    this.uploadedFilesByChat.delete(chatId);
  }

  public async handleMessage(chatId: number, userMessage: string): Promise<AgentTurnResult> {
    const history = this.historyByChat.get(chatId) ?? [];
    const pendingFiles = this.uploadedFilesByChat.get(chatId) ?? [];

    const filesNote =
      pendingFiles.length > 0
        ? `\n[Archivos adjuntos disponibles en este chat listos para subir: ${pendingFiles
            .map((f, i) => `#${i}: ${f.filename} (${f.buffer.byteLength} bytes)`)
            .join(', ')}]`
        : '';

    const preparedActions: Array<PreparedAction<unknown>> = [];

    const tools = {
      get_courses: tool({
        description: 'Lista todas las materias/cursos activos del estudiante en Moodle.',
        inputSchema: z.object({
          includeHidden: z.boolean().optional(),
        }),
        execute: async ({ includeHidden }) => this.service.getCourses({ includeHidden }),
      }),

      get_course_contents: tool({
        description: 'Muestra temas, actividades y archivos descargables de una materia.',
        inputSchema: z.object({
          course: z.string().describe('ID numérico (en texto, ej. "27038") o nombre de la materia'),
        }),
        execute: async ({ course }) => {
          const resolved = await this.service.resolveCourseId(course);
          const sections = await this.service.getCourseContents(resolved.id);
          return { course: resolved, sections };
        },
      }),

      read_course_file: tool({
        description: 'Descarga y extrae texto limpio de un archivo (PDF, DOCX, HTML, TXT) de Moodle.',
        inputSchema: z.object({
          fileUrl: z.string().describe('URL completa del archivo en Moodle'),
          filename: z.string().optional(),
        }),
        execute: async ({ fileUrl, filename }) =>
          this.service.readCourseFile(fileUrl, { filename, maxChars: 24_000 }),
      }),

      get_upcoming_deadlines: tool({
        description: 'Lista las entregas y pendientes próximos en Moodle ordenados por urgencia.',
        inputSchema: z.object({
          daysAhead: z.number().int().min(1).max(120).optional(),
        }),
        execute: async ({ daysAhead }) => this.service.getUpcomingDeadlines({ daysAhead }),
      }),

      get_assignments: tool({
        description: 'Lista las tareas de todas las materias o de una materia específica.',
        inputSchema: z.object({
          course: z
            .string()
            .optional()
            .describe('Opcional: ID numérico en texto o nombre de la materia'),
          onlyUpcoming: z
            .boolean()
            .optional()
            .describe('Si es true, filtra solo tareas con fecha límite futura o sin fecha'),
        }),
        execute: async ({ course, onlyUpcoming }) => {
          let courseIds: number[] | undefined;
          if (course !== undefined && course.trim() !== '') {
            const resolved = await this.service.resolveCourseId(course);
            courseIds = [resolved.id];
          }
          const list = await this.service.getAssignments(courseIds);
          if (!onlyUpcoming) return list;
          const nowUnix = Math.floor(Date.now() / 1000);
          return list.filter((a) => !a.dueTimestamp || a.dueTimestamp >= nowUnix);
        },
      }),

      get_assignment_details: tool({
        description: 'Obtiene el enunciado completo, archivos adjuntos, estado de entrega y calificación de una tarea.',
        inputSchema: z.object({
          assignmentId: z.number().int().positive(),
        }),
        execute: async ({ assignmentId }) => this.service.getAssignmentDetails(assignmentId),
      }),

      get_grades: tool({
        description:
          'Consulta las calificaciones y retroalimentación de una materia específica, o el resumen global de todas las materias si omites course.',
        inputSchema: z.object({
          course: z
            .string()
            .optional()
            .describe('Opcional: ID numérico en texto o nombre de la materia. Si se omite, devuelve todas las materias.'),
        }),
        execute: async ({ course }) => {
          if (!course || !course.trim()) {
            return { scope: 'all_courses', courses: await this.service.analytics.getAllGradesOverview() };
          }
          const resolved = await this.service.resolveCourseId(course);
          const grades = await this.service.getGrades(resolved.id);
          return { scope: 'single_course', course: resolved, grades };
        },
      }),

      get_course_announcements: tool({
        description: 'Obtiene los avisos recientes publicados por profesores en los foros de noticias de tus materias.',
        inputSchema: z.object({
          course: z.string().optional(),
          sinceHours: z.number().int().min(1).max(2160).optional(),
        }),
        execute: async ({ course, sinceHours }) => {
          const courseId = course?.trim() ? (await this.service.resolveCourseId(course)).id : undefined;
          return this.service.analytics.getCourseAnnouncements({ courseId, sinceHours });
        },
      }),

      search_course_materials: tool({
        description: 'Busca apuntes, guías, PDFs o actividades por palabra clave en todas tus materias a la vez.',
        inputSchema: z.object({
          query: z.string().min(2),
          course: z.string().optional(),
        }),
        execute: async ({ query, course }) => {
          const courseId = course?.trim() ? (await this.service.resolveCourseId(course)).id : undefined;
          return this.service.analytics.searchCourseMaterials(query, { courseId });
        },
      }),

      get_actionable_tasks: tool({
        description:
          'Devuelve SOLO las tareas realmente pendientes (excluyendo las ya entregadas), ordenadas por urgencia.',
        inputSchema: z.object({
          course: z.string().optional(),
          includeOverdueDays: z.number().int().min(0).max(120).optional(),
          upcomingDays: z.number().int().min(0).max(180).optional(),
        }),
        execute: async ({ course, includeOverdueDays, upcomingDays }) => {
          const courseId = course?.trim() ? (await this.service.resolveCourseId(course)).id : undefined;
          return this.service.analytics.getActionableTasks({
            courseId,
            includeOverdueDays,
            upcomingDays,
          });
        },
      }),

      get_overdue_assignments: tool({
        description: 'Lista únicamente las tareas vencidas que TODAVÍA NO han sido entregadas.',
        inputSchema: z.object({
          maxPastDays: z.number().int().min(1).max(180).optional(),
        }),
        execute: async ({ maxPastDays }) => this.service.analytics.getOverdueAssignments(maxPastDays),
      }),

      get_study_load: tool({
        description: 'Muestra la carga académica agrupada por semana para identificar semanas pesadas.',
        inputSchema: z.object({
          weeksAhead: z.number().int().min(1).max(16).optional(),
        }),
        execute: async ({ weeksAhead }) => this.service.analytics.getStudyLoad(weeksAhead),
      }),

      daily_briefing: tool({
        description: 'Resumen diario completo: vencidas sin entregar, entregas 48h, calendario 7d y avisos recientes.',
        inputSchema: z.object({}),
        execute: async () => this.service.analytics.getDailyBriefing(),
      }),

      weekly_review: tool({
        description: 'Revisión semanal completa: carga por semana, entregas 14d, avisos y resumen de notas.',
        inputSchema: z.object({}),
        execute: async () => this.service.analytics.getWeeklyReview(),
      }),

      list_course_files: tool({
        description: 'Lista todos los archivos descargables de una materia.',
        inputSchema: z.object({
          course: z.string().describe('ID numérico en texto o nombre de la materia'),
        }),
        execute: async ({ course }) => {
          const resolved = await this.service.resolveCourseId(course);
          const files = await this.service.downloads.listCourseFiles(resolved.id);
          return { course: resolved, count: files.length, files };
        },
      }),

      download_course_files: tool({
        description:
          'Descarga localmente todos los archivos de una materia con verificación SHA-256 sin sobrescribir cambios locales.',
        inputSchema: z.object({
          course: z.string().describe('ID numérico en texto o nombre de la materia'),
          outputDir: z.string().optional(),
        }),
        execute: async ({ course, outputDir }) => {
          const resolved = await this.service.resolveCourseId(course);
          return this.service.downloads.downloadCourseFiles(resolved.id, { outputDir });
        },
      }),

      get_conversations: tool({
        description: 'Lista conversaciones de mensajería interna de Moodle.',
        inputSchema: z.object({
          limit: z.number().int().min(1).max(30).optional(),
        }),
        execute: async ({ limit }) => this.service.getConversations(limit),
      }),

      get_conversation_messages: tool({
        description: 'Lee mensajes recientes de una conversación de Moodle.',
        inputSchema: z.object({
          conversationId: z.number().int().positive(),
          limit: z.number().int().min(1).max(30).optional(),
        }),
        execute: async ({ conversationId, limit }) =>
          this.service.getConversationMessages(conversationId, limit),
      }),

      search_users: tool({
        description: 'Busca profesores o compañeros en Moodle por nombre para enviarles un mensaje.',
        inputSchema: z.object({
          query: z.string().min(2),
        }),
        execute: async ({ query }) => this.service.searchUsersForMessage(query),
      }),

      create_reminder: tool({
        description: 'Crea un recordatorio personalizado para una fecha/hora ISO 8601.',
        inputSchema: z.object({
          title: z.string().min(1),
          remindAtIso: z.string(),
          notes: z.string().optional(),
        }),
        execute: async (args) => this.service.createCustomReminder(args),
      }),

      list_reminders: tool({
        description: 'Lista los recordatorios personalizados activos.',
        inputSchema: z.object({}),
        execute: async () => this.service.listCustomReminders(false),
      }),

      // --- Acciones seguras (solo preparan; la confirmación ocurre por botón en Telegram) ---

      prepare_assignment_submission: tool({
        description:
          'Prepara la entrega de una tarea en Moodle (sube los archivos adjuntos del chat al draft area). El usuario confirmará mediante botones en Telegram si guarda borrador o entrega definitivamente.',
        inputSchema: z.object({
          assignmentId: z.number().int().positive(),
          onlineText: z.string().optional(),
          useAttachedFileIndices: z
            .array(z.number().int().min(0))
            .optional()
            .describe('Índices de los archivos adjuntos enviados en este chat a incluir.'),
        }),
        execute: async ({ assignmentId, onlineText, useAttachedFileIndices }) => {
          const selectedBuffers = (useAttachedFileIndices || [])
            .map((idx) => pendingFiles[idx])
            .filter((f): f is PendingFileBuffer => Boolean(f));

          const prepared = await this.service.prepareAssignmentSubmission({
            assignmentId,
            onlineText,
            memoryFiles: selectedBuffers,
            submitForGrading: false,
          });
          preparedActions.push(prepared);
          // Limpiar archivos en espera una vez subidos al draft area
          if (selectedBuffers.length > 0) {
            this.uploadedFilesByChat.delete(chatId);
          }
          return {
            status: 'waiting_telegram_button_confirmation',
            confirmationId: prepared.confirmationId,
            summary: prepared.summary,
          };
        },
      }),

      prepare_message: tool({
        description:
          'Prepara un mensaje interno en Moodle. No se envía hasta que el usuario pulse el botón de confirmar en Telegram.',
        inputSchema: z.object({
          conversationId: z.number().int().positive().optional(),
          toUserId: z.number().int().positive().optional(),
          recipientLabel: z.string().optional(),
          text: z.string().min(1),
        }),
        execute: async (args) => {
          const prepared = this.service.prepareMessage(args);
          preparedActions.push(prepared);
          return {
            status: 'waiting_telegram_button_confirmation',
            confirmationId: prepared.confirmationId,
            summary: prepared.summary,
          };
        },
      }),
    };

    const systemPrompt = [
      'Eres un asistente académico personal conectado directamente al Moodle del estudiante.',
      'Responde en español, de forma clara, concisa y estructurada para lectura cómoda en Telegram.',
      `Fecha y hora actual del servidor: ${new Date().toISOString()} (zona horaria configurada: ${this.service.timezone}).`,
      'Cuando te pidan investigar una tarea: consulta primero get_assignment_details y, si tiene archivos adjuntos o apuntes en el curso, usa read_course_file para leer su contenido y ayudar al estudiante a resolverla o estructurarla.',
      'REGLA DE SEGURIDAD: Nunca prometas que una entrega o mensaje ya fue enviado tras llamar a prepare_*; explica que el usuario debe pulsar el botón de confirmación debajo del mensaje.',
    ].join('\n');

    const messages: ModelMessage[] = [
      ...history.slice(-14),
      { role: 'user', content: `${userMessage}${filesNote}` },
    ];

    const result = await generateText({
      model: this.model,
      system: systemPrompt,
      messages,
      tools,
      stopWhen: stepCountIs(8),
    });

    const replyText =
      result.text.trim() ||
      (preparedActions.length > 0
        ? 'Preparé la acción solicitada. Revisa los botones debajo para confirmar o cancelar.'
        : 'Listo.');

    this.historyByChat.set(chatId, [
      ...messages,
      { role: 'assistant', content: replyText },
    ]);

    return { replyText, preparedActions };
  }
}
