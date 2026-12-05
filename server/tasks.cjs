const { createHash } = require('node:crypto');
const { domain, rolePolicy } = require('./work-arrangements.cjs');
async function maintainTasks(db, now, context, people, policy) {
  const d = await domain();
  const date = d.localParts(now, 'Europe/Rome').date;
  const stamp = now.toISOString();
  const tasks = db.collection('tasks');
  const overdue = await tasks.where('status', 'in', ['pending','in_progress']).get();
  for (const row of overdue.docs.filter(r => r.data().date < date)) {
    await db.runTransaction(async tx => {
      const task = (await tx.get(row.ref)).data();
      if (task?.date < date && ['pending','in_progress'].includes(task.status)) tx.update(row.ref, { status: 'missed', updatedAt: stamp });
    });
  }
  const templates = await db.collection('task_templates').get();
  if (!templates.size) return;
  const weekday = d.weekday(date);
  const frequencies = ['daily', 'weekly_' + ['sun','mon','tue','wed','thu','fri','sat'][weekday]];
  if (weekday > 0 && weekday < 6) frequencies.push('weekdays');
  if (date.endsWith('-01')) frequencies.push('monthly');
  const existing = await tasks.where('date','==',date).get();
  const key = (template, employee) => JSON.stringify([date, template, employee]);
  const generated = new Set(existing.docs.map(row => { const t = row.data(); return key(t.templateId || t.template_id, t.assignedTo || t.assigned_to); }));
  for (const row of templates.docs) {
    const t = row.data();
    if (!(t.isActive ?? t.is_active) || !frequencies.includes(t.recurrence)) continue;
    for (const user of people) {
      const role = t.assignedRole || t.assigned_role;
      if (role && !context.assignments.some(a => a.userId === user.id && (a.jobRoleId === role || context.roles.some(r => r.id === a.jobRoleId && r.name === role)))) continue;
      if (d.resolveDay(user.id, date, context.arrangements, rolePolicy(policy, context, user.id), context).every(s => s.mode === 'off')) continue;
      const naturalKey = key(row.id, user.id);
      if (generated.has(naturalKey)) continue;
      const ref = tasks.doc(createHash('sha256').update(naturalKey).digest('hex'));
      await db.runTransaction(async tx => {
        if ((await tx.get(ref)).exists) return;
        tx.create(ref, { id: ref.id, templateId: row.id, title: t.title || 'Task', description: t.description || '', categoryId: t.categoryId || t.category_id || '',
          date, assignedTo: user.id, assignedToName: user.displayName, assignedBy: 'system', assignedByName: 'Auto-generated',
          priority: t.priority || 'normal', hasChecklist: t.hasChecklist ?? t.has_checklist ?? false, checklistItems: t.checklistItems || t.checklist_items || [], status: 'pending', createdAt: stamp, updatedAt: stamp });
      });
    }
  }
}
module.exports = { maintainTasks };
