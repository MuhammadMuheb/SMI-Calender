const { services, requireUser } = require('../server/firebase.cjs');
const { fail } = require('../server/leave.cjs');
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
  try {
    const actor = await requireUser(req, ['staff','manager','super_admin']);
    if (req.body?.action !== 'complete-group' || !/^[\w-]{1,128}$/.test(req.body.id)) fail('Invalid task');
    const { db } = services();
    await db.runTransaction(async tx => {
      const tasks = db.collection('tasks');
      const selected = await tx.get(tasks.doc(req.body.id));
      const task = selected.data();
      const group = task?.groupId || task?.group_id;
      if (!group || (actor.role === 'staff' && (task.assignedTo || task.assigned_to) !== actor.id)) fail('Task unavailable', 403);
      const copies = await Promise.all(['groupId','group_id'].map(field => tx.get(tasks.where(field, '==', group))));
      const now = new Date().toISOString();
      for (const d of new Map(copies.flatMap(s => s.docs.map(d => [d.id, d]))).values()) {
        if (d.data().status !== 'done') tx.update(d.ref, { status: 'done', completedAt: now, completedBy: actor.id, completedByName: actor.displayName, updatedAt: now });
      }
    });
    return res.status(200).json({ ok: true });
  } catch(e) { return res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not complete group task' }); }
};
