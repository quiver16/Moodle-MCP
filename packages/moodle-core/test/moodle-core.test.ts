import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  flattenMoodleParams,
  buildSsoLaunchUrl,
  parseMoodleMobileCallback,
  htmlToMarkdown,
  LocalDatabase,
  ConfirmationManager,
  MoodleClient,
  MoodleService,
  DownloadManager,
  sanitizeFilename,
} from '../src/index.js';

describe('flattenMoodleParams', () => {
  it('serializa objetos y arreglos anidados al formato PHP de Moodle', () => {
    const entries = flattenMoodleParams({
      courseids: [10, 20],
      plugindata: {
        onlinetext_editor: {
          text: '<p>Hola</p>',
          format: 1,
        },
        files_filemanager: 999,
      },
      accept: true,
    });

    expect(entries).toEqual([
      ['courseids[0]', '10'],
      ['courseids[1]', '20'],
      ['plugindata[onlinetext_editor][text]', '<p>Hola</p>'],
      ['plugindata[onlinetext_editor][format]', '1'],
      ['plugindata[files_filemanager]', '999'],
      ['accept', '1'],
    ]);
  });
});

describe('SSO Helper', () => {
  it('construye launchUrl oficial para moodle_mobile_app', () => {
    const info = buildSsoLaunchUrl('https://campus.uni.edu/', { passport: '12345' });
    expect(info.launchUrl).toBe(
      'https://campus.uni.edu/admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=12345&urlscheme=moodlemobile'
    );
  });

  it('decodifica callback moodlemobile://token=<base64>', () => {
    const payload = Buffer.from('sig123:::abcdef1234567890abcdef1234567890:::priv999').toString(
      'base64'
    );
    const parsed = parseMoodleMobileCallback(`moodlemobile://token=${payload}`);
    expect(parsed.signature).toBe('sig123');
    expect(parsed.token).toBe('abcdef1234567890abcdef1234567890');
    expect(parsed.privateToken).toBe('priv999');
  });

  it('acepta token hexadecimal directo de /user/managetoken.php', () => {
    const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const parsed = parseMoodleMobileCallback(hex);
    expect(parsed.token).toBe(hex);
  });
});

describe('htmlToMarkdown', () => {
  it('limpia scripts y convierte HTML de Moodle a Markdown', () => {
    const md = htmlToMarkdown('<h2>Entrega 1</h2><script>alert(1)</script><p>Subir en <strong>PDF</strong>.</p>');
    expect(md).toContain('## Entrega 1');
    expect(md).toContain('**PDF**');
    expect(md).not.toContain('alert(1)');
  });
});

describe('ConfirmationManager + LocalDatabase (SQLite en memoria)', () => {
  let db: LocalDatabase;

  afterEach(() => {
    db?.close();
  });

  it('crea, verifica, confirma y bloquea doble ejecución', () => {
    db = new LocalDatabase(':memory:');
    const manager = new ConfirmationManager(db, 300);

    const prepared = manager.create('send_message', 'Enviar hola', { toUserId: 7, text: 'Hola' });
    expect(prepared.confirmationId).toMatch(/^conf_/);

    const verified = manager.verifyPending<{ toUserId: number; text: string }>(
      prepared.confirmationId,
      'send_message'
    );
    expect(verified.payload.toUserId).toBe(7);

    manager.markConfirmed(prepared.confirmationId);

    expect(() =>
      manager.verifyPending(prepared.confirmationId, 'send_message')
    ).toThrow(/ya fue procesada/);
  });

  it('cancela acciones pendientes', () => {
    db = new LocalDatabase(':memory:');
    const manager = new ConfirmationManager(db, 300);
    const prepared = manager.create('assignment_submission', 'Subir tarea', { assignmentId: 5 });

    const res = manager.cancel(prepared.confirmationId);
    expect(res.cancelled).toBe(true);
    expect(() =>
      manager.verifyPending(prepared.confirmationId, 'assignment_submission')
    ).toThrow(/cancelled/);
  });
});

