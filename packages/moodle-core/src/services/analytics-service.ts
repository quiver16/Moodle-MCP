import type { MoodleService } from './moodle-service.js';
import { formatTimestamp } from './moodle-service.js';
import { htmlToMarkdown } from '../parsers/content-parser.js';
import type { ForumDiscussion, MoodleForum, SubmissionStatusResponse } from '../types/moodle.js';

export interface CourseAnnouncement {
  courseId: number;
  courseName: string;
  forumId: number;
  forumName: string;
  discussionId: number;
  postId: number;
  subject: string;
  author?: string;
  createdTimestamp: number;
  createdFormatted?: string;
  messageMarkdown: string;
}

export interface MaterialSearchHit {
  courseId: number;
  courseName: string;
  sectionName: string;
  moduleId: number;
  modname: string;
  moduleName: string;
  url?: string;
  matchedIn: string[];
  files: Array<{ filename: string; fileurl?: string; mimetype?: string }>;
}

export interface ActionableTask {
  assignmentId: number;
  cmid: number;
  courseId: number;
  courseName: string;
  name: string;
  dueTimestamp: number;
  dueDateFormatted?: string;
  hoursRemaining: number;
  submissionState: 'new' | 'draft' | 'reopened' | 'submitted' | 'unknown';
  category: 'overdue_unsubmitted' | 'draft_pending' | 'upcoming_unsubmitted';
  priority: 'critical' | 'high' | 'medium' | 'low';
  canEdit?: boolean;
  locked?: boolean;
}

export interface StudyLoadWeek {
  weekStartIso: string;
  weekLabel: string;
  taskCount: number;
  loadLevel: 'baja' | 'media' | 'alta';
  tasks: Array<{
    assignmentId: number;
    name: string;
    courseName: string;
    dueDateFormatted?: string;
  }>;
}

export interface CourseGradeSummary {
  courseId: number;
  courseName: string;
  courseTotalFormatted?: string;
  courseTotalPercentage?: string;
  gradedItemsCount: number;
  recentGradedItems: Array<{
    name: string;
    gradeFormatted?: string;
    percentage?: string;
  }>;
}

