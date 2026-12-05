import { isDeepStrictEqual } from 'node:util';
import firebase from '../server/firebase.cjs';
import calendar from '../server/team-calendar.cjs';
import push from '../server/push-devices.cjs';

const apply = process.argv.includes('--apply');
const { db } = firebase.services();
const names = ['check_ins', 'leave_requests', 'attendance_presence', 'team_attendance', 'team_leave', 'leave_allowances', 'role_assignments', 'jobRoles', 'push_subscriptions', 'push_devices', 'special_days'];
const snapshots = await Promise.all(names.map(n => db.collection(n).get()));
const data = Object.fromEntries(names.map((n,i) => [n, new Map(snapshots[i].docs.map(d => [d.id, d]))]));
const context = Object.fromEntries([['assignments','role_assignments'], ['roles','jobRoles']].map(([key,name]) =>
  [key, [...data[name].values()].map(d => ({ ...d.data(), id: d.id }))]));
const jobs = [];
const counts = { attendance: 0, breaks: 0, leave: 0, bulkDays: 0, devices: 0, ambiguousDevices: 0, invalidDevices: 0 };
const oldBreak = row => Array.isArray(row.jobRole) ? (row.jobRole.includes('Check In') ? 60 : 30) : calendar.dailyBreak(context, row.userId);
for (const doc of data.check_ins.values()) {
  const raw = doc.data();
  if (!raw.userId || !raw.checkInAt) throw Error('Missing legacy attendance identifier or timestamp');
  const rate = raw.dailyBreakMinutes ?? oldBreak(raw);
  const views = calendar.attendanceViews({ ...raw, dailyBreakMinutes: rate });
  if (raw.dailyBreakMinutes == null) counts.breaks++;
  if (raw.dailyBreakMinutes === rate && isDeepStrictEqual(views.presence, data.attendance_presence.get(doc.id)?.data()) &&
      isDeepStrictEqual(views.report, data.team_attendance.get(doc.id)?.data())) continue;
  counts.attendance++;
  jobs.push(() => db.runTransaction(async tx => {
    const row = (await tx.get(doc.ref)).data();
    if (!row) return;
    if (row.dailyBreakMinutes == null) {
      row.dailyBreakMinutes = oldBreak(row);
      tx.update(doc.ref, { dailyBreakMinutes: row.dailyBreakMinutes });
    }
    calendar.publishAttendance(tx, db, doc.id, row);
  }));
}
for (const doc of data.leave_requests.values()) {
  const row = doc.data();
  const expected = row.status === 'approved' ? { userId: row.userId, date: row.date, status: 'approved' } : undefined;
  if (isDeepStrictEqual(expected, data.team_leave.get(doc.id)?.data()) && isDeepStrictEqual(calendar.allowanceView(row), data.leave_allowances.get(doc.id)?.data())) continue;
  if (expected && (!row.userId || !row.date)) throw Error('Missing legacy leave identifier or date');
  counts.leave++;
  jobs.push(() => db.runTransaction(async tx => {
    const current = await tx.get(doc.ref);
    calendar.publishLeave(tx, db, doc.id, current.data() || {});
  }));
}
for (const [view,source] of [['team_leave','leave_requests'],['leave_allowances','leave_requests'],['team_attendance','check_ins'],['attendance_presence','check_ins']]) {
  for (const [id,doc] of data[view]) {
    if (data[source].has(id)) continue;
    counts[view === 'team_leave' ? 'leave' : 'attendance']++;
    jobs.push(() => db.runTransaction(async tx => {
      if (!(await tx.get(db.collection(source).doc(id))).exists) tx.delete(doc.ref);
    }));
  }
}
const bulk = await db.collection('audit_log').where('action','==','leave_assigned_all').get();
for (const event of bulk.docs) {
  const doc = data.special_days.get(event.data().entityId);
  if (!doc?.data().appliesToAll) continue;
  const assigned = (snap, leaves) => [...new Set(leaves.filter(l => l.date === snap.date && l.createdAt === snap.createdAt && l.approverNote === 'Everyone off: ' + snap.name).map(l => l.userId))];
  const count = /\): (\d+) assigned,/.exec(event.data().description)?.[1];
  const ids = assigned(doc.data(), [...data.leave_requests.values()].map(d => d.data()));
  if (count === undefined || ids.length !== Number(count)) throw Error('Historical bulk assignment requires manual reconciliation');
  counts.bulkDays++;
  jobs.push(() => db.runTransaction(async tx => {
    const day = (await tx.get(doc.ref)).data();
    if (!day?.appliesToAll) return;
    const leaves = await tx.get(db.collection('leave_requests').where('date','==',day.date));
    const current = assigned(day, leaves.docs.map(d => d.data()));
    if (current.length !== Number(count)) throw Error('Bulk assignment changed during migration');
    tx.update(doc.ref, { appliesToAll: false, appliesTo: current });
  }));
}
const endpoints = new Map();
for (const doc of data.push_subscriptions.values()) {
  const { endpoint } = doc.data();
  endpoints.set(endpoint, [...(endpoints.get(endpoint) || []), doc]);
}
for (const [endpoint, docs] of endpoints) {
  if (docs.length !== 1) { counts.ambiguousDevices++; continue; }
  const row = docs[0].data();
  if (row.deviceMigrated === true) continue;
  try { push.validateEndpoint(endpoint); } catch { counts.invalidDevices++; continue; }
  if (!/^[\w-]{22}={0,2}$/.test(row.auth) || !/^[\w-]{87}={0,2}$/.test(row.p256dh)) { counts.invalidDevices++; continue; }
  const ref = db.collection('push_devices').doc(push.deviceId(endpoint));
  if (data.push_devices.has(ref.id)) continue;
  counts.devices++;
  jobs.push(() => db.runTransaction(async tx => {
    const [current, legacy] = await Promise.all([tx.get(ref), tx.get(db.collection('push_subscriptions').where('endpoint','==',endpoint))]);
    if (current.exists || legacy.size !== 1 || legacy.docs[0].id !== docs[0].id) return;
    const original = legacy.docs[0];
    const { auth, p256dh } = original.data();
    tx.update(original.ref, { deviceMigrated: true });
    tx.create(ref, { userId: original.id, endpoint, auth, p256dh, updatedAt: new Date().toISOString() });
  }));
}
console.log(JSON.stringify({ apply, counts, jobs: jobs.length }));
if (apply) for (let index = 0; index < jobs.length; index += 12) await Promise.all(jobs.slice(index,index + 12).map(run => run()));
await db.terminate();
