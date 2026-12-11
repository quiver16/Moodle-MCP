import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MoodleConfig } from '../config.js';
import { MoodleClient } from '../client/moodle-client.js';
import { LocalDatabase, type CustomReminderRow, type PendingConfirmationRow } from '../db/database.js';
import { ConfirmationManager, type PreparedAction } from '../safety/confirmation-manager.js';
import { DownloadManager } from './download-manager.js';
import { MoodleAnalyticsService } from './analytics-service.js';
import {
  extractDocumentText,
  htmlToMarkdown,
  type ExtractedDocument,
} from '../parsers/content-parser.js';
import type {
  CalendarEvent,
  CourseSection,
  ForumDiscussion,
  GradeItem,
  MoodleAssignment,
  MoodleCourse,
  MoodleConversation,
  MoodleForum,
  SiteInfo,
  SubmissionStatusResponse,
} from '../types/moodle.js';

export interface AssignmentSubmissionPayload {
  assignmentId: number;
  assignmentName: string;
  courseName?: string;
  dueDateIso?: string;
  onlineText?: string;
  draftItemId?: number;
  uploadedFiles: Array<{ filename: string; filesize?: number }>;
  submitForGrading: boolean;
}

export interface SendMessagePayload {
  conversationId?: number;
  toUserId?: number;
  recipientLabel: string;
  text: string;
}

export interface ForumReplyPayload {
  postId: number;
  subject: string;
  message: string;
}

