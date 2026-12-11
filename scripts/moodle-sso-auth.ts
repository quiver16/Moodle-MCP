import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  MoodleClient,
  buildSsoLaunchUrl,
  parseMoodleMobileCallback,
  type SiteInfo,
} from '../packages/moodle-core/src/index.js';

dotenv.config();

async function upsertEnvVar(envPath: string, key: string, value: string): Promise<void> {
  let content = '';
  try {
    content = await fs.readFile(envPath, 'utf-8');
  } catch {
    try {
      content = await fs.readFile(path.resolve(process.cwd(), '.env.example'), 'utf-8');
    } catch {
      content = '';
    }
  }

  const regex = new RegExp(`^${key}=.*$`, 'm');
  const line = `${key}=${value}`;
  if (regex.test(content)) {
    content = content.replace(regex, line);
  } else {
    content = content.trimEnd() + (content.length ? '\n' : '') + line + '\n';
  }
  await fs.writeFile(envPath, content, 'utf-8');
}

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=== Asistente de Autenticación SSO para Moodle MCP ===\n');

    const envUrl = process.env.MOODLE_BASE_URL;
    const defaultUrl = envUrl && envUrl !== 'https://tu-campus.edu' ? envUrl : '';
    const enteredUrl = await rl.question(
      `1) URL base de tu Moodle${defaultUrl ? ` [${defaultUrl}]` : ''}: `
    );
    const baseUrl = (enteredUrl.trim() || defaultUrl).replace(/\/+$/, '');

    if (!baseUrl.startsWith('http')) {
      console.error('❌ URL inválida. Debe iniciar con https://');
      process.exit(1);
    }

    const sso = buildSsoLaunchUrl(baseUrl);

    console.log('\nElige cualquiera de estos 2 métodos en tu navegador:\n');
    console.log(`  [Método A - Más fácil] Abre: ${baseUrl}/user/managetoken.php`);
    console.log('     Si ves "Moodle mobile web service", copia directamente esa clave.\n');
    console.log(`  [Método B - Flujo SSO oficial] Abre esta URL en tu navegador:`);
    console.log(`     ${sso.launchUrl}`);
    console.log('     1. Inicia sesión con Microsoft / Google / SAML.');
    console.log('     2. Al terminar, el navegador intentará abrir "moodlemobile://token=...".');
    console.log('     3. Si no se abre una app, abre DevTools (F12 -> Red o Consola) y copia la URL "moodlemobile://token=...".\n');

    const rawInput = await rl.question(
      '2) Pega aquí la URL "moodlemobile://token=..." o tu clave hexadecimal de 32 caracteres: '
    );

    const parsed = parseMoodleMobileCallback(rawInput);
    console.log('\n🔎 Validando token contra tu Moodle...');

    const client = new MoodleClient({ baseUrl, token: parsed.token });
    const siteInfo = await client.call<SiteInfo>('core_webservice_get_site_info');

    console.log(`✅ Token válido! Conectado como ${siteInfo.fullname} en "${siteInfo.sitename}".`);

    const saveAns = await rl.question('3) ¿Guardar MOODLE_BASE_URL y MOODLE_TOKEN en .env? (S/n): ');
    if (!saveAns.trim() || saveAns.trim().toLowerCase().startsWith('s')) {
      const envPath = path.resolve(process.cwd(), '.env');
      await upsertEnvVar(envPath, 'MOODLE_BASE_URL', baseUrl);
      await upsertEnvVar(envPath, 'MOODLE_TOKEN', parsed.token);
      console.log(`✅ Guardado correctamente en ${envPath}`);
      console.log('👉 Ahora puedes ejecutar "npm run probe" para verificar todas las capacidades.\n');
    } else {
      console.log('\nNo se modificó .env. Configura MOODLE_TOKEN manualmente cuando gustes.\n');
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n❌ Error: ${(err as Error).message}`);
  process.exit(1);
});
