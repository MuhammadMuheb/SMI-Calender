// A journal survives timeouts and keeps the account disabled until every phase succeeds.
async function finishDeletion(db, auth, job) {
  const lease = require('node:crypto').randomUUID();
  const jobData = await db.runTransaction(async tx => {
    const snapshot = await tx.get(job);
    if (!snapshot.exists) return null;
    const previous = snapshot.data();
    if (previous.leaseUntil > Date.now()) return null;
    tx.update(job, { lease, leaseUntil: Date.now() + 300000 });
    return previous;
  });
  if (!jobData) return;
  const { userId, displayName, actorId } = jobData;
  const owned = ['leave_requests', 'team_leave', 'leave_allowances', 'role_assignments', 'check_ins', 'team_attendance', 'attendance_presence',
    'tour_assignments', 'notifications', 'work_arrangements', 'work_calendar', 'work_arrangement_history', 'push_devices', 'vacation_adjustments'];
  const filters = owned.map(name => [name, 'userId', userId]);
  filters.push(['swaps','proposerId',userId], ['swaps','receiverId',userId], ['tasks','assignedTo',userId], ['tasks','assigned_to',userId]);
  if (displayName && (await db.collection('users').where('displayName','==',displayName).get()).size === 1) filters.push(['schedules','guide',displayName]);
  for (const [name, field, value] of filters) {
    const query = db.collection(name).where(field, '==', value).limit(200);
    while (await db.runTransaction(async tx => {
      const [journal, rows] = await Promise.all([tx.get(job), tx.get(query)]);
      if (journal.data()?.lease !== lease) throw new Error('Deletion lease changed');
      tx.update(job, { leaseUntil: Date.now() + 300000 });
      for (const row of rows.docs) {
        if (name === 'tasks') tx.update(row.ref, { assignedTo: null, assigned_to: null, assignedToName: '', assigned_to_name: '', updatedAt: new Date().toISOString() });
        else tx.delete(row.ref);
      }
      return rows.size === 200;
    })) { /* Continue in bounded transactions. */ }
  }
  try { await auth.deleteUser(userId); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
  await db.runTransaction(async tx => {
    if ((await tx.get(job)).data()?.lease !== lease) return;
    for (const name of ['users','user_credentials','push_subscriptions','leave_user_locks','work_locks']) tx.delete(db.collection(name).doc(userId));
    tx.delete(job);
    tx.create(db.collection('audit_log').doc(), { actorId, action: 'user_deleted', entityType: 'user', entityId: userId, description: 'Permanently deleted ' + displayName, createdAt: new Date().toISOString() });
  });
}
async function startDeletion(db, auth, id, actor) {
  const job = db.collection('user_deletions').doc(id);
  await db.runTransaction(async tx => {
    const ref = db.collection('users').doc(id);
    const [profile, prior] = await Promise.all([tx.get(ref),tx.get(job)]);
    if (prior.exists || !profile.exists) return;
    tx.update(ref, { isActive: false, deletionPending: true });
    tx.create(job, { userId: id, displayName: profile.data().displayName, actorId: actor.id, createdAt: new Date().toISOString() });
  });
  await finishDeletion(db, auth, job);
  if ((await job.get()).exists) throw Object.assign(new Error('Account disabled. Deletion is still in progress.'), { status: 409 });
}
module.exports = { startDeletion, finishDeletion };
