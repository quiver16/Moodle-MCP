import cron, { type ScheduledTask } from 'node-cron';
import type { Bot } from 'grammy';
import type { DueReminderNotification, MoodleService } from '@moodle-mcp/core';

export function formatReminderMessage(n: DueReminderNotification): string {
  if (n.kind === 'custom_reminder') {
    const lines = [
      `⏰ Recordatorio personalizado`,
      `• ${n.title}`,
      n.dueDateFormatted ? `• Programado para: ${n.dueDateFormatted}` : '',
      n.notes ? `• Notas: ${n.notes}` : '',
    ].filter(Boolean);
    return lines.join('\n');
  }

  if (n.kind === 'new_announcement') {
    const lines = [
      `📢 Nuevo anuncio de profesor`,
      n.courseName ? `• Materia: ${n.courseName}` : '',
      `• Asunto: ${n.title}`,
      n.author ? `• Autor: ${n.author}` : '',
      n.dueDateFormatted ? `• Fecha: ${n.dueDateFormatted}` : '',
      n.notes ? `\n${n.notes}` : '',
    ].filter(Boolean);
    return lines.join('\n');
  }

  const icon =
    (n.hoursRemaining ?? 99) <= 6 ? '🔴' : (n.hoursRemaining ?? 99) <= 24 ? '🟠' : '🟡';

  const lines = [
    `${icon} Recordatorio de entrega Moodle (umbral ${n.thresholdLabel})`,
    `• ${n.title}`,
    n.courseName ? `• Materia: ${n.courseName}` : '',
    n.dueDateFormatted ? `• Vence: ${n.dueDateFormatted}` : '',
    n.hoursRemaining !== undefined ? `• Tiempo restante: ~${n.hoursRemaining} h` : '',
    n.url ? `• Enlace: ${n.url}` : '',
  ].filter(Boolean);

  return lines.join('\n');
}

export async function formatDailyBriefingText(service: MoodleService): Promise<string> {
  const b = await service.analytics.getDailyBriefing();
  const sections: string[] = ['☀️ Resumen Diario de Moodle'];

  if (b.overdueTasks.length > 0) {
    sections.push(
      `\n🔴 Tareas vencidas SIN entregar (${b.overdueTasks.length}):\n` +
        b.overdueTasks
          .slice(0, 6)
          .map((t) => `• ${t.name} (${t.courseName}) — venció: ${t.dueDateFormatted ?? 'N/A'}`)
          .join('\n')
    );
  } else {
    sections.push('\n✅ Sin tareas vencidas pendientes por entregar.');
  }

  if (b.upcomingTasks48h.length > 0) {
    sections.push(
      `\n🟠 Tareas próximas en 48h (${b.upcomingTasks48h.length}):\n` +
        b.upcomingTasks48h
          .map(
            (t) =>
              `• [${t.submissionState === 'draft' ? 'BORRADOR' : `${t.hoursRemaining}h`}] ${t.name} (${t.courseName}) — ${t.dueDateFormatted ?? 'N/A'}`
          )
          .join('\n')
    );
  }

  if (b.upcomingCalendarEvents7d.length > 0) {
    sections.push(
      `\n📅 Agenda próximos 7 días (${b.upcomingCalendarEvents7d.length}):\n` +
        b.upcomingCalendarEvents7d
          .slice(0, 8)
          .map((e) => {
            const tag = e.isOverdue ? '⚠️ vencido' : `⏳ ${e.hoursRemaining}h`;
            return `• [${tag}] ${e.name} (${e.courseName ?? 'General'}) — ${e.dueDateFormatted ?? 'N/A'}`;
          })
          .join('\n')
    );
  }

  if (b.recentAnnouncements72h.length > 0) {
    sections.push(
      `\n📢 Anuncios recientes (72h):\n` +
        b.recentAnnouncements72h
          .slice(0, 5)
          .map((a) => `• ${a.subject} — ${a.courseName} (${a.createdFormatted ?? ''})`)
          .join('\n')
    );
  }

  if (b.customReminders.length > 0) {
    sections.push(
      `\n⏰ Recordatorios personalizados activos: ${b.customReminders.length}`
    );
  }

  return sections.join('\n');
}

export class ReminderScheduler {
  private reminderTask?: ScheduledTask;
  private briefingTask?: ScheduledTask;

  constructor(
    private readonly service: MoodleService,
    private readonly bot: Bot,
    private readonly targetChatId: number,
    private readonly cronExpr: string,
    private readonly thresholdsHours: number[],
    private readonly dailyBriefingCron = '0 8 * * *'
  ) {}

  public start(): void {
    if (!cron.validate(this.cronExpr)) {
      throw new Error(`Expresión REMINDER_CRON inválida: "${this.cronExpr}"`);
    }

    this.reminderTask = cron.schedule(
      this.cronExpr,
      async () => {
        try {
          await this.runCheck();
        } catch (err) {
          console.error('[reminder-scheduler] Error al verificar recordatorios:', err);
        }
      },
      { timezone: this.service.timezone }
    );

    console.log(
      `[reminder-scheduler] Activo con cron "${this.cronExpr}" (umbrales: ${this.thresholdsHours.join(', ')}h, avisos nuevos: sí)`
    );

    if (
      this.dailyBriefingCron &&
      this.dailyBriefingCron.toLowerCase() !== 'off' &&
      cron.validate(this.dailyBriefingCron)
    ) {
      this.briefingTask = cron.schedule(
        this.dailyBriefingCron,
        async () => {
          try {
            await this.sendDailyBriefing();
          } catch (err) {
            console.error('[reminder-scheduler] Error enviando resumen diario:', err);
          }
        },
        { timezone: this.service.timezone }
      );
      console.log(
        `[reminder-scheduler] Briefing diario activo con cron "${this.dailyBriefingCron}" (${this.service.timezone})`
      );
    }
  }

  public stop(): void {
    this.reminderTask?.stop();
    this.briefingTask?.stop();
  }

  public async sendDailyBriefing(): Promise<void> {
    const text = await formatDailyBriefingText(this.service);
    const MAX = 3900;
    for (let i = 0; i < text.length; i += MAX) {
      await this.bot.api.sendMessage(this.targetChatId, text.slice(i, i + MAX));
    }
  }

  public async runCheck(): Promise<number> {
    const due = await this.service.collectDueReminders(this.thresholdsHours);
    let dispatched = 0;

    for (const notification of due) {
      const text = formatReminderMessage(notification);
      await this.bot.api.sendMessage(this.targetChatId, text.slice(0, 3900));
      this.service.markReminderDispatched(notification);
      dispatched += 1;
    }

    return dispatched;
  }
}
