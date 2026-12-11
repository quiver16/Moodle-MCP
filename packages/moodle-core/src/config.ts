import { z } from 'zod';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Desde packages/moodle-core/(src|dist) -> raíz del monorepo
export const MONOREPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export function loadEnvFiles(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(MONOREPO_ROOT, '.env'),
  ];
  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
    }
  }
}

loadEnvFiles();

export const moodleConfigSchema = z.object({
  baseUrl: z
    .string()
    .url('MOODLE_BASE_URL debe ser una URL válida (ej. https://campus.tuuniversidad.edu)')
    .transform((u) => u.replace(/\/+$/, '')),
  token: z.string().min(1, 'MOODLE_TOKEN es requerido'),
  service: z.string().default('moodle_mobile_app'),
  dbPath: z.string().default('./data/moodle-mcp.db'),
  downloadDir: z.string().default('./downloads'),
  timezone: z.string().default('UTC'),
});

export type MoodleConfig = z.infer<typeof moodleConfigSchema>;

export function loadMoodleConfig(env: NodeJS.ProcessEnv = process.env): MoodleConfig {
  loadEnvFiles();

  const resolvedDbPath = env.MOODLE_DB_PATH
    ? path.isAbsolute(env.MOODLE_DB_PATH)
      ? env.MOODLE_DB_PATH
      : path.resolve(MONOREPO_ROOT, env.MOODLE_DB_PATH)
    : path.resolve(MONOREPO_ROOT, 'data', 'moodle-mcp.db');

  const resolvedDownloadDir = env.MOODLE_DOWNLOAD_DIR
    ? path.isAbsolute(env.MOODLE_DOWNLOAD_DIR)
      ? env.MOODLE_DOWNLOAD_DIR
      : path.resolve(MONOREPO_ROOT, env.MOODLE_DOWNLOAD_DIR)
    : path.resolve(MONOREPO_ROOT, 'downloads');

  const parsed = moodleConfigSchema.safeParse({
    baseUrl: env.MOODLE_BASE_URL,
    token: env.MOODLE_TOKEN,
    service: env.MOODLE_SERVICE || 'moodle_mobile_app',
    dbPath: resolvedDbPath,
    downloadDir: resolvedDownloadDir,
    timezone: env.TIMEZONE || 'UTC',
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `- ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(
      `Configuración de Moodle inválida o incompleta:\n${details}\nRevisa tu archivo .env (puedes copiar .env.example).`
    );
  }

  return parsed.data;
}
