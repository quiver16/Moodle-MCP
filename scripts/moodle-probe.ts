import dotenv from 'dotenv';
import { MoodleClient, buildSsoLaunchUrl } from '../packages/moodle-core/src/index.js';
import type { SiteInfo } from '../packages/moodle-core/src/index.js';

dotenv.config();

const REQUIRED_FUNCTIONS = [
  'core_webservice_get_site_info',
  'core_enrol_get_users_courses',
  'core_course_get_contents',
  'core_calendar_get_action_events_by_timesort',
  'mod_assign_get_assignments',
  'mod_assign_get_submission_status',
  'mod_assign_save_submission',
  'mod_assign_submit_for_grading',
  'gradereport_user_get_grade_items',
  'core_message_get_conversations',
  'core_message_get_conversation_messages',
  'core_message_send_messages_to_conversation',
  'core_message_send_instant_messages',
  'mod_forum_get_forums_by_courses',
  'mod_forum_get_forum_discussions',
];

async function main() {
  const baseUrl = (process.env.MOODLE_BASE_URL || '').replace(/\/+$/, '');
  const token = (process.env.MOODLE_TOKEN || '').trim();

  if (!baseUrl || baseUrl === 'https://tu-campus.edu') {
    console.error('❌ Define MOODLE_BASE_URL en tu archivo .env primero (puedes copiar .env.example).');
    process.exit(1);
  }

  console.log(`\n🔍 Diagnosticando instancia Moodle: ${baseUrl}\n`);

  // 1. Verificar disponibilidad del servicio móvil / configuración pública
  try {
    const pubUrl = `${baseUrl}/lib/ajax/service-nologin.php?info=tool_mobile_get_public_config`;
    const resp = await fetch(pubUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ index: 0, methodname: 'tool_mobile_get_public_config', args: {} }]),
    });

    if (resp.ok) {
      const json = (await resp.json()) as Array<{ error?: boolean; data?: Record<string, unknown> }>;
      const config = json?.[0]?.data;
      if (config) {
        console.log('✅ Configuración pública de Moodle Mobile detectada:');
        console.log(`   - Sitio: ${config.sitename ?? 'N/A'}`);
        console.log(`   - Web Services móviles habilitados: ${config.enablemobilewebservice ? 'SÍ' : 'NO'}`);
        console.log(`   - Tipo de login (typeoflogin): ${config.typeoflogin ?? 'N/A'} (1=app, 2=browser SSO, 3=embedded SSO)`);
        if (config.identityproviders && Array.isArray(config.identityproviders) && config.identityproviders.length > 0) {
          const names = config.identityproviders
            .map((p: Record<string, unknown>) => String(p.name || 'SSO'))
            .join(', ');
          console.log(`   - Proveedores SSO detectados: ${names}`);
        }
      }
    } else {
      console.log(`⚠️ No se pudo consultar tool_mobile_get_public_config (HTTP ${resp.status}).`);
    }
  } catch (err) {
    console.log(`⚠️ Error consultando configuración pública: ${(err as Error).message}`);
  }

  // 2. Si no hay token, mostrar pasos SSO
  if (!token) {
    const sso = buildSsoLaunchUrl(baseUrl);
    console.log('\nℹ️ Aún no hay MOODLE_TOKEN en .env.');
    console.log('   Opciones para obtenerlo con SSO:');
    console.log(`   1) Entra a ${baseUrl}/user/managetoken.php y copia la clave de "Moodle mobile web service".`);
    console.log(`   2) O ejecuta "npm run auth:sso" (usará el flujo oficial: ${sso.launchUrl}).\n`);
    return;
  }

  // 3. Probar token real contra Web Services REST
  console.log('\n🔐 Probando MOODLE_TOKEN contra /webservice/rest/server.php...');
  const client = new MoodleClient({ baseUrl, token });
  try {
    const info = await client.call<SiteInfo>('core_webservice_get_site_info');
    console.log(`✅ ¡Conexión exitosa!`);
    console.log(`   - Campus: ${info.sitename}`);
    console.log(`   - Versión Moodle: ${info.release ?? info.version ?? 'desconocida'}`);
    console.log(`   - Usuario: ${info.fullname} (@${info.username}, ID=${info.userid})`);

    const availableSet = new Set((info.functions || []).map((f) => f.name));
    console.log(`\n📋 Verificación de capacidades (${availableSet.size} funciones totales en tu token):`);
    for (const fn of REQUIRED_FUNCTIONS) {
      const ok = availableSet.has(fn);
      console.log(`   ${ok ? '✅' : '⚠️'} ${fn}`);
    }
    console.log('');
  } catch (err) {
    console.error(`❌ Falló la autenticación con MOODLE_TOKEN: ${(err as Error).message}`);
    console.error('   Sugerencia: vuelve a generar tu token con "npm run auth:sso" o revisa /user/managetoken.php.');
    process.exit(1);
  }
}

main();
