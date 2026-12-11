import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export interface CachedCourse {
  id: number;
  shortname: string;
  fullname: string;
  updated_at: number;
}

export interface CustomReminderRow {
  id: string;
  title: string;
  notes: string | null;
  course_id: number | null;
  assignment_id: number | null;
  remind_at: number; // Unix timestamp en segundos
  sent: number; // 0 o 1
  created_at: number;
}

export type ConfirmationActionType = 'assignment_submission' | 'send_message' | 'forum_reply';
export type ConfirmationStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired';

export interface PendingConfirmationRow {
  id: string;
  action_type: ConfirmationActionType;
  summary: string;
  payload_json: string;
  status: ConfirmationStatus;
  created_at: number;
  expires_at: number;
}

export class LocalDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS courses_cache (
        id INTEGER PRIMARY KEY,
        shortname TEXT NOT NULL,
        fullname TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_reminders (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT,
        course_id INTEGER,
        assignment_id INTEGER,
        remind_at INTEGER NOT NULL,
        sent INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sent_notifications (
        notification_key TEXT PRIMARY KEY,
        event_id INTEGER NOT NULL,
        threshold_label TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_confirmations (
        id TEXT PRIMARY KEY,
        action_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  public close(): void {
    this.db.close();
  }

  // --- Caché de cursos ---

  public upsertCourses(courses: Array<{ id: number; shortname: string; fullname: string }>): void {
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT INTO courses_cache (id, shortname, fullname, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        shortname = excluded.shortname,
        fullname = excluded.fullname,
        updated_at = excluded.updated_at
    `);
    for (const c of courses) {
      stmt.run(c.id, c.shortname, c.fullname, now);
    }
  }

  public getCachedCourses(): CachedCourse[] {
    const stmt = this.db.prepare('SELECT id, shortname, fullname, updated_at FROM courses_cache ORDER BY fullname ASC');
    return stmt.all() as unknown as CachedCourse[];
  }

  // --- Notificaciones enviadas (antispam de recordatorios automáticos) ---

  public hasNotificationBeenSent(notificationKey: string): boolean {
    const stmt = this.db.prepare('SELECT 1 FROM sent_notifications WHERE notification_key = ?');
    return stmt.get(notificationKey) !== undefined;
  }

  public markNotificationSent(notificationKey: string, eventId: number, thresholdLabel: string): void {
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO sent_notifications (notification_key, event_id, threshold_label, sent_at)
      VALUES (?, ?, ?, ?)
    `);
    stmt.run(notificationKey, eventId, thresholdLabel, now);
  }

  // --- Recordatorios personalizados ---

  public createCustomReminder(input: {
    id: string;
    title: string;
    notes?: string;
    courseId?: number;
    assignmentId?: number;
    remindAt: number;
  }): CustomReminderRow {
    const now = Math.floor(Date.now() / 1000);
    const stmt = this.db.prepare(`
      INSERT INTO custom_reminders (id, title, notes, course_id, assignment_id, remind_at, sent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `);
    stmt.run(
      input.id,
      input.title,
      input.notes ?? null,
      input.courseId ?? null,
      input.assignmentId ?? null,
      input.remindAt,
      now
    );

    return {
      id: input.id,
      title: input.title,
      notes: input.notes ?? null,
      course_id: input.courseId ?? null,
      assignment_id: input.assignmentId ?? null,
      remind_at: input.remindAt,
      sent: 0,
      created_at: now,
    };
  }

  public listCustomReminders(includeSent = false): CustomReminderRow[] {
    const query = includeSent
      ? 'SELECT * FROM custom_reminders ORDER BY remind_at ASC'
      : 'SELECT * FROM custom_reminders WHERE sent = 0 ORDER BY remind_at ASC';
    return this.db.prepare(query).all() as unknown as CustomReminderRow[];
  }

  public getDueCustomReminders(nowUnix: number): CustomReminderRow[] {
    const stmt = this.db.prepare(
      'SELECT * FROM custom_reminders WHERE sent = 0 AND remind_at <= ? ORDER BY remind_at ASC'
    );
    return stmt.all(nowUnix) as unknown as CustomReminderRow[];
  }

  public markCustomReminderSent(id: string): void {
    this.db.prepare('UPDATE custom_reminders SET sent = 1 WHERE id = ?').run(id);
  }

  public deleteCustomReminder(id: string): boolean {
    const res = this.db.prepare('DELETE FROM custom_reminders WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // --- Confirmaciones en 2 pasos (Seguridad) ---

  public createPendingConfirmation(row: {
    id: string;
    actionType: ConfirmationActionType;
    summary: string;
    payloadJson: string;
    expiresAt: number;
  }): PendingConfirmationRow {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO pending_confirmations (id, action_type, summary, payload_json, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(row.id, row.actionType, row.summary, row.payloadJson, now, row.expiresAt);

    return {
      id: row.id,
      action_type: row.actionType,
      summary: row.summary,
      payload_json: row.payloadJson,
      status: 'pending',
      created_at: now,
      expires_at: row.expiresAt,
    };
  }

  public getPendingConfirmation(id: string): PendingConfirmationRow | undefined {
    return this.db
      .prepare('SELECT * FROM pending_confirmations WHERE id = ?')
      .get(id) as unknown as PendingConfirmationRow | undefined;
  }

  public listActiveConfirmations(): PendingConfirmationRow[] {
    const now = Math.floor(Date.now() / 1000);
    return this.db
      .prepare(
        `SELECT * FROM pending_confirmations
         WHERE status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC`
      )
      .all(now) as unknown as PendingConfirmationRow[];
  }

  public updateConfirmationStatus(id: string, status: ConfirmationStatus): boolean {
    const res = this.db
      .prepare('UPDATE pending_confirmations SET status = ? WHERE id = ?')
      .run(status, id);
    return Number(res.changes) > 0;
  }
}
