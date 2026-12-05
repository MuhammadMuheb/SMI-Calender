const { publishLeave } = require('../server/team-calendar.cjs');
const { services, requireUser } = require('../server/firebase.cjs');
const {
  fail, getStaffingError, validateStaffing, approvalReplacements, validateMonthlyAllowance,
  countedMonthDates, monthlyAllowance, monthLabel,
  isExecutive, validateExecutiveLeave, validateVacation,
} = require('../server/leave.cjs');
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
  try {
    const actor = await requireUser(req, ['staff', 'manager', 'super_admin']);
    const { db } = services();
    const { action, id, data = {} } = req.body || {};
    const settingsRef = db.collection('leave_settings').doc('global');
    if (action === 'get-settings' || action === 'set-settings') {
      if (!['manager', 'super_admin'].includes(actor.role)) fail('Permission denied', 403);
      if (action === 'get-settings') {
        const settings = (await settingsRef.get()).data();
        return res.status(200).json({ autoApprove: settings?.autoApprove === true });
      }
      if (actor.role !== 'super_admin') fail('Only a super admin can change Auto Approve', 403);
      if (typeof data.autoApprove !== 'boolean') fail('Invalid Auto Approve setting');
      await db.runTransaction(async tx => {
        const now = new Date().toISOString();
        tx.set(settingsRef, { autoApprove: data.autoApprove, updatedAt: now, updatedBy: actor.id });
        tx.create(db.collection('audit_log').doc(), { actorId: actor.id, actorName: actor.displayName,
          action: 'leave_auto_approve_changed', entityType: 'leave_setting', entityId: 'global',
          description: actor.displayName + (data.autoApprove ? ' enabled' : ' disabled') + ' Auto Approve for green requests', createdAt: now });
      });
      return res.status(200).json({ autoApprove: data.autoApprove });
    }
    if (action === 'assign-all') {
      if (actor.role !== 'super_admin') fail('Only a super admin can give everyone a day off', 403);
      const date = String(data.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) fail('Invalid date');
      const name = String(data.name || '').trim().slice(0, 120) || 'Day off for everyone';
      const consumesBalance = data.consumesBalance === true;
      const leaveType = consumesBalance ? 'regular_day_off' : 'special_day';
      const month = date.slice(0, 7);
      const result = await db.runTransaction(async tx => {
        const now = new Date().toISOString();
        const actorRef = { id: actor.id, displayName: actor.displayName, role: actor.role };
        const [usersSnap, monthSnap] = await Promise.all([
          tx.get(db.collection('users').where('isActive', '==', true)),
          tx.get(db.collection('leave_requests').where('date', '>=', month + '-01').where('date', '<=', month + '-31')),
        ]);
        await tx.get(db.collection('leave_day_locks').doc(date));
        const monthLeaves = monthSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        const assigned = [];
        const skipped = [];
        const people = usersSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(u => u.role !== 'spectator');
        for (const u of people) {
          if (await isExecutive(tx, db, u.id)) {
            const { isWeekend } = await import('../shared/work-arrangements.mjs');
            if (isWeekend(date) || consumesBalance) {
              skipped.push({ name: u.displayName, reason: isWeekend(date) ? 'scheduled weekend off' : 'Executive has fixed weekends instead of a regular-day allowance' }); continue;
            }
          }
          const mine = monthLeaves.filter(l => l.userId === u.id);
          if (mine.some(l => l.date === date && ['pending', 'approved'].includes(l.status))) {
            skipped.push({ name: u.displayName, reason: 'already has leave that day' }); continue;
          }
          if (consumesBalance) {
            const dates = countedMonthDates(month, mine);
            const allowance = monthlyAllowance(u);
            if (!dates.has(date) && dates.size >= allowance) {
              skipped.push({ name: u.displayName, reason: 'no days left in ' + monthLabel(month) }); continue;
            }
          }
          assigned.push(u);
        }
        const specialRef = db.collection('special_days').doc();
        tx.create(specialRef, { id: specialRef.id, name, date, consumesBalance, appliesToAll: false, appliesTo: assigned.map(u => u.id), createdBy: actor.id, createdAt: now });
        for (const u of assigned) {
          const leaveRef = db.collection('leave_requests').doc();
          publishLeave(tx, db, leaveRef.id, { userId: u.id, date, leaveType, status: 'approved' });
          tx.create(leaveRef, { userId: u.id, userRef: { id: u.id, displayName: u.displayName, role: u.role },
            date, leaveType, status: 'approved', staffNote: name,
            approverNote: 'Everyone off: ' + name, decidedBy: actorRef, decidedAt: now,
            isOverridden: false, overriddenBy: null, overriddenAt: null, createdAt: now, updatedAt: now });
          tx.create(db.collection('notifications').doc(), { userId: u.id, type: 'leave_approved',
            title: 'Day off: ' + name, body: actor.displayName + ' gave everyone ' + date + ' off' + (consumesBalance ? ' (counts towards your monthly days off).' : '.'),
            isRead: false, confirmStatus: 'pending', rejectReason: '', entityType: 'leave_request', entityId: leaveRef.id, createdAt: now });
        }
        tx.set(db.collection('leave_day_locks').doc(date), { updatedAt: now, requestId: specialRef.id });
        tx.create(db.collection('audit_log').doc(), { actorId: actor.id, actorName: actor.displayName, action: 'leave_assigned_all',
          entityType: 'special_day', entityId: specialRef.id,
          description: actor.displayName + ' gave everyone ' + date + ' off (' + name + '): ' + assigned.length + ' assigned, ' + skipped.length + ' skipped', createdAt: now });
        return { assigned: assigned.map(u => u.displayName), skipped };
      });
      return res.status(200).json(result);
    }
    if (!['create', 'update'].includes(action)) fail('Invalid action');
    const ref = action === 'create' ? db.collection('leave_requests').doc() : db.collection('leave_requests').doc(String(id));
    const saved = await db.runTransaction(async tx => {
      const isAdmin = actor.role === 'super_admin';
      const isManager = actor.role === 'manager';
      const now = new Date().toISOString();
      const actorRef = { id: actor.id, displayName: actor.displayName, role: actor.role };
      let description;
      let auditAction;
      let result;
      let cancelledIds = [];
      if (action === 'create') {
        return createRequests(tx, db, actor, data, settingsRef, ref);
      } else {
        const old = (await tx.get(ref)).data();
        if (!old) fail('Request not found', 404);
        const target = (await tx.get(db.collection('users').doc(old.userId))).data();
        const status = data.status;
        if (!['pending', 'approved', 'rejected', 'cancelled'].includes(status)) fail('Invalid status');
        const ownCancel = old.userId === actor.id && status === 'cancelled' && old.status === 'pending';
        const decision = isManager && old.userId !== actor.id && target?.role === 'staff' && old.status === 'pending' && ['approved', 'rejected'].includes(status) && !data.isOverridden;
        if (!isAdmin && !ownCancel && !decision) fail('Permission denied', 403);
        if (data.isOverridden && (!isAdmin || !String(data.approverNote || '').trim())) fail('Administrator and an override reason required', 403);
        const greenOnly = data.greenOnly === true;
        if (greenOnly && (status !== 'approved' || old.status !== 'pending' || old.leaveType === 'auto_sunday' || data.isOverridden)) fail('Only pending requests can be auto-approved', 409);
        if (greenOnly && !target?.isActive) fail('User is no longer active', 409);
        let dayLock;
        if (status === 'approved') {
          await validateExecutiveLeave(tx, db, old);
          dayLock = db.collection('leave_day_locks').doc(old.date);
          await tx.get(dayLock);
          if (greenOnly || !isAdmin || await isExecutive(tx, db, old.userId)) await validateStaffing(tx, db, old, greenOnly);
        }
        const patch = { status, updatedAt: now };
        if (data.isOverridden) Object.assign(patch, { isOverridden: true, overriddenBy: actorRef, overriddenAt: now });
        if (!ownCancel) Object.assign(patch, { decidedBy: actorRef, decidedAt: now, approverNote: String(data.approverNote || '').slice(0, 4000) });
        const toCancel = status === 'approved' ? await approvalReplacements(tx, db, old, id) : [];
        cancelledIds = toCancel.map(source => source.id);
        if (status === 'approved' && old.status !== 'approved') {
          await validateMonthlyAllowance(tx, db, old, { ignoreIds: [id, ...cancelledIds] });
        }
        if (old.leaveType === 'paid_vacation' && ['pending', 'approved'].includes(status) && status !== old.status) {
          const lock = db.collection('leave_user_locks').doc(old.userId);
          await tx.get(lock);
          const mine = await tx.get(db.collection('leave_requests').where('userId', '==', old.userId));
          const reservations = mine.docs.map(d => ({ ...d.data(), id: d.id }));
          // An existing pending request already reserved a day. Recheck the approved balance
          // for legacy overbooking or a subsequent change to the employee's allowance.
          validateVacation(target, old.status === 'pending' ? reservations.filter(l => l.status === 'approved') : reservations, [old.date], [id]);
          tx.set(lock, { updatedAt: now });
        }
        for (const source of toCancel) publishLeave(tx, db, source.id, { status: 'cancelled' });
        publishLeave(tx, db, id, { ...old, status });
        for (const source of toCancel) tx.update(source, { status: 'cancelled', updatedAt: now, replacedBy: id });
        if (dayLock) tx.set(dayLock, { updatedAt: now, requestId: ref.id });
        tx.update(ref, patch);
        result = { ...old, ...patch };
        description = actor.displayName + ' changed ' + (target?.displayName || old.userId) + "'s " + (old.leaveType || 'leave') + ' on ' + old.date + ' to ' + status;
        auditAction = data.isOverridden ? 'leave_overridden' : 'leave_' + status;
      }
      tx.create(db.collection('audit_log').doc(), { actorId: actor.id, actorName: actor.displayName, action: auditAction, entityType: 'leave_request', entityId: ref.id, description, createdAt: now });
      return { request: { ...result, id: ref.id }, cancelledIds };
    });
    if (saved.queuedPush && process.env.VAPID_PRIVATE_KEY) {
      try { await require('../server/work-push.cjs').flushWorkPush(db); } catch { /* Scheduler retries committed notifications. */ }
    }
    res.status(200).json({ id: ref.id, ...saved });
  } catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'Unable to save request' }); }
};

