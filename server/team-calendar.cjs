// Only these fields may be delivered to the team calendar.
function allowanceView(leave) {
  if (!['approved', 'pending'].includes(leave.status)) return undefined;
  return { userId: leave.userId, date: leave.date, status: leave.status, leaveType: leave.leaveType || 'regular_day_off' };
}
function publishLeave(tx, db, id, leave) {
  const ref = db.collection('team_leave').doc(id);
  if (leave.status === 'approved') tx.set(ref, { userId: leave.userId, date: leave.date, status: 'approved' });
  else tx.delete(ref);
  const report = db.collection('leave_allowances').doc(id);
  const view = allowanceView(leave);
  if (view) tx.set(report, view);
  else tx.delete(report);
}
function attendanceViews(record) {
  const presence = { userId: record.userId, checkInAt: record.checkInAt, isWfh: !!record.isWfh, workType: record.workType || (record.isWfh ? 'wfh' : 'on_site') };
  const fields = ['userId', 'userName', 'checkInAt', 'checkOutAt', 'isWfh', 'workType', 'workDate', 'timezone', 'autoCheckedOut', 'dailyBreakMinutes', 'locationName', 'locationId', 'scheduledWorkType', 'scheduledStart', 'scheduledEnd', 'graceMinutes'];
  const report = Object.fromEntries(fields.filter(k => record[k] !== undefined).map(k => [k, record[k]]));
  return { presence, report };
}
function publishAttendance(tx, db, id, record) {
  const { presence, report } = attendanceViews(record);
  tx.set(db.collection('attendance_presence').doc(id), presence);
  tx.set(db.collection('team_attendance').doc(id), report);
}
function dailyBreak(context, userId) {
  const assigned = new Set(context.assignments.filter(a => a.userId === userId).map(a => a.jobRoleId));
  return context.roles.some(r => assigned.has(r.id) && r.name === 'Check In') ? 60 : 30;
}
module.exports = { publishLeave, publishAttendance, dailyBreak, attendanceViews, allowanceView };
