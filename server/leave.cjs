function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
async function isExecutive(tx, db, userId) {
  const [assignments, roles, domain] = await Promise.all([
    tx.get(db.collection('role_assignments')), tx.get(db.collection('jobRoles')),
    import('../shared/work-arrangements.mjs'),
  ]);
  return domain.hasExecutiveRole(userId, assignments.docs.map(d => d.data()), roles.docs.map(d => ({ ...d.data(), id: d.id })));
}
async function validateExecutiveLeave(tx, db, leave) {
  if (!await isExecutive(tx, db, leave.userId)) return;
  const { executiveLeaveError } = await import('../shared/work-arrangements.mjs');
  const error = executiveLeaveError(leave.date, leave.leaveType);
  if (error) fail(error, 409);
}
function staffingError(date, userId, leaveType, rules, assignments, leaves, activeIds, greenOnly = false) {
  if (leaveType === 'sick_day' && !greenOnly) return null;
  const day = (new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7;
  const roles = new Set(assignments.filter(a => a.userId === userId).map(a => a.jobRoleId));
  const off = new Set(leaves.filter(l => l.status === 'approved').map(l => l.userId));
  off.add(userId);
  for (const rule of rules) {
    if (!roles.has(rule.jobRoleId) || (!greenOnly && rule.enforcement !== 'hard_block') || (rule.dayOfWeek !== null && rule.dayOfWeek !== day)) continue;
    const working = new Set(assignments.filter(a => a.jobRoleId === rule.jobRoleId && activeIds.has(a.userId) && !off.has(a.userId)).map(a => a.userId));
    if (working.size < rule.minimumRequired) return 'Minimum staffing would not be met for this date';
  }
  return null;
}
async function getStaffingError(tx, db, leave, greenOnly = false, excludeId) {
  const [rules, assignments, leaves, users] = await Promise.all([
    tx.get(db.collection('staffing_rules')), tx.get(db.collection('role_assignments')),
    tx.get(db.collection('leave_requests').where('date', '==', leave.date)), tx.get(db.collection('users').where('isActive', '==', true)),
  ]);
  return staffingError(leave.date, leave.userId, leave.leaveType, rules.docs.map(d => d.data()), assignments.docs.map(d => d.data()), leaves.docs.filter(d => d.id !== excludeId).map(d => d.data()), new Set(users.docs.map(d => d.id)), greenOnly);
}
async function validateStaffing(tx, db, leave, greenOnly = false) {
  const error = await getStaffingError(tx, db, leave, greenOnly);
  if (error) fail(error, 409);
}

// Read replacement documents before any transaction writes. Auto approvals must
// perform the same move/allowance replacement as a manager's approval.
async function approvalReplacements(tx, db, leave, id) {
  if (leave.leaveType !== 'regular_day_off') return [];
  const mine = await tx.get(db.collection('leave_requests').where('userId', '==', leave.userId));
  const moveFrom = /(?:^|[| ]+)move_from:([^ |]+)/.exec(leave.staffNote || '')?.[1];
  if (moveFrom) {
    const source = mine.docs.find(d => d.id === moveFrom);
    if (!source || source.data().status !== 'approved' || !['regular_day_off', 'auto_assigned'].includes(source.data().leaveType) || source.data().date === leave.date) fail('The original day off is no longer available', 409);
    return [source.ref];
  }
  const approved = mine.docs.filter(d => d.id !== id && d.data().status === 'approved' && d.data().date?.startsWith(leave.date.slice(0, 7)));
  const user = (await tx.get(db.collection('users').doc(leave.userId))).data();
  const month = leave.date.slice(0, 7);
  const dates = countedMonthDates(month, approved.map(d => d.data()));
  if (dates.has(leave.date) || dates.size < monthlyAllowance(user)) return [];
  const automatic = approved.filter(d => d.data().leaveType === 'auto_assigned' && d.data().date !== firstSundayOf(month)).sort((a, b) => String(a.data().createdAt).localeCompare(String(b.data().createdAt)));
  return automatic.length ? [automatic[automatic.length - 1].ref] : [];
}
// Leave types that use the monthly regular day-off allowance.
const COUNTED_TYPES = ['regular_day_off', 'auto_assigned', 'auto_sunday'];
const DEFAULT_MONTHLY_ALLOWANCE = 6;

function firstSundayOf(month) {
  const d = new Date(month + '-01T12:00:00Z');
  while (d.getUTCDay() !== 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Days a person has off in a calendar month that count towards the allowance:
 * the first Sunday (always off) plus counted leave, as a set of dates so the
 * first Sunday or a duplicate is never counted twice.
 */
function countedMonthDates(month, leaves, { includePending = false, ignoreIds = [] } = {}) {
  const dates = new Set([firstSundayOf(month)]);
  for (const l of leaves) {
    if (ignoreIds.includes(l.id) || !COUNTED_TYPES.includes(l.leaveType) || !String(l.date || '').startsWith(month)) continue;
    if (l.status === 'approved' || (includePending && l.status === 'pending')) dates.add(l.date);
  }
  return dates;
}

function monthlyAllowance(user) {
  const override = user?.regularOverride;
  return typeof override === 'number' && override >= 0 ? override : DEFAULT_MONTHLY_ALLOWANCE;
}

function monthLabel(month) {
  return new Date(month + '-01T12:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/**
 * Nobody may exceed their monthly allowance (6 days by default, including the
 * first Sunday). Reads only; call before any transaction writes.
 */
async function validateMonthlyAllowance(tx, db, leave, options = {}) {
  if (!COUNTED_TYPES.includes(leave.leaveType)) return;
  const month = leave.date.slice(0, 7);
  const [mine, user] = await Promise.all([
    tx.get(db.collection('leave_requests').where('userId', '==', leave.userId)),
    tx.get(db.collection('users').doc(leave.userId)),
  ]);
  const dates = countedMonthDates(month, mine.docs.map(d => ({ id: d.id, ...d.data() })), options);
  const allowance = monthlyAllowance(user.data());
  if (!dates.has(leave.date) && dates.size >= allowance) {
    const name = user.data()?.displayName || 'This person';
    fail(name + ' already has ' + dates.size + ' of ' + allowance + ' days off in ' + monthLabel(month) + ' (including the first Sunday).', 409);
  }
}

function validateVacation(user, existing, dates, ignoreIds = []) {
  if (!dates.length) return;
  const today = new Date().toISOString().slice(0, 10);
  const monthIndex = date => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const hasOverride = Number.isFinite(user.vacationOverride) && user.vacationOverride >= 0;
  const since = String((hasOverride ? user.vacationOverrideAt : user.createdAt) || today);
  const used = existing.filter(d => !ignoreIds.includes(d.id) && d.leaveType === 'paid_vacation' && ['approved', 'pending'].includes(d.status)).length;
  const ordered = [...dates].sort();
  for (const [i, date] of ordered.entries()) {
    const through = date > today ? date : today;
    const total = (hasOverride ? user.vacationOverride : 0) + 2 * Math.max(0, monthIndex(through) - monthIndex(since));
    if (!Number.isFinite(total) || used + i + 1 > total) fail('Insufficient paid vacation available for ' + date, 409);
  }
}

module.exports = {
  isExecutive, validateExecutiveLeave,
  fail, staffingError, getStaffingError, validateStaffing, approvalReplacements,
  validateVacation, COUNTED_TYPES, firstSundayOf, countedMonthDates, monthlyAllowance, monthLabel, validateMonthlyAllowance,
};