export interface DueReminderNotification {
  kind: 'moodle_deadline' | 'custom_reminder' | 'new_announcement';
  notificationKey: string;
  eventId?: number;
  customReminderId?: string;
  thresholdLabel: string;
  title: string;
  courseName?: string;
  author?: string;
  dueDateFormatted?: string;
  hoursRemaining?: number;
  notes?: string;
  url?: string;
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function formatTimestamp(unixSeconds: number | undefined, timezone: string): string | undefined {
  if (!unixSeconds || unixSeconds <= 0) return undefined;
  try {
    return new Intl.DateTimeFormat('es-ES', {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(unixSeconds * 1000));
  } catch {
    return new Date(unixSeconds * 1000).toISOString();
  }
}

export class MoodleService {
  public readonly client: MoodleClient;
  public readonly db: LocalDatabase;
  public readonly confirmations: ConfirmationManager;
  public readonly downloads: DownloadManager;
  public readonly analytics: MoodleAnalyticsService;
  public readonly timezone: string;

  private cachedSiteInfo?: SiteInfo;

  constructor(config: MoodleConfig, deps?: { client?: MoodleClient; db?: LocalDatabase }) {
    this.client = deps?.client ?? new MoodleClient({ baseUrl: config.baseUrl, token: config.token });
    this.db = deps?.db ?? new LocalDatabase(config.dbPath);
    this.confirmations = new ConfirmationManager(this.db);
    this.downloads = new DownloadManager(this.client, config.downloadDir);
    this.analytics = new MoodleAnalyticsService(this);
    this.timezone = config.timezone;
  }

  public close(): void {
    this.db.close();
  }

  public async getSiteInfo(forceRefresh = false): Promise<SiteInfo> {
    if (this.cachedSiteInfo && !forceRefresh) {
      return this.cachedSiteInfo;
    }
    const info = await this.client.call<SiteInfo>('core_webservice_get_site_info');
    this.cachedSiteInfo = info;
    return info;
  }

  public async getCurrentUserId(): Promise<number> {
    const info = await this.getSiteInfo();
    return info.userid;
  }

  // =========================================================================
  // Cursos y Contenido
  // =========================================================================

  public async getCourses(options?: { includeHidden?: boolean }): Promise<
    Array<{
      id: number;
      shortname: string;
      fullname: string;
      progress: number | null;
      completed: boolean;
      startDate?: string;
      endDate?: string;
      summary: string;
    }>
  > {
    const userId = await this.getCurrentUserId();
    const rawCourses = await this.client.call<MoodleCourse[]>('core_enrol_get_users_courses', {
      userid: userId,
    });

    const filtered = options?.includeHidden
      ? rawCourses
      : rawCourses.filter((c) => c.visible !== 0 && !c.hidden);

    this.db.upsertCourses(
      rawCourses.map((c) => ({
        id: c.id,
        shortname: c.shortname,
        fullname: c.fullname,
      }))
    );

    return filtered.map((c) => ({
      id: c.id,
      shortname: c.shortname,
      fullname: c.fullname,
      progress: c.progress ?? null,
      completed: Boolean(c.completed),
      startDate: formatTimestamp(c.startdate, this.timezone),
      endDate: formatTimestamp(c.enddate, this.timezone),
      summary: htmlToMarkdown(c.summary),
    }));
  }

  public async resolveCourseId(courseIdOrQuery: number | string): Promise<{
    id: number;
    fullname: string;
    shortname: string;
  }> {
    if (typeof courseIdOrQuery === 'number' || /^\d+$/.test(String(courseIdOrQuery).trim())) {
      const id = Number(courseIdOrQuery);
      const cached = this.db.getCachedCourses().find((c) => c.id === id);
      if (cached) return cached;
      const courses = await this.getCourses({ includeHidden: true });
      const found = courses.find((c) => c.id === id);
      if (found) return { id: found.id, fullname: found.fullname, shortname: found.shortname };
      return { id, fullname: `Curso #${id}`, shortname: String(id) };
    }

    const q = normalizeText(String(courseIdOrQuery));
    let candidates = this.db.getCachedCourses();
    if (candidates.length === 0) {
      await this.getCourses({ includeHidden: true });
      candidates = this.db.getCachedCourses();
    }

    const match =
      candidates.find((c) => normalizeText(c.shortname) === q || normalizeText(c.fullname) === q) ||
      candidates.find(
        (c) => normalizeText(c.fullname).includes(q) || normalizeText(c.shortname).includes(q)
      );

    if (!match) {
      throw new Error(
        `No encontré ninguna materia que coincida con "${courseIdOrQuery}". Usa get_courses para ver tus materias.`
      );
    }

    return match;
  }

  public async getCourseContents(courseId: number): Promise<
    Array<{
      sectionNumber?: number;
      name: string;
      summary: string;
      modules: Array<{
        id: number;
        instance?: number;
        modname: string;
        name: string;
        url?: string;
        description: string;
        completed?: boolean;
        files: Array<{
          filename: string;
          fileurl?: string;
          mimetype?: string;
          filesize?: number;
        }>;
      }>;
    }>
  > {
    const sections = await this.client.call<CourseSection[]>('core_course_get_contents', {
      courseid: courseId,
    });

    return sections
      .filter((s) => s.visible !== 0)
      .map((section) => ({
        sectionNumber: section.section,
        name: section.name,
        summary: htmlToMarkdown(section.summary),
        modules: (section.modules || [])
          .filter((m) => m.visible !== 0)
          .map((m) => ({
            id: m.id,
            instance: m.instance,
            modname: m.modname,
            name: m.name,
            url: m.url,
            description: htmlToMarkdown(m.description),
            completed: m.completiondata ? m.completiondata.state > 0 : undefined,
            files: (m.contents || [])
              .filter((item) => item.type === 'file' || Boolean(item.fileurl))
              .map((item) => ({
                filename: item.filename,
                fileurl: item.fileurl,
                mimetype: item.mimetype,
                filesize: item.filesize,
              })),
          })),
      }));
  }

  public async readCourseFile(
    fileUrl: string,
    options?: { filename?: string; maxChars?: number }
  ): Promise<ExtractedDocument> {
    const downloaded = await this.client.downloadFile(fileUrl);
    return extractDocumentText(
      downloaded.buffer,
      options?.filename || downloaded.filename,
      downloaded.contentType,
      options?.maxChars ?? 30_000
    );
  }

  // =========================================================================
  // Pendientes / Calendario
  // =========================================================================

  public async getUpcomingDeadlines(options?: {
    daysAhead?: number;
    limit?: number;
    includeOverdueDays?: number;
  }): Promise<
    Array<{
      eventId: number;
      name: string;
      courseId?: number;
      courseName?: string;
      moduleName?: string;
      instanceId?: number;
      dueTimestamp: number;
      dueDateFormatted?: string;
      hoursRemaining: number;
      isOverdue: boolean;
      description: string;
      url?: string;
    }>
  > {
    const daysAhead = options?.daysAhead ?? 14;
    const includeOverdueDays = options?.includeOverdueDays ?? 2;
    const limit = options?.limit ?? 30;
    const nowUnix = Math.floor(Date.now() / 1000);
    const fromUnix = nowUnix - includeOverdueDays * 86400;
    const toUnix = nowUnix + daysAhead * 86400;

    let events: CalendarEvent[] = [];
    try {
      const resp = await this.client.call<{ events?: CalendarEvent[] }>(
        'core_calendar_get_action_events_by_timesort',
        {
          timesortfrom: fromUnix,
          timesortto: toUnix,
          limitnum: limit,
        }
      );
      events = resp.events ?? [];
    } catch {
      const resp = await this.client.call<{ events?: CalendarEvent[] }>(
        'core_calendar_get_calendar_upcoming_view'
      );
      events = (resp.events ?? []).filter(
        (e) => (e.timesort ?? e.timestart) <= toUnix
      );
    }

    return events
      .sort((a, b) => (a.timesort ?? a.timestart) - (b.timesort ?? b.timestart))
      .slice(0, limit)
      .map((e) => {
        const due = e.timesort ?? e.timestart;
        const hoursRemaining = Number(((due - nowUnix) / 3600).toFixed(1));
        return {
          eventId: e.id,
          name: e.name,
          courseId: e.course?.id,
          courseName: e.course?.fullname,
          moduleName: e.modulename,
          instanceId: e.instance,
          dueTimestamp: due,
          dueDateFormatted: formatTimestamp(due, this.timezone),
          hoursRemaining,
          isOverdue: due < nowUnix,
          description: htmlToMarkdown(e.description),
          url: e.action?.url || e.url,
        };
      });
  }

  // =========================================================================
  // Tareas y Entregas
  // =========================================================================

  public async getAssignments(courseIds?: number[]): Promise<
    Array<{
      id: number;
      cmid: number;
      courseId: number;
      courseName: string;
      name: string;
      dueTimestamp: number;
      dueDateFormatted?: string;
      allowOnlineText: boolean;
      allowFileUpload: boolean;
      maxGrade?: number;
      introSummary: string;
      attachmentsCount: number;
    }>
  > {
    const params: Record<string, unknown> = {};
    if (courseIds && courseIds.length > 0) {
      params.courseids = courseIds;
    }

    const resp = await this.client.call<{
      courses: Array<{
        id: number;
        fullname: string;
        shortname: string;
        assignments: MoodleAssignment[];
      }>;
    }>('mod_assign_get_assignments', params);

    const results: Array<{
      id: number;
      cmid: number;
      courseId: number;
      courseName: string;
      name: string;
      dueTimestamp: number;
      dueDateFormatted?: string;
      allowOnlineText: boolean;
      allowFileUpload: boolean;
      maxGrade?: number;
      introSummary: string;
      attachmentsCount: number;
    }> = [];

    for (const course of resp.courses || []) {
      for (const assign of course.assignments || []) {
        const configs = assign.configs || [];
        const allowOnlineText = configs.some(
          (c) => c.plugin === 'onlinetext' && c.name === 'enabled' && c.value === '1'
        );
        const allowFileUpload = configs.some(
          (c) => c.plugin === 'file' && c.name === 'enabled' && c.value === '1'
        );
        const introMd = htmlToMarkdown(assign.intro);

        results.push({
          id: assign.id,
          cmid: assign.cmid,
          courseId: course.id,
          courseName: course.fullname,
          name: assign.name,
          dueTimestamp: assign.duedate,
          dueDateFormatted: formatTimestamp(assign.duedate, this.timezone),
          allowOnlineText,
          allowFileUpload,
          maxGrade: assign.grade,
          introSummary: introMd.slice(0, 350),
          attachmentsCount: assign.introattachments?.length ?? 0,
        });
      }
    }

    return results.sort((a, b) => (a.dueTimestamp || Infinity) - (b.dueTimestamp || Infinity));
  }

  public async getAssignmentDetails(assignmentId: number): Promise<{
    id: number;
    cmid: number;
    courseId: number;
    courseName: string;
    name: string;
    instructionsMarkdown: string;
    dueDateFormatted?: string;
    cutoffDateFormatted?: string;
    allowOnlineText: boolean;
    allowFileUpload: boolean;
    submissionDraftsEnabled: boolean;
    attachments: Array<{ filename: string; fileurl: string; mimetype?: string; filesize?: number }>;
    submissionStatus: {
      status: string;
      gradingStatus?: string;
      canEdit?: boolean;
      canSubmit?: boolean;
      locked?: boolean;
      lastModifiedFormatted?: string;
      submittedOnlineText?: string;
      submittedFiles: Array<{ filename: string; fileurl: string; filesize?: number }>;
      gradeDisplay?: string;
      feedbackMarkdown?: string;
    };
  }> {
    const all = await this.client.call<{
      courses: Array<{ id: number; fullname: string; assignments: MoodleAssignment[] }>;
    }>('mod_assign_get_assignments');

    let foundAssign: MoodleAssignment | undefined;
    let foundCourseName = '';
    let foundCourseId = 0;

    for (const c of all.courses || []) {
      const match = (c.assignments || []).find((a) => a.id === assignmentId);
      if (match) {
        foundAssign = match;
        foundCourseName = c.fullname;
        foundCourseId = c.id;
        break;
      }
    }

    if (!foundAssign) {
      throw new Error(`No se encontró la tarea con assignmentId=${assignmentId}.`);
    }

    const statusResp = await this.client.call<SubmissionStatusResponse>(
      'mod_assign_get_submission_status',
      { assignid: assignmentId }
    );

    const configs = foundAssign.configs || [];
    const allowOnlineText = configs.some(
      (c) => c.plugin === 'onlinetext' && c.name === 'enabled' && c.value === '1'
    );
    const allowFileUpload = configs.some(
      (c) => c.plugin === 'file' && c.name === 'enabled' && c.value === '1'
    );

    const submission = statusResp.lastattempt?.submission;
    const submittedFiles: Array<{ filename: string; fileurl: string; filesize?: number }> = [];
    let submittedOnlineText: string | undefined;

    for (const plugin of submission?.plugins || []) {
      if (plugin.type === 'file' && plugin.fileareas) {
        for (const area of plugin.fileareas) {
          for (const f of area.files || []) {
            submittedFiles.push({
              filename: f.filename,
              fileurl: f.fileurl,
              filesize: f.filesize,
            });
          }
        }
      }
      if (plugin.type === 'onlinetext' && plugin.editorfields) {
        const field = plugin.editorfields[0];
        if (field?.text) {
          submittedOnlineText = htmlToMarkdown(field.text);
        }
      }
    }

    let feedbackMarkdown: string | undefined;
    for (const plugin of statusResp.feedback?.plugins || []) {
      if (plugin.type === 'comments' && plugin.editorfields?.[0]?.text) {
        feedbackMarkdown = htmlToMarkdown(plugin.editorfields[0].text);
      }
    }

    return {
      id: foundAssign.id,
      cmid: foundAssign.cmid,
      courseId: foundCourseId,
      courseName: foundCourseName,
      name: foundAssign.name,
      instructionsMarkdown: htmlToMarkdown(foundAssign.intro),
      dueDateFormatted: formatTimestamp(foundAssign.duedate, this.timezone),
      cutoffDateFormatted: formatTimestamp(foundAssign.cutoffdate, this.timezone),
      allowOnlineText,
      allowFileUpload,
      submissionDraftsEnabled: Boolean(foundAssign.submissiondrafts),
      attachments: (foundAssign.introattachments || []).map((a) => ({
        filename: a.filename,
        fileurl: a.fileurl,
        mimetype: a.mimetype,
        filesize: a.filesize,
      })),
      submissionStatus: {
        status: submission?.status || 'new',
        gradingStatus: statusResp.lastattempt?.gradingstatus,
        canEdit: statusResp.lastattempt?.canedit,
        canSubmit: statusResp.lastattempt?.cansubmit,
        locked: statusResp.lastattempt?.locked,
        lastModifiedFormatted: formatTimestamp(submission?.timemodified, this.timezone),
        submittedOnlineText,
        submittedFiles,
        gradeDisplay: statusResp.feedback?.gradefordisplay,
        feedbackMarkdown,
      },
    };
  }

  /**
   * PASO 1 (Seguro): Sube archivos al Draft Area de Moodle y genera una solicitud de confirmación.
   * No guarda ni entrega todavía la tarea hasta que se llame a `confirmAssignmentSubmission`.
   */
  public async prepareAssignmentSubmission(input: {
    assignmentId: number;
    onlineText?: string;
    filePaths?: string[];
    memoryFiles?: Array<{ filename: string; buffer: Buffer; mimeType?: string }>;
    submitForGrading?: boolean;
  }): Promise<PreparedAction<AssignmentSubmissionPayload>> {
    if (
      !input.onlineText &&
      (!input.filePaths || input.filePaths.length === 0) &&
      (!input.memoryFiles || input.memoryFiles.length === 0)
    ) {
      throw new Error('Debes proporcionar al menos un texto en línea o un archivo para entregar.');
    }

    const details = await this.getAssignmentDetails(input.assignmentId);
    if (details.submissionStatus.locked) {
      throw new Error(`La tarea "${details.name}" está bloqueada para entregas en Moodle.`);
    }

    let draftItemId = 0;
    const uploadedFiles: Array<{ filename: string; filesize?: number }> = [];

    for (const filePath of input.filePaths || []) {
      const resolved = path.resolve(filePath);
      const buffer = await fs.readFile(resolved);
      const filename = path.basename(resolved);
      const uploaded = await this.client.uploadFileToDraftArea(buffer, filename, {
        itemid: draftItemId,
      });
      draftItemId = uploaded.itemid;
      uploadedFiles.push({ filename: uploaded.filename, filesize: buffer.byteLength });
    }

    for (const mem of input.memoryFiles || []) {
      const uploaded = await this.client.uploadFileToDraftArea(mem.buffer, mem.filename, {
        itemid: draftItemId,
        mimeType: mem.mimeType,
      });
      draftItemId = uploaded.itemid;
      uploadedFiles.push({ filename: uploaded.filename, filesize: mem.buffer.byteLength });
    }

    const submitForGrading = Boolean(input.submitForGrading);
    const modeLabel = submitForGrading
      ? 'ENTREGA DEFINITIVA (submit_for_grading)'
      : 'GUARDAR COMO BORRADOR (draft)';

    const filesLabel =
      uploadedFiles.length > 0
        ? uploadedFiles.map((f) => `${f.filename} (${f.filesize ?? '?'} bytes)`).join(', ')
        : 'Sin archivos';

    const summary = [
      `Acción: ${modeLabel}`,
      `Materia: ${details.courseName}`,
      `Tarea: ${details.name} (ID ${details.id})`,
      `Fecha límite: ${details.dueDateFormatted ?? 'Sin fecha límite'}`,
      `Archivos en draft: ${filesLabel}`,
      input.onlineText ? `Texto en línea: "${input.onlineText.slice(0, 180)}"` : 'Texto en línea: (vacío)',
    ].join('\n');

    return this.confirmations.create<AssignmentSubmissionPayload>('assignment_submission', summary, {
      assignmentId: details.id,
      assignmentName: details.name,
      courseName: details.courseName,
      dueDateIso: details.dueDateFormatted,
      onlineText: input.onlineText,
      draftItemId: draftItemId > 0 ? draftItemId : undefined,
      uploadedFiles,
      submitForGrading,
    });
  }

  /**
   * PASO 2 (Confirmación): Ejecuta el guardado en Moodle (`mod_assign_save_submission`)
   * y opcionalmente la entrega definitiva (`mod_assign_submit_for_grading`).
   */
  public async confirmAssignmentSubmission(
    confirmationId: string,
    options?: { submitForGrading?: boolean }
  ): Promise<{
    assignmentId: number;
    assignmentName: string;
    savedDraft: boolean;
    submittedForGrading: boolean;
    warnings: unknown[];
  }> {
    const { payload } = this.confirmations.verifyPending<AssignmentSubmissionPayload>(
      confirmationId,
      'assignment_submission'
    );

    const plugindata: Record<string, unknown> = {};
    if (payload.onlineText !== undefined) {
      plugindata.onlinetext_editor = {
        text: payload.onlineText,
        format: 1, // HTML / texto estándar
        itemid: 0,
      };
    }
    if (payload.draftItemId) {
      plugindata.files_filemanager = payload.draftItemId;
    }

    const saveWarnings = await this.client.call<unknown[]>('mod_assign_save_submission', {
      assignmentid: payload.assignmentId,
      plugindata,
    });

    const shouldSubmitFinal =
      options?.submitForGrading !== undefined
        ? options.submitForGrading
        : payload.submitForGrading;

    let finalWarnings: unknown[] = [];
    if (shouldSubmitFinal) {
      finalWarnings = await this.client.call<unknown[]>('mod_assign_submit_for_grading', {
        assignmentid: payload.assignmentId,
        acceptsubmissionstatement: 1,
      });
    }

    this.confirmations.markConfirmed(confirmationId);

    return {
      assignmentId: payload.assignmentId,
      assignmentName: payload.assignmentName,
      savedDraft: true,
      submittedForGrading: shouldSubmitFinal,
      warnings: [...(Array.isArray(saveWarnings) ? saveWarnings : []), ...(Array.isArray(finalWarnings) ? finalWarnings : [])],
    };
  }

  // =========================================================================
  // Calificaciones y Foros
  // =========================================================================

  public async getGrades(courseId: number): Promise<
    Array<{
      name: string;
      module?: string | null;
      gradeFormatted?: string;
      percentage?: string;
      range: string;
      weight?: string;
      feedback: string;
    }>
  > {
    const userId = await this.getCurrentUserId();
    const resp = await this.client.call<{
      usergrades: Array<{ gradeitems: GradeItem[] }>;
    }>('gradereport_user_get_grade_items', {
      courseid: courseId,
      userid: userId,
    });

    const items = resp.usergrades?.[0]?.gradeitems ?? [];
    return items.map((item) => ({
      name: item.itemname || (item.itemtype === 'course' ? 'Total del curso' : item.itemtype),
      module: item.itemmodule,
      gradeFormatted: item.gradeformatted,
      percentage: item.percentageformatted,
      range: `${item.grademin ?? 0} - ${item.grademax ?? '?'}`,
      weight: item.weightformatted,
      feedback: htmlToMarkdown(item.feedback),
    }));
  }

  public async getCourseForums(courseId: number): Promise<
    Array<{ id: number; cmid: number; name: string; type: string; intro: string }>
  > {
    const forums = await this.client.call<MoodleForum[]>('mod_forum_get_forums_by_courses', {
      courseids: [courseId],
    });
    return forums.map((f) => ({
      id: f.id,
      cmid: f.cmid,
      name: f.name,
      type: f.type,
      intro: htmlToMarkdown(f.intro),
    }));
  }

  public async getForumDiscussions(forumId: number, limit = 15): Promise<
    Array<{
      discussionId: number;
      postId: number;
      subject: string;
      author?: string;
      createdFormatted?: string;
      repliesCount?: number;
      messageMarkdown: string;
    }>
  > {
    const resp = await this.client.call<{ discussions: ForumDiscussion[] }>(
      'mod_forum_get_forum_discussions',
      {
        forumid: forumId,
        perpage: limit,
        page: 0,
      }
    );

    return (resp.discussions || []).map((d) => ({
      discussionId: d.discussion,
      postId: d.id,
      subject: d.subject || d.name,
      author: d.userfullname,
      createdFormatted: formatTimestamp(d.created, this.timezone),
      repliesCount: d.numreplies,
      messageMarkdown: htmlToMarkdown(d.message),
    }));
  }

  public prepareForumReply(input: {
    postId: number;
    subject: string;
    message: string;
  }): PreparedAction<ForumReplyPayload> {
    const summary = [
      `Acción: PUBLICAR RESPUESTA EN FORO`,
      `Post padre ID: ${input.postId}`,
      `Asunto: ${input.subject}`,
      `Mensaje: "${input.message.slice(0, 220)}"`,
    ].join('\n');

    return this.confirmations.create<ForumReplyPayload>('forum_reply', summary, input);
  }

  public async confirmForumReply(confirmationId: string): Promise<{ postId: number }> {
    const { payload } = this.confirmations.verifyPending<ForumReplyPayload>(
      confirmationId,
      'forum_reply'
    );

    const resp = await this.client.call<{ postid: number }>('mod_forum_add_discussion_post', {
      postid: payload.postId,
      subject: payload.subject,
      message: payload.message,
      messageformat: 1,
    });

    this.confirmations.markConfirmed(confirmationId);
    return { postId: resp.postid };
  }

  // =========================================================================
  // Mensajería Interna
  // =========================================================================

  public async getConversations(limit = 20): Promise<
    Array<{
      conversationId: number;
      name: string;
      unreadCount: number;
      members: Array<{ id: number; fullname: string }>;
      lastMessage?: { text: string; dateFormatted?: string; fromUserId: number };
    }>
  > {
    const userId = await this.getCurrentUserId();
    const resp = await this.client.call<{ conversations: MoodleConversation[] }>(
      'core_message_get_conversations',
      {
        userid: userId,
        limitfrom: 0,
        limitnum: limit,
      }
    );

    return (resp.conversations || []).map((c) => {
      const otherMembers = (c.members || []).filter((m) => m.id !== userId);
      const label =
        c.name || otherMembers.map((m) => m.fullname).join(', ') || `Conversación #${c.id}`;
      const last = c.messages?.[0];
      return {
        conversationId: c.id,
        name: label,
        unreadCount: c.unreadcount ?? 0,
        members: (c.members || []).map((m) => ({ id: m.id, fullname: m.fullname })),
        lastMessage: last
          ? {
              text: htmlToMarkdown(last.text),
              dateFormatted: formatTimestamp(last.timecreated, this.timezone),
              fromUserId: last.useridfrom,
            }
          : undefined,
      };
    });
  }

  public async getConversationMessages(conversationId: number, limit = 20): Promise<
    Array<{
      id: number;
      fromUserId: number;
      fromName?: string;
      dateFormatted?: string;
      text: string;
    }>
  > {
    const userId = await this.getCurrentUserId();
    const resp = await this.client.call<{
      members: Array<{ id: number; fullname: string }>;
      messages: Array<{ id: number; useridfrom: number; text: string; timecreated: number }>;
    }>('core_message_get_conversation_messages', {
      currentuserid: userId,
      convid: conversationId,
      limitfrom: 0,
      limitnum: limit,
    });

    const memberMap = new Map((resp.members || []).map((m) => [m.id, m.fullname]));
    return (resp.messages || []).map((m) => ({
      id: m.id,
      fromUserId: m.useridfrom,
      fromName: memberMap.get(m.useridfrom),
      dateFormatted: formatTimestamp(m.timecreated, this.timezone),
      text: htmlToMarkdown(m.text),
    }));
  }

  public async searchUsersForMessage(query: string): Promise<Array<{ id: number; fullname: string }>> {
    const userId = await this.getCurrentUserId();
    try {
      const resp = await this.client.call<{
        contacts?: Array<{ id: number; fullname: string }>;
        noncontacts?: Array<{ id: number; fullname: string }>;
      }>('core_message_message_search_users', {
        userid: userId,
        search: query,
        limitnum: 15,
      });
      return [...(resp.contacts || []), ...(resp.noncontacts || [])].map((u) => ({
        id: u.id,
        fullname: u.fullname,
      }));
    } catch {
      const contacts = await this.client.call<Array<{ id: number; fullname: string }>>(
        'core_message_search_contacts',
        { searchtext: query }
      );
      return (contacts || []).map((u) => ({ id: u.id, fullname: u.fullname }));
    }
  }

  public prepareMessage(input: {
    conversationId?: number;
    toUserId?: number;
    recipientLabel?: string;
    text: string;
  }): PreparedAction<SendMessagePayload> {
    if (!input.conversationId && !input.toUserId) {
      throw new Error('Debes indicar `conversationId` o `toUserId` para preparar un mensaje.');
    }
    if (!input.text.trim()) {
      throw new Error('El texto del mensaje no puede estar vacío.');
    }

    const recipientLabel =
      input.recipientLabel ||
      (input.conversationId
        ? `Conversación #${input.conversationId}`
        : `Usuario #${input.toUserId}`);

    const summary = [
      `Acción: ENVIAR MENSAJE EN MOODLE`,
      `Destinatario: ${recipientLabel}`,
      `Mensaje:\n${input.text}`,
    ].join('\n');

    return this.confirmations.create<SendMessagePayload>('send_message', summary, {
      conversationId: input.conversationId,
      toUserId: input.toUserId,
      recipientLabel,
      text: input.text,
    });
  }

  public async confirmSendMessage(confirmationId: string): Promise<{
    sent: boolean;
    recipientLabel: string;
    messageId?: number;
  }> {
    const { payload } = this.confirmations.verifyPending<SendMessagePayload>(
      confirmationId,
      'send_message'
    );

    let messageId: number | undefined;

    if (payload.conversationId) {
      const resp = await this.client.call<Array<{ id?: number }>>(
        'core_message_send_messages_to_conversation',
        {
          conversationid: payload.conversationId,
          messages: [{ text: payload.text, textformat: 0 }],
        }
      );
      messageId = resp?.[0]?.id;
    } else if (payload.toUserId) {
      const resp = await this.client.call<Array<{ msgid?: number; errormessage?: string }>>(
        'core_message_send_instant_messages',
        {
          messages: [
            {
              touserid: payload.toUserId,
              text: payload.text,
              textformat: 0,
            },
          ],
        }
      );
      if (resp?.[0]?.errormessage) {
        throw new Error(`Moodle rechazó el mensaje: ${resp[0].errormessage}`);
      }
      messageId = resp?.[0]?.msgid;
    }

    this.confirmations.markConfirmed(confirmationId);
    return {
      sent: true,
      recipientLabel: payload.recipientLabel,
      messageId,
    };
  }

  public cancelConfirmation(confirmationId: string): { cancelled: boolean; summary?: string } {
    return this.confirmations.cancel(confirmationId);
  }

  public listPendingConfirmations(): PendingConfirmationRow[] {
    return this.confirmations.listPending();
  }

  // =========================================================================
  // Motor de Recordatorios
  // =========================================================================

  public createCustomReminder(input: {
    title: string;
    remindAtIso: string;
    notes?: string;
    courseId?: number;
    assignmentId?: number;
  }): CustomReminderRow {
    const parsedMs = Date.parse(input.remindAtIso);
    if (Number.isNaN(parsedMs)) {
      throw new Error(
        `Fecha inválida "${input.remindAtIso}". Usa formato ISO 8601 (ej. 2026-12-15T18:00:00-04:00).`
      );
    }
    const id = `rem_${crypto.randomBytes(4).toString('hex')}`;
    return this.db.createCustomReminder({
      id,
      title: input.title,
      notes: input.notes,
      courseId: input.courseId,
      assignmentId: input.assignmentId,
      remindAt: Math.floor(parsedMs / 1000),
    });
  }

  public listCustomReminders(includeSent = false): CustomReminderRow[] {
    return this.db.listCustomReminders(includeSent);
  }

  public deleteCustomReminder(id: string): boolean {
    return this.db.deleteCustomReminder(id);
  }

  /**
   * Evalúa qué recordatorios (entregas próximas de Moodle + recordatorios personalizados)
   * deben enviarse en este momento sin repetir notificaciones ya disparadas.
   */
  public async collectDueReminders(
    thresholdsHours: number[] = [72, 24, 3]
  ): Promise<DueReminderNotification[]> {
    const sortedThresholds = [...thresholdsHours].sort((a, b) => a - b); // ej. [3, 24, 72]
    const maxHours = Math.max(...sortedThresholds, 72);
    const daysAhead = Math.ceil(maxHours / 24) + 1;

    const notifications: DueReminderNotification[] = [];

    // 1. Recordatorios automáticos de entregas de Moodle
    const deadlines = await this.getUpcomingDeadlines({
      daysAhead,
      includeOverdueDays: 0,
      limit: 50,
    });

    for (const item of deadlines) {
      if (item.isOverdue) continue;

      // Encuentra el umbral más cercano/urgente que aplica (ej. si faltan 2.5h -> aplica umbral 3h)
      const matchedThreshold = sortedThresholds.find((h) => item.hoursRemaining <= h);
      if (matchedThreshold === undefined) continue;

      const thresholdLabel = `${matchedThreshold}h`;
      const key = `moodle:${item.eventId}:${thresholdLabel}`;
      if (!this.db.hasNotificationBeenSent(key)) {
        notifications.push({
          kind: 'moodle_deadline',
          notificationKey: key,
          eventId: item.eventId,
          thresholdLabel,
          title: item.name,
          courseName: item.courseName,
          dueDateFormatted: item.dueDateFormatted,
          hoursRemaining: item.hoursRemaining,
          url: item.url,
        });
      }
    }

    // 2. Recordatorios personalizados creados por el usuario
    const nowUnix = Math.floor(Date.now() / 1000);
    const dueCustom = this.db.getDueCustomReminders(nowUnix);
    for (const rem of dueCustom) {
      notifications.push({
        kind: 'custom_reminder',
        notificationKey: `custom:${rem.id}`,
        customReminderId: rem.id,
        thresholdLabel: 'custom',
        title: rem.title,
        dueDateFormatted: formatTimestamp(rem.remind_at, this.timezone),
        notes: rem.notes ?? undefined,
      });
    }

    // 3. Nuevos anuncios de profesores (últimas 24h)
    try {
      const announcements = await this.analytics.getCourseAnnouncements({
        sinceHours: 24,
        limitPerForum: 3,
      });
      for (const ann of announcements) {
        const key = `announcement:${ann.discussionId}`;
        if (!this.db.hasNotificationBeenSent(key)) {
          notifications.push({
            kind: 'new_announcement',
            notificationKey: key,
            eventId: ann.discussionId,
            thresholdLabel: 'announcement',
            title: ann.subject,
            courseName: ann.courseName,
            author: ann.author,
            dueDateFormatted: ann.createdFormatted,
            notes: ann.messageMarkdown.slice(0, 450),
          });
        }
      }
    } catch {
      // No interrumpir recordatorios de fechas límite si un foro falla
    }

    return notifications;
  }

  public markReminderDispatched(notification: DueReminderNotification): void {
    if (
      (notification.kind === 'moodle_deadline' || notification.kind === 'new_announcement') &&
      notification.eventId !== undefined
    ) {
      this.db.markNotificationSent(
        notification.notificationKey,
        notification.eventId,
        notification.thresholdLabel
      );
    } else if (notification.kind === 'custom_reminder' && notification.customReminderId) {
      this.db.markCustomReminderSent(notification.customReminderId);
    }
  }
}