function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export class MoodleAnalyticsService {
  constructor(private readonly service: MoodleService) {}

  /**
   * Obtiene anuncios de profesores (foros tipo `news`) de una materia o de todas las activas.
   */
  public async getCourseAnnouncements(options?: {
    courseId?: number;
    limitPerForum?: number;
    sinceHours?: number;
  }): Promise<CourseAnnouncement[]> {
    const courses = options?.courseId
      ? [await this.service.resolveCourseId(options.courseId)]
      : await this.service.getCourses();

    if (courses.length === 0) return [];

    const courseMap = new Map(courses.map((c) => [c.id, c.fullname]));
    const courseIds = courses.map((c) => c.id);

    const forums = await this.service.client.call<MoodleForum[]>(
      'mod_forum_get_forums_by_courses',
      { courseids: courseIds }
    );

    const newsForums = (forums || []).filter(
      (f) =>
        f.type === 'news' ||
        normalize(f.name).includes('aviso') ||
        normalize(f.name).includes('novedad') ||
        normalize(f.name).includes('anuncio')
    );

    const limitPerForum = options?.limitPerForum ?? 5;
    const minTimestamp = options?.sinceHours
      ? Math.floor(Date.now() / 1000) - options.sinceHours * 3600
      : 0;

    const batches = await mapWithConcurrency(newsForums, 4, async (forum) => {
      try {
        const resp = await this.service.client.call<{ discussions: ForumDiscussion[] }>(
          'mod_forum_get_forum_discussions',
          {
            forumid: forum.id,
            perpage: limitPerForum,
            page: 0,
          }
        );
        return (resp.discussions || [])
          .filter((d) => d.created >= minTimestamp)
          .map<CourseAnnouncement>((d) => ({
            courseId: forum.course,
            courseName: courseMap.get(forum.course) || `Curso #${forum.course}`,
            forumId: forum.id,
            forumName: forum.name,
            discussionId: d.discussion,
            postId: d.id,
            subject: d.subject || d.name,
            author: d.userfullname,
            createdTimestamp: d.created,
            createdFormatted: formatTimestamp(d.created, this.service.timezone),
            messageMarkdown: htmlToMarkdown(d.message).slice(0, 1200),
          }));
      } catch {
        return [] as CourseAnnouncement[];
      }
    });

    return batches
      .flat()
      .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  }

  /**
   * Busca materiales, archivos, recursos y módulos por palabra clave en todas las materias activas
   * (o dentro de una materia específica).
   */
  public async searchCourseMaterials(
    query: string,
    options?: { courseId?: number; maxResults?: number }
  ): Promise<MaterialSearchHit[]> {
    const terms = normalize(query)
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    if (terms.length === 0) return [];

    const courses = options?.courseId
      ? [await this.service.resolveCourseId(options.courseId)]
      : await this.service.getCourses();

    const hitsByCourse = await mapWithConcurrency(courses, 4, async (course) => {
      try {
        const sections = await this.service.getCourseContents(course.id);
        const hits: MaterialSearchHit[] = [];

        for (const sec of sections) {
          const secText = normalize(`${sec.name} ${sec.summary}`);
          for (const mod of sec.modules) {
            const matchedIn: string[] = [];
            const nameNorm = normalize(mod.name);
            const descNorm = normalize(mod.description);
            const filesNorm = mod.files.map((f) => normalize(f.filename)).join(' ');

            const matchesAll = terms.every(
              (t) =>
                nameNorm.includes(t) ||
                descNorm.includes(t) ||
                filesNorm.includes(t) ||
                secText.includes(t)
            );

            if (!matchesAll) continue;

            if (terms.some((t) => nameNorm.includes(t))) matchedIn.push('título');
            if (terms.some((t) => filesNorm.includes(t))) matchedIn.push('archivo');
            if (terms.some((t) => descNorm.includes(t))) matchedIn.push('descripción');
            if (terms.some((t) => secText.includes(t))) matchedIn.push('sección');

            hits.push({
              courseId: course.id,
              courseName: course.fullname,
              sectionName: sec.name,
              moduleId: mod.id,
              modname: mod.modname,
              moduleName: mod.name,
              url: mod.url,
              matchedIn,
              files: mod.files.map((f) => ({
                filename: f.filename,
                fileurl: f.fileurl,
                mimetype: f.mimetype,
              })),
            });
          }
        }
        return hits;
      } catch {
        return [] as MaterialSearchHit[];
      }
    });

    return hitsByCourse.flat().slice(0, options?.maxResults ?? 25);
  }

  /**
   * Obtiene el resumen global de calificaciones para todas las materias activas.
   */
  public async getAllGradesOverview(): Promise<CourseGradeSummary[]> {
    const courses = await this.service.getCourses();

    return mapWithConcurrency(courses, 4, async (course) => {
      try {
        const items = await this.service.getGrades(course.id);
        const totalItem = items.find(
          (i) => normalize(i.name).includes('total del curso') || i.module == null
        );
        const gradedItems = items.filter(
          (i) =>
            i !== totalItem &&
            i.gradeFormatted &&
            i.gradeFormatted !== '-' &&
            i.gradeFormatted.trim() !== ''
        );

        return {
          courseId: course.id,
          courseName: course.fullname,
          courseTotalFormatted: totalItem?.gradeFormatted,
          courseTotalPercentage: totalItem?.percentage,
          gradedItemsCount: gradedItems.length,
          recentGradedItems: gradedItems.slice(-4).map((g) => ({
            name: g.name,
            gradeFormatted: g.gradeFormatted,
            percentage: g.percentage,
          })),
        };
      } catch {
        return {
          courseId: course.id,
          courseName: course.fullname,
          gradedItemsCount: 0,
          recentGradedItems: [],
        };
      }
    });
  }

  /**
   * Cruza tareas con su estado real de entrega (`mod_assign_get_submission_status`)
   * para devolver SOLO las tareas que realmente requieren acción (no entregadas o en borrador).
   */
  public async getActionableTasks(options?: {
    courseId?: number;
    includeOverdueDays?: number;
    upcomingDays?: number;
  }): Promise<ActionableTask[]> {
    const includeOverdueDays = options?.includeOverdueDays ?? 30;
    const upcomingDays = options?.upcomingDays ?? 45;
    const nowUnix = Math.floor(Date.now() / 1000);
    const minDue = nowUnix - includeOverdueDays * 86400;
    const maxDue = nowUnix + upcomingDays * 86400;

    const allAssignments = await this.service.getAssignments(
      options?.courseId ? [options.courseId] : undefined
    );

    const candidates = allAssignments.filter(
      (a) => a.dueTimestamp > 0 && a.dueTimestamp >= minDue && a.dueTimestamp <= maxDue
    );

    const checked = await mapWithConcurrency(
      candidates,
      5,
      async (assign): Promise<ActionableTask | null> => {
      try {
        const statusResp = await this.service.client.call<SubmissionStatusResponse>(
          'mod_assign_get_submission_status',
          { assignid: assign.id }
        );
        const rawStatus = statusResp.lastattempt?.submission?.status || 'new';
        const locked = Boolean(statusResp.lastattempt?.locked);
        const canEdit = statusResp.lastattempt?.canedit;

        // Si ya fue entregada definitivamente, no es una tarea pendiente accionable
        if (rawStatus === 'submitted') {
          return null;
        }

        const hoursRemaining = Number(((assign.dueTimestamp - nowUnix) / 3600).toFixed(1));
        const isOverdue = assign.dueTimestamp < nowUnix;

        let category: ActionableTask['category'];
        if (isOverdue) {
          category = 'overdue_unsubmitted';
        } else if (rawStatus === 'draft') {
          category = 'draft_pending';
        } else {
          category = 'upcoming_unsubmitted';
        }

        let priority: ActionableTask['priority'];
        if (isOverdue || hoursRemaining <= 24) {
          priority = 'critical';
        } else if (hoursRemaining <= 72) {
          priority = 'high';
        } else if (hoursRemaining <= 168) {
          priority = 'medium';
        } else {
          priority = 'low';
        }

        return {
          assignmentId: assign.id,
          cmid: assign.cmid,
          courseId: assign.courseId,
          courseName: assign.courseName,
          name: assign.name,
          dueTimestamp: assign.dueTimestamp,
          dueDateFormatted: assign.dueDateFormatted,
          hoursRemaining,
          submissionState: (['new', 'draft', 'reopened', 'submitted'].includes(rawStatus)
            ? rawStatus
            : 'unknown') as ActionableTask['submissionState'],
          category,
          priority,
          canEdit,
          locked,
        } satisfies ActionableTask;
      } catch {
        return null;
      }
    });

    return checked
      .filter((t): t is ActionableTask => t !== null)
      .sort((a, b) => a.dueTimestamp - b.dueTimestamp);
  }

  public async getOverdueAssignments(maxPastDays = 45): Promise<ActionableTask[]> {
    const tasks = await this.getActionableTasks({
      includeOverdueDays: maxPastDays,
      upcomingDays: 0,
    });
    return tasks.filter((t) => t.category === 'overdue_unsubmitted');
  }

  /**
   * Agrupa las tareas accionables futuras por semana calendario para detectar semanas pesadas.
   */
  public async getStudyLoad(weeksAhead = 6): Promise<StudyLoadWeek[]> {
    const tasks = await this.getActionableTasks({
      includeOverdueDays: 0,
      upcomingDays: weeksAhead * 7,
    });

    const weekMap = new Map<string, StudyLoadWeek>();

    for (const t of tasks) {
      const date = new Date(t.dueTimestamp * 1000);
      // Lunes de esa semana en UTC
      const day = date.getUTCDay();
      const diffToMonday = day === 0 ? -6 : 1 - day;
      const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + diffToMonday));
      const weekKey = monday.toISOString().slice(0, 10);

      let entry = weekMap.get(weekKey);
      if (!entry) {
        entry = {
          weekStartIso: weekKey,
          weekLabel: `Semana del ${formatTimestamp(Math.floor(monday.getTime() / 1000), this.service.timezone)?.split(',')[0] ?? weekKey}`,
          taskCount: 0,
          loadLevel: 'baja',
          tasks: [],
        };
        weekMap.set(weekKey, entry);
      }

      entry.tasks.push({
        assignmentId: t.assignmentId,
        name: t.name,
        courseName: t.courseName,
        dueDateFormatted: t.dueDateFormatted,
      });
      entry.taskCount = entry.tasks.length;
      entry.loadLevel =
        entry.taskCount >= 5 ? 'alta' : entry.taskCount >= 3 ? 'media' : 'baja';
    }

    return [...weekMap.values()].sort((a, b) => a.weekStartIso.localeCompare(b.weekStartIso));
  }

  /**
   * Resumen diario completo: tareas vencidas sin entregar, entregas de hoy/48h,
   * eventos del calendario, anuncios recientes (72h) y recordatorios personalizados.
   */
  public async getDailyBriefing(): Promise<{
    generatedAt: string;
    overdueCount: number;
    overdueTasks: ActionableTask[];
    upcomingTasks48h: ActionableTask[];
    upcomingCalendarEvents7d: Awaited<ReturnType<MoodleService['getUpcomingDeadlines']>>;
    recentAnnouncements72h: CourseAnnouncement[];
    customRemindersCount: number;
    customReminders: ReturnType<MoodleService['listCustomReminders']>;
  }> {
    const [actionable, calendarEvents, announcements] = await Promise.all([
      this.getActionableTasks({ includeOverdueDays: 30, upcomingDays: 3 }),
      this.service.getUpcomingDeadlines({ daysAhead: 7, includeOverdueDays: 2, limit: 15 }),
      this.getCourseAnnouncements({ sinceHours: 72, limitPerForum: 3 }),
    ]);

    const overdueTasks = actionable.filter((t) => t.category === 'overdue_unsubmitted');
    const upcomingTasks48h = actionable.filter(
      (t) => t.category !== 'overdue_unsubmitted' && t.hoursRemaining <= 48
    );
    const customReminders = this.service.listCustomReminders(false);

    return {
      generatedAt: new Date().toISOString(),
      overdueCount: overdueTasks.length,
      overdueTasks,
      upcomingTasks48h,
      upcomingCalendarEvents7d: calendarEvents,
      recentAnnouncements72h: announcements.slice(0, 8),
      customRemindersCount: customReminders.length,
      customReminders,
    };
  }

  /**
   * Revisión semanal completa: carga de los próximos 14 días, vencidas sin entregar,
   * anuncios de los últimos 7 días y resumen global de calificaciones.
   */
  public async getWeeklyReview(): Promise<{
    generatedAt: string;
    overdueTasks: ActionableTask[];
    upcomingTasks14d: ActionableTask[];
    studyLoad: StudyLoadWeek[];
    recentAnnouncements7d: CourseAnnouncement[];
    gradesOverview: CourseGradeSummary[];
  }> {
    const [actionable, studyLoad, announcements, gradesOverview] = await Promise.all([
      this.getActionableTasks({ includeOverdueDays: 30, upcomingDays: 14 }),
      this.getStudyLoad(4),
      this.getCourseAnnouncements({ sinceHours: 168, limitPerForum: 5 }),
      this.getAllGradesOverview(),
    ]);

    return {
      generatedAt: new Date().toISOString(),
      overdueTasks: actionable.filter((t) => t.category === 'overdue_unsubmitted'),
      upcomingTasks14d: actionable.filter((t) => t.category !== 'overdue_unsubmitted'),
      studyLoad,
      recentAnnouncements7d: announcements.slice(0, 12),
      gradesOverview,
    };
  }
}
