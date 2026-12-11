import { z } from 'zod';
import { loadEnvFiles } from '@moodle-mcp/core';

loadEnvFiles();

const botConfigSchema = z.object({
  telegramBotToken: z.string().min(1, 'TELEGRAM_BOT_TOKEN es requerido'),
  allowedUserId: z.coerce
    .number()
    .int()
    .positive('TELEGRAM_ALLOWED_USER_ID debe ser tu ID numérico de usuario en Telegram'),
  llmProvider: z.enum(['google', 'openai', 'anthropic']).default('google'),
  llmModel: z.string().min(1).default('gemini-3.5-flash-lite'),
  reminderCron: z.string().default('*/15 * * * *'),
  dailyBriefingCron: z.string().default('0 8 * * *'),
  reminderThresholdsHours: z
    .string()
    .default('72,24,3')
    .transform((raw) =>
      raw
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    ),
});

export type BotConfig = z.infer<typeof botConfigSchema>;

export function loadBotConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const parsed = botConfigSchema.safeParse({
    telegramBotToken: env.TELEGRAM_BOT_TOKEN,
    allowedUserId: env.TELEGRAM_ALLOWED_USER_ID,
    llmProvider: env.LLM_PROVIDER || 'google',
    llmModel: env.LLM_MODEL || 'gemini-3.5-flash-lite',
    reminderCron: env.REMINDER_CRON || '*/15 * * * *',
    dailyBriefingCron: env.DAILY_BRIEFING_CRON || '0 8 * * *',
    reminderThresholdsHours: env.REMINDER_THRESHOLDS_HOURS || '72,24,3',
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `- ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Configuración del Bot de Telegram inválida:\n${details}`);
  }

  return parsed.data;
}