describe('MoodleService (flujo seguro de 2 pasos y recordatorios)', () => {
  let service: MoodleService;

  afterEach(() => {
    service?.close();
  });

  it('prepara y guarda borrador de entrega sin enviar definitivamente por defecto', async () => {
    const db = new LocalDatabase(':memory:');
    const mockClient = new MoodleClient({ baseUrl: 'https://campus.test', token: 'tok' });

    const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    vi.spyOn(mockClient, 'call').mockImplementation(async (fn, params = {}) => {
      calls.push({ fn, params });
      if (fn === 'mod_assign_get_assignments') {
        return {
          courses: [
            {
              id: 101,
              fullname: 'Cálculo II',
              assignments: [
                {
                  id: 55,
                  cmid: 550,
                  course: 101,
                  name: 'Taller Integrales',
                  intro: '<p>Resolver ejercicios 1 al 5</p>',
                  duedate: Math.floor(Date.now() / 1000) + 86400,
                  configs: [
                    { plugin: 'onlinetext', subtype: 'assignsubmission', name: 'enabled', value: '1' },
                    { plugin: 'file', subtype: 'assignsubmission', name: 'enabled', value: '1' },
                  ],
                },
              ],
            },
          ],
        } as never;
      }
      if (fn === 'mod_assign_get_submission_status') {
        return {
          lastattempt: {
            submission: { id: 1, status: 'new', timemodified: 0, plugins: [] },
            locked: false,
            canedit: true,
          },
        } as never;
      }
      if (fn === 'mod_assign_save_submission') {
        return [] as never;
      }
      return {} as never;
    });

    vi.spyOn(mockClient, 'uploadFileToDraftArea').mockResolvedValue({
      component: 'user',
      contextid: 1,
      userid: 2,
      filearea: 'draft',
      filename: 'taller.pdf',
      filepath: '/',
      itemid: 77777,
    });

    service = new MoodleService(
      {
        baseUrl: 'https://campus.test',
        token: 'tok',
        service: 'moodle_mobile_app',
        dbPath: ':memory:',
        downloadDir: './downloads',
        timezone: 'UTC',
      },
      { client: mockClient, db }
    );

    const prepared = await service.prepareAssignmentSubmission({
      assignmentId: 55,
      onlineText: 'Adjunto mi taller.',
      memoryFiles: [{ filename: 'taller.pdf', buffer: Buffer.from('PDF-MOCK') }],
    });

    expect(prepared.payload.draftItemId).toBe(77777);
    expect(prepared.payload.submitForGrading).toBe(false);
    expect(calls.some((c) => c.fn === 'mod_assign_save_submission')).toBe(false);

    const confirmed = await service.confirmAssignmentSubmission(prepared.confirmationId);
    expect(confirmed.savedDraft).toBe(true);
    expect(confirmed.submittedForGrading).toBe(false);
    expect(calls.some((c) => c.fn === 'mod_assign_save_submission')).toBe(true);
    expect(calls.some((c) => c.fn === 'mod_assign_submit_for_grading')).toBe(false);
  });

  it('recolecta recordatorios sin duplicarlos tras marcarlos como enviados', async () => {
    const db = new LocalDatabase(':memory:');
    const mockClient = new MoodleClient({ baseUrl: 'https://campus.test', token: 'tok' });

    const dueIn10Hours = Math.floor(Date.now() / 1000) + 10 * 3600;
    vi.spyOn(mockClient, 'call').mockImplementation(async (fn) => {
      if (fn === 'core_calendar_get_action_events_by_timesort') {
        return {
          events: [
            {
              id: 9001,
              name: 'Entrega Proyecto Final',
              timestart: dueIn10Hours,
              timesort: dueIn10Hours,
              course: { id: 1, fullname: 'Arquitectura', shortname: 'ARQ' },
            },
          ],
        } as never;
      }
      return {} as never;
    });

    service = new MoodleService(
      {
        baseUrl: 'https://campus.test',
        token: 'tok',
        service: 'moodle_mobile_app',
        dbPath: ':memory:',
        downloadDir: './downloads',
        timezone: 'UTC',
      },
      { client: mockClient, db }
    );

    const firstPass = await service.collectDueReminders([72, 24, 3]);
    expect(firstPass).toHaveLength(1);
    expect(firstPass[0].thresholdLabel).toBe('24h');

    service.markReminderDispatched(firstPass[0]);

    const secondPass = await service.collectDueReminders([72, 24, 3]);
    expect(secondPass).toHaveLength(0);
  });

  it('filtra tareas ya entregadas en getActionableTasks y mantiene solo las pendientes', async () => {
    const db = new LocalDatabase(':memory:');
    const mockClient = new MoodleClient({ baseUrl: 'https://campus.test', token: 'tok' });
    const now = Math.floor(Date.now() / 1000);

    vi.spyOn(mockClient, 'call').mockImplementation(async (fn, params = {}) => {
      if (fn === 'mod_assign_get_assignments') {
        return {
          courses: [
            {
              id: 10,
              fullname: 'Auditoría',
              assignments: [
                { id: 1, cmid: 101, course: 10, name: 'Tarea Ya Entregada', duedate: now + 3600 },
                { id: 2, cmid: 102, course: 10, name: 'Tarea Pendiente', duedate: now + 7200 },
                { id: 3, cmid: 103, course: 10, name: 'Tarea Vencida Sin Entregar', duedate: now - 7200 },
              ],
            },
          ],
        } as never;
      }
      if (fn === 'mod_assign_get_submission_status') {
        const assignid = Number(params.assignid);
        return {
          lastattempt: {
            submission: {
              id: assignid,
              status: assignid === 1 ? 'submitted' : 'new',
              timemodified: 0,
            },
          },
        } as never;
      }
      return {} as never;
    });

    service = new MoodleService(
      {
        baseUrl: 'https://campus.test',
        token: 'tok',
        service: 'moodle_mobile_app',
        dbPath: ':memory:',
        downloadDir: './downloads',
        timezone: 'UTC',
      },
      { client: mockClient, db }
    );

    const tasks = await service.analytics.getActionableTasks();
    expect(tasks.map((t) => t.assignmentId)).toEqual([3, 2]);
    expect(tasks[0].category).toBe('overdue_unsubmitted');
    expect(tasks[1].category).toBe('upcoming_unsubmitted');
  });
});