async function createRequests(tx, db, actor, data, settingsRef, firstRef) {
  const { userId, leaveType } = data;
  const admin = actor.role === 'super_admin';
  if (!admin && actor.id !== userId) fail('You can only request your own leave', 403);
  if (!['regular_day_off', 'paid_vacation', 'sick_day', ...(admin ? ['auto_assigned', 'auto_sunday', 'special_day'] : [])].includes(leaveType)) fail('Invalid leave type', 403);
  const dates = data.dates ?? [data.date];
  if (!Array.isArray(dates) || !dates.length || dates.length > 30 || dates.length !== new Set(dates).size ||
      dates.some(d => typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10) !== d)) fail('Invalid leave dates');
  if (dates.length > 1 && leaveType !== 'paid_vacation') fail('Only vacation supports a range');
  const replace = data.replaceExisting === true;
  if (replace && (!admin || data.status !== 'approved' || dates.length !== 1)) fail('Administrator required for replacement', 403);
  const lock = db.collection('leave_user_locks').doc(userId);
  const [profile, mine, settings, activeUsers] = await Promise.all([
    tx.get(db.collection('users').doc(userId)), tx.get(db.collection('leave_requests').where('userId', '==', userId)),
    tx.get(settingsRef), tx.get(db.collection('users').where('isActive', '==', true)), tx.get(lock),
  ]);
  const user = profile.data();
  if (!user?.isActive) fail('User not found', 404);
  const existing = mine.docs.map(d => ({ ...d.data(), id: d.id }));
  const activeOnDates = existing.filter(l => dates.includes(l.date) && ['approved', 'pending'].includes(l.status));
  if (activeOnDates.length && !replace) fail('A request already exists for this date', 409);
  const cancelledIds = new Set(activeOnDates.map(l => l.id));
  if (leaveType === 'paid_vacation') validateVacation(user, existing, dates, [...cancelledIds]);
  const executive = await isExecutive(tx, db, userId);
  const now = new Date().toISOString();
  const actorRef = { id: actor.id, displayName: actor.displayName, role: actor.role };
  const requests = [];
  const locks = [];
  for (const date of dates) {
    const leave = { userId, leaveType, date, staffNote: String(data.staffNote || '').slice(0, 4000) };
    const ref = requests.length ? db.collection('leave_requests').doc() : firstRef;
    if (executive) await validateExecutiveLeave(tx, db, leave);
    const dayLock = db.collection('leave_day_locks').doc(date);
    await tx.get(dayLock);
    if (!admin || executive) await validateStaffing(tx, db, leave);
    const direct = admin && data.status === 'approved';
    const auto = !direct && settings.data()?.autoApprove === true && ['regular_day_off','paid_vacation','sick_day'].includes(leaveType) && !(await getStaffingError(tx, db, leave, true));
    const status = direct || auto ? 'approved' : 'pending';
    const move = /(?:^|[| ]+)move_from:([^ |]+)/.exec(leave.staffNote)?.[1];
    const replacements = auto || move ? await approvalReplacements(tx, db, leave, ref.id) : [];
    if (move && existing.some(l => l.status === 'pending' && l.staffNote?.endsWith('move_from:' + move))) fail('A move is already pending for that day', 409);
    await validateMonthlyAllowance(tx, db, leave, { includePending: status === 'pending', ignoreIds: [...cancelledIds, ...replacements.map(r => r.id)] });
    if (status === 'approved') {
      locks.push(dayLock);
      for (const source of replacements) cancelledIds.add(source.id);
    }
    requests.push({ ...leave, id: ref.id, userRef: { id: userId, displayName: user.displayName, role: user.role }, status,
      approverNote: auto ? 'Automatically approved: enough staffing cover.' : direct ? String(data.approverNote || '') : '',
      decidedBy: auto ? { id: 'system', displayName: 'Auto Approve', role: 'super_admin' } : direct ? actorRef : null,
      decidedAt: status === 'approved' ? now : null, isOverridden: false, overriddenBy: null, overriddenAt: null, createdAt: now, updatedAt: now });
  }
  tx.set(lock, { updatedAt: now });
  for (const ref of locks) tx.set(ref, { updatedAt: now, requestId: firstRef.id });
  for (const id of cancelledIds) {
    tx.update(db.collection('leave_requests').doc(id), { status: 'cancelled', updatedAt: now, replacedBy: firstRef.id });
    publishLeave(tx, db, id, { status: 'cancelled' });
  }
  for (const request of requests) {
    const { id, ...record } = request;
    tx.create(db.collection('leave_requests').doc(id), record);
    publishLeave(tx, db, id, record);
    tx.create(db.collection('audit_log').doc(), { actorId: actor.id, actorName: actor.displayName, action: 'leave_requested', entityType: 'leave_request', entityId: id, description: actor.displayName + ' requested ' + leaveType + ' for ' + user.displayName + ' on ' + record.date, createdAt: now });
    if (record.decidedBy?.id === 'system') {
      tx.create(db.collection('notifications').doc(), { userId, type: 'leave_approved', title: 'Leave automatically approved', body: 'Your leave on ' + record.date + ' was automatically approved.', isRead: false, confirmStatus: 'pending', entityType: 'leave_request', entityId: id, createdAt: now });
      tx.create(db.collection('audit_log').doc(), { actorId: 'system', actorName: 'Auto Approve', action: 'leave_approved', entityType: 'leave_request', entityId: id, description: 'Automatically approved ' + user.displayName + "'s leave on " + record.date, createdAt: now });
    }
  }
  const pending = requests.filter(l => l.status === 'pending');
  if (pending.length) for (const approver of activeUsers.docs) {
    if (approver.id === userId || !(approver.data().role === 'super_admin' || user.role === 'staff' && approver.data().role === 'manager')) continue;
    tx.create(db.collection('notifications').doc(), { userId: approver.id, type: 'new_request_pending', title: 'Leave request awaiting review',
      body: user.displayName + ' requested ' + leaveType.replaceAll('_', ' ') + ' for ' + pending.map(l => l.date).join(', ') + '.',
      entityType: 'leave_request', entityId: pending[0].id, isRead: false, confirmStatus: 'pending', createdAt: now, pushPending: true });
  }
  return { request: requests[0], requests, cancelledIds: [...cancelledIds], queuedPush: !!pending.length };
}
