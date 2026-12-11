import { loadMoodleConfig, MoodleService } from '../packages/moodle-core/src/index.js';

async function main() {
  const config = loadMoodleConfig();
  const service = new MoodleService(config);

  try {
    console.log('\n=== 1. MATERIAS ACTIVAS ===');
    const courses = await service.getCourses();
    if (courses.length === 0) {
      console.log('No se encontraron materias activas.');
    } else {
      for (const c of courses) {
        const prog = c.progress !== null ? ` | Progreso: ${Math.round(c.progress)}%` : '';
        console.log(`- [${c.id}] ${c.fullname} (${c.shortname})${prog}`);
      }
    }

    console.log('\n=== 2. PENDIENTES PRÓXIMOS (30 DÍAS) ===');
    const deadlines = await service.getUpcomingDeadlines({ daysAhead: 30, includeOverdueDays: 3 });
    if (deadlines.length === 0) {
      console.log('No hay entregas próximas en los siguientes 30 días.');
    } else {
      for (const d of deadlines) {
        const estado = d.isOverdue ? '⚠️ VENCIDA' : `⏳ ${d.hoursRemaining}h`;
        console.log(
          `- [${estado}] ${d.name} | Materia: ${d.courseName ?? 'N/A'} | Fecha: ${d.dueDateFormatted ?? 'N/A'}`
        );
      }
    }

    console.log('\n=== 3. TAREAS (ASSIGNMENTS) ===');
    const assignments = await service.getAssignments();
    console.log(`Total de tareas encontradas: ${assignments.length}`);
    for (const a of assignments.slice(0, 10)) {
      console.log(
        `- [ID ${a.id}] ${a.name} (${a.courseName}) | Vence: ${a.dueDateFormatted ?? 'Sin fecha'} | Adjuntos: ${a.attachmentsCount}`
      );
    }

    console.log('\n=== 4. CONVERSACIONES RECIENTES ===');
    const convs = await service.getConversations(5);
    if (convs.length === 0) {
      console.log('Sin conversaciones recientes.');
    } else {
      for (const c of convs) {
        console.log(
          `- [Conv ${c.conversationId}] ${c.name} (no leídos: ${c.unreadCount})`
        );
      }
    }

    console.log('\n✅ Smoke test en vivo completado con éxito.\n');
  } finally {
    service.close();
  }
}

main().catch((err) => {
  console.error('❌ Error en smoke test:', err);
  process.exit(1);
});