describe('DownloadManager (SHA-256, no sobrescritura y validación de host)', () => {
  it('sanitiza nombres de archivo peligrosos', () => {
    expect(sanitizeFilename('../../guia:1?.pdf')).toBe('guia_1_.pdf');
  });

  it('rechaza hosts externos, omite archivos sin cambios y versiona si fue editado localmente', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-dl-test-'));
    try {
      const mockClient = new MoodleClient({ baseUrl: 'https://campus.test', token: 'tok' });
      vi.spyOn(mockClient, 'downloadFile').mockResolvedValue({
        buffer: Buffer.from('CONTENIDO-PDF-V1'),
        contentType: 'application/pdf',
        filename: 'guia.pdf',
      });

      const dm = new DownloadManager(mockClient, tmpDir);

      // 1. Host externo bloqueado
      const blocked = await dm.downloadSingleFile({
        courseId: 1,
        moduleId: 10,
        filename: 'evil.pdf',
        filepath: '/',
        fileurl: 'https://malicioso.com/evil.pdf',
      });
      expect(blocked.status).toBe('failed');
      expect(blocked.error).toMatch(/host externo/i);

      // 2. Primera descarga OK
      const first = await dm.downloadSingleFile({
        courseId: 1,
        moduleId: 10,
        filename: 'guia.pdf',
        filepath: '/',
        fileurl: 'https://campus.test/webservice/pluginfile.php/1/guia.pdf',
        timemodified: 1000,
      });
      expect(first.status).toBe('downloaded');
      expect(first.sha256).toHaveLength(64);

      // 3. Repetir con mismo timemodified y SHA-256 -> omitido
      const second = await dm.downloadSingleFile({
        courseId: 1,
        moduleId: 10,
        filename: 'guia.pdf',
        filepath: '/',
        fileurl: 'https://campus.test/webservice/pluginfile.php/1/guia.pdf',
        timemodified: 1000,
      });
      expect(second.status).toBe('skipped_unchanged');

      // 4. Usuario edita el archivo local y Moodle tiene actualización -> guarda (v2) sin sobrescribir
      await fs.writeFile(first.savedPath, Buffer.from('MIS-APUNTES-LOCALES'));
      const third = await dm.downloadSingleFile({
        courseId: 1,
        moduleId: 10,
        filename: 'guia.pdf',
        filepath: '/',
        fileurl: 'https://campus.test/webservice/pluginfile.php/1/guia.pdf',
        timemodified: 2000,
      });
      expect(third.status).toBe('saved_new_version');
      expect(path.basename(third.savedPath)).toBe('guia (v2).pdf');
      expect((await fs.readFile(first.savedPath)).toString()).toBe('MIS-APUNTES-LOCALES');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
