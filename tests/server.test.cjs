const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { hashPin, verifyPin } = require('../server/credentials.cjs');
const { staffingError } = require('../server/leave.cjs');
const { atLocal, shiftFor, runAttendance } = require('../server/attendance.cjs');
let rows, sequence, queue;
function snapshot(ref) { return { ref, id: ref.id, exists: rows.has(ref.path), data: () => structuredClone(rows.get(ref.path)) }; }
function collection(name, filters = [], maximum = Infinity) {
  return {
    doc(id = 'generated_' + ++sequence) {
      const ref = { id, path: name + '/' + id, get: async () => snapshot(ref),
        set: async data => rows.set(ref.path, structuredClone(data)), delete: async () => rows.delete(ref.path) };
      return ref;
    },
    where(key, op, value) { return collection(name, [...filters, [key, op, value]], maximum); },
    limit(n) { return collection(name, filters, n); },
    async get() {
      const docs = [...rows.entries()].filter(([path, data]) => path.split('/')[0] === name && filters.every(([key, op, value]) => op === '==' ? data[key] === value : op === 'in' && value.includes(data[key])))
        .slice(0, maximum).map(([path]) => snapshot(this.doc(path.split('/')[1])));
      return { docs, size: docs.length, empty: !docs.length };
    },
    async add(data) { const ref = this.doc(); await ref.set(data); return ref; },
  };
}
const db = { collection, async runTransaction(fn) {
  const execute = async () => {
    const pending = [];
    const read = async ref => { assert.equal(pending.length, 0, 'Transactions must read before writing'); return ref.get(); };
    const result = await fn({ get: read, getAll: (...refs) => Promise.all(refs.map(read)),
      create: (ref, value) => { assert(!rows.has(ref.path)); pending.push(() => rows.set(ref.path, structuredClone(value))); },
      set: (ref, value) => pending.push(() => rows.set(ref.path, structuredClone(value))),
      update: (ref, value) => pending.push(() => rows.set(ref.path, { ...rows.get(ref.path), ...structuredClone(value) })),
      delete: ref => pending.push(() => rows.delete(ref.path)) });
    pending.forEach(write => write()); return result;
  };
  const next = queue.then(execute); queue = next.catch(() => {}); return next;
} };
const tokens = {
  staff: { uid: 'a', firebase: { sign_in_provider: 'custom' }, role: 'super_admin' },
  receiver: { uid: 'b', firebase: { sign_in_provider: 'custom' } },
  manager: { uid: 'm', firebase: { sign_in_provider: 'custom' } },
  admin: { uid: 'root', firebase: { sign_in_provider: 'custom' } },
  anonymous: { uid: 'a', firebase: { sign_in_provider: 'anonymous' } },
};
require.cache[require.resolve('firebase-admin')] = { exports: { apps: [{}], firestore: () => db, auth: () => ({
  verifyIdToken: async token => { if (!tokens[token]) throw new Error('Invalid'); return tokens[token]; },
  createCustomToken: async uid => 'signed-token-' + uid, revokeRefreshTokens: async () => {}, deleteUser: async () => {},
}) } };
const { requireUser } = require('../server/firebase.cjs');
const leave = require('../api/leave.js');
const swaps = require('../api/swaps.js');
const session = require('../api/session.js');
const users = require('../api/users.js');
const attendance = require('../api/attendance.js');
const push = require('../api/send-push.js');
const work = require('../api/work-arrangements.js');
async function call(handler, token, body, method = 'POST') {
  const result = { statusCode: 200 };
  const res = { setHeader() {}, status(code) { result.statusCode = code; return this; }, json(value) { result.body = value; return this; } };
  await handler({ method, body, headers: token ? { authorization: 'Bearer ' + token } : {}, socket: { remoteAddress: 'test' } }, res);
  return result;
}
beforeEach(() => {
  rows = new Map(); sequence = 0; queue = Promise.resolve();
  for (const [id, role] of [['a','staff'],['b','staff'],['m','manager'],['root','super_admin']]) rows.set('users/' + id, { id, username: id, displayName: id, role, isActive: true, createdAt: "2020-01-01" });
  rows.set('role_assignments/a', { userId: 'a', jobRoleId: 'guide', isPrimary: true });
  rows.set('role_assignments/b', { userId: 'b', jobRoleId: 'guide', isPrimary: true });
  rows.set('jobRoles/guide', { shiftStart: '09:00', shiftEnd: '18:00' });
});

function executiveFixtures() {
  rows.set('jobRoles/executive', { name: 'Executive', leavePolicy: 'executive', shiftStart: '09:00', shiftEnd: '18:00' });
  for (const id of ['a', 'b']) rows.set('role_assignments/' + id, { userId: id, jobRoleId: 'executive', isPrimary: true });
  for (let dayOfWeek = 0; dayOfWeek < 5; dayOfWeek++) rows.set('staffing_rules/exec' + dayOfWeek, { jobRoleId: 'executive', dayOfWeek, minimumRequired: 1, enforcement: 'hard_block' });
}

test('Executive API rejects weekend vacation and weekday regular leave even for admins', async () => {
  executiveFixtures();
  for (const [date, leaveType] of [['2026-11-28', 'paid_vacation'], ['2026-11-29', 'regular_day_off'], ['2026-11-27', 'auto_assigned'], ['2026-11-27', 'regular_day_off']]) {
    const result = await call(leave, 'admin', { action: 'create', data: { userId: 'a', date, leaveType, status: 'approved' } });
    assert.equal(result.statusCode, 409, JSON.stringify(result));
  }
  assert.equal([...rows.keys()].filter(k => k.startsWith('leave_requests/')).length, 0);
});

test('Executive weekday cover allows one vacation and blocks the other, including admin approval', async () => {
  executiveFixtures();
  const first = await call(leave, 'admin', { action: 'create', data: { userId: 'a', date: '2026-11-27', leaveType: 'paid_vacation', status: 'approved' } });
  assert.equal(first.statusCode, 200, JSON.stringify(first));
  const second = await call(leave, 'admin', { action: 'create', data: { userId: 'b', date: '2026-11-27', leaveType: 'paid_vacation', status: 'approved' } });
  assert.equal(second.statusCode, 409, JSON.stringify(second));
  rows.set('leave_requests/pending-exec', { userId: 'b', date: '2026-11-27', leaveType: 'paid_vacation', status: 'pending' });
  const approval = await call(leave, 'admin', { action: 'update', id: 'pending-exec', data: { status: 'approved' } });
  assert.equal(approval.statusCode, 409);
  const sick = await call(leave, 'receiver', { action: 'create', data: { userId: 'b', date: '2026-11-27', leaveType: 'sick_day' } });
  assert.equal(sick.statusCode, 409, 'Existing pending leave still blocks duplicate sickness');
});

test('Executive work policy is returned to the employee and rejects weekend attendance', async () => {
  executiveFixtures();
  const result = await call(work, 'staff', { action: 'list' });
  assert.equal(result.statusCode, 200, JSON.stringify(result));
  assert.deepEqual(result.body.policy.workingDays, [1, 2, 3, 4, 5]);
  assert(result.body.policy.allowedModes.includes('wfh'));
  assert(result.body.policy.allowedModes.includes('hybrid'));
  const { attendanceAction } = require('../server/work-attendance.cjs');
  await assert.rejects(attendanceAction(db, rows.get('users/a'), { action: 'check-in' }, new Date('2026-11-28T09:00:00Z')), /Non-working day/);
});
test('PINs are salted, verified, and plaintext is refused', () => {
  const one = hashPin('4321'), two = hashPin('4321');
  assert.notEqual(one, two); assert(verifyPin('4321', one)); assert(!verifyPin('1234', one)); assert(!verifyPin('4321', '4321'));
});

test('push readiness validates key pairs without exposing the private key', async (t) => {
  const previous = { public: process.env.VAPID_PUBLIC_KEY, private: process.env.VAPID_PRIVATE_KEY };
  t.after(() => {
    for (const [name, value] of [['VAPID_PUBLIC_KEY', previous.public], ['VAPID_PRIVATE_KEY', previous.private]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const keys = require('web-push').generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  const ready = await call(push, null, null, 'GET');
  assert.equal(ready.body.vapidKeysMatch, true);
  assert.equal(ready.body.vapidPublicKey, keys.publicKey);
  assert(!JSON.stringify(ready.body).includes(keys.privateKey));
  const otherKeys = require('web-push').generateVAPIDKeys();
  process.env.VAPID_PRIVATE_KEY = otherKeys.privateKey;
  const mismatched = await call(push, null, null, 'GET');
  assert.equal(mismatched.body.vapidKeysMatch, false);
  assert.equal(mismatched.body.vapidPublicKey, otherKeys.publicKey);
  assert(!JSON.stringify(mismatched.body).includes(otherKeys.privateKey));
  process.env.VAPID_PRIVATE_KEY = 'invalid';
  const invalid = await call(push, null, null, 'GET');
  assert.equal(invalid.body.vapidKeysMatch, false);
  assert.equal(invalid.body.vapidPublicKey, undefined);
});
test('missing, anonymous and forged role sessions cannot administer users', async () => {
  assert.equal((await call(users, null, { action: 'delete', id: 'b' })).statusCode, 401);
  assert.equal((await call(users, 'anonymous', { action: 'delete', id: 'b' })).statusCode, 401);
  assert.equal((await call(users, 'staff', { action: 'delete', id: 'b' })).statusCode, 403);
  const actor = await requireUser({ headers: { authorization: 'Bearer staff' } });
  assert.equal(actor.role, 'staff'); // Ignores stale or forged admin claim.
});
test('deactivated users immediately lose access', async () => {
  rows.get('users/a').isActive = false;
  await assert.rejects(requireUser({ headers: { authorization: 'Bearer staff' } }), { status: 403 });
});
test('sick leave bypasses coverage, planned leave uses configured limits', async () => {
  rows.set('staffing_rules/guide', { jobRoleId: 'guide', minimumRequired: 2, enforcement: 'hard_block', dayOfWeek: null });
  const data = { userId: 'a', date: '2026-10-01', leaveType: 'regular_day_off', status: 'approved' };
  assert.equal((await call(leave, 'staff', { action: 'create', data })).statusCode, 409);
  const sick = await call(leave, 'staff', { action: 'create', data: { ...data, leaveType: 'sick_day' } });
  assert.equal(sick.statusCode, 200);
  assert.equal(rows.get('leave_requests/' + sick.body.id).status, 'pending');
});
test('no role does not automatically block planned leave', () => {
  assert.equal(staffingError('2026-10-01', 'a', 'regular_day_off', [], [], [], new Set(['a'])), null);
});
test('staff cannot approve, edit another request, or impersonate another requester', async () => {
  rows.set('leave_requests/r', { userId: 'b', date: '2026-10-01', leaveType: 'sick_day', status: 'pending' });
  assert.equal((await call(leave, 'staff', { action: 'update', id: 'r', data: { status: 'approved' } })).statusCode, 403);
  assert.equal((await call(leave, 'staff', { action: 'create', data: { userId: 'b', date: '2026-11-01', leaveType: 'sick_day' } })).statusCode, 403);
});
test('managers cannot approve their own leave or override existing decisions', async () => {
  rows.set('leave_requests/r', { userId: 'm', status: 'pending' });
  assert.equal((await call(leave, 'manager', { action: 'update', id: 'r', data: { status: 'approved' } })).statusCode, 403);
  rows.set('leave_requests/r', { userId: 'a', status: 'rejected' });
  assert.equal((await call(leave, 'manager', { action: 'update', id: 'r', data: { status: 'approved', isOverridden: true } })).statusCode, 403);
});

test('Auto Approve defaults off, persists, and only administrators can change it', async () => {
  assert.deepEqual((await call(leave, 'manager', { action: 'get-settings' })).body, { autoApprove: false });
  assert.equal((await call(leave, 'staff', { action: 'get-settings' })).statusCode, 403);
  for (const token of ['staff', 'manager']) {
    assert.equal((await call(leave, token, { action: 'set-settings', data: { autoApprove: true } })).statusCode, 403);
  }
  assert.equal((await call(leave, 'admin', { action: 'set-settings', data: { autoApprove: 'true' } })).statusCode, 400);
  assert.equal((await call(leave, 'admin', { action: 'set-settings', data: { autoApprove: true } })).statusCode, 200);
  assert.equal((await call(leave, 'manager', { action: 'get-settings' })).body.autoApprove, true);
  assert([...rows.values()].some(r => r.action === 'leave_auto_approve_changed' && r.actorId === 'root'));
  await call(leave, 'admin', { action: 'set-settings', data: { autoApprove: false } });
  assert.equal((await call(leave, 'admin', { action: 'get-settings' })).body.autoApprove, false);
});

test('green submissions auto-approve at the minimum and return the authoritative saved decision', async () => {
  rows.set('leave_settings/global', { autoApprove: true });
  rows.set('staffing_rules/guide', { jobRoleId: 'guide', minimumRequired: 1, enforcement: 'hard_block', dayOfWeek: null });
  const result = await call(leave, 'staff', { action: 'create', data: { userId: 'a', date: '2026-10-07', leaveType: 'regular_day_off' } });
  assert.equal(result.statusCode, 200);
  const saved = rows.get('leave_requests/' + result.body.id);
  assert.equal(saved.status, 'approved');
  assert.equal(saved.decidedBy.id, 'system');
  assert(saved.decidedAt);
  assert.deepEqual(result.body.request, { ...saved, id: result.body.id });
  assert([...rows.values()].some(r => r.type === 'leave_approved' && r.entityId === result.body.id && r.userId === 'a'));
  assert([...rows.values()].some(r => r.action === 'leave_approved' && r.entityId === result.body.id));
});

test('Auto Approve leaves warning-only shortages pending and does not treat sick leave as green', async () => {
  rows.set('leave_settings/global', { autoApprove: true });
  rows.set('staffing_rules/guide', { jobRoleId: 'guide', minimumRequired: 2, enforcement: 'warning_only', dayOfWeek: null });
  for (const [date, leaveType] of [['2026-10-07', 'regular_day_off'], ['2026-10-08', 'paid_vacation'], ['2026-10-09', 'sick_day']]) {
    const result = await call(leave, 'staff', { action: 'create', data: { userId: 'a', date, leaveType } });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.request.status, 'pending');
    assert.equal(result.body.request.decidedBy, null);
  }
  rows.get('staffing_rules/guide').enforcement = 'hard_block';
  const sick = await call(leave, 'staff', { action: 'create', data: { userId: 'a', date: '2026-10-10', leaveType: 'sick_day' } });
  assert.equal(sick.statusCode, 200);
  assert.equal(sick.body.request.status, 'pending');
});

test('clients cannot turn on auto-approval with a forged create flag', async () => {
  const result = await call(leave, 'staff', { action: 'create', data: { userId: 'a', date: '2026-10-07', leaveType: 'regular_day_off', autoApprove: true, status: 'approved' } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.request.status, 'pending');
});

test('green checks use relevant weekdays and roles, and exclude inactive and duplicate staff', () => {
  const rule = { jobRoleId: 'guide', minimumRequired: 1, enforcement: 'warning_only', dayOfWeek: null };
  const assignments = [{ userId: 'a', jobRoleId: 'guide' }, { userId: 'b', jobRoleId: 'guide' }, { userId: 'b', jobRoleId: 'guide' }];
  const check = (rules, activeIds = new Set(['a', 'b'])) => staffingError('2026-10-07', 'a', 'regular_day_off', rules, assignments, [], activeIds, true);
  assert.equal(check([rule, { ...rule, jobRoleId: 'unrelated', minimumRequired: 9 }]), null);
  assert.equal(check([{ ...rule, dayOfWeek: 0, minimumRequired: 9 }]), null); // Wednesday, not Monday.
  assert(check([{ ...rule, minimumRequired: 2 }])); // Duplicate assignment is one person.
  assert(check([rule], new Set(['a'])));
});

test('bulk green approvals recheck cover and never bypass yellow/red rules, even for admins', async () => {
  rows.set('staffing_rules/guide', { jobRoleId: 'guide', minimumRequired: 1, enforcement: 'warning_only', dayOfWeek: null });
  for (const id of ['a', 'b']) rows.set('leave_requests/' + id, { userId: id, date: '2026-10-07', leaveType: 'regular_day_off', status: 'pending' });
  const first = await call(leave, 'admin', { action: 'update', id: 'a', data: { status: 'approved', greenOnly: true } });
  const second = await call(leave, 'admin', { action: 'update', id: 'b', data: { status: 'approved', greenOnly: true } });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 409);
  assert.equal(rows.get('leave_requests/b').status, 'pending');
  rows.get('staffing_rules/guide').enforcement = 'hard_block';
  assert.equal((await call(leave, 'admin', { action: 'update', id: 'b', data: { status: 'approved', greenOnly: true } })).statusCode, 409);
});

test('bulk green approvals enforce manager permissions and skip decided, automatic Sunday and inactive requests', async () => {
  for (const [id, userId, status, leaveType] of [
    ['own', 'm', 'pending', 'regular_day_off'], ['peer', 'root', 'pending', 'regular_day_off'],
    ['approved', 'a', 'approved', 'regular_day_off'], ['rejected', 'a', 'rejected', 'regular_day_off'],
    ['cancelled', 'a', 'cancelled', 'regular_day_off'], ['sunday', 'a', 'pending', 'auto_sunday'],
    ['inactive', 'b', 'pending', 'regular_day_off'],
  ]) rows.set('leave_requests/' + id, { userId, date: '2026-10-07', status, leaveType });
  rows.get('users/b').isActive = false;
  for (const id of ['own', 'peer']) {
    assert.equal((await call(leave, 'manager', { action: 'update', id, data: { status: 'approved', greenOnly: true } })).statusCode, 403);
  }
  for (const id of ['approved', 'rejected', 'cancelled', 'sunday', 'inactive']) {
    assert.equal((await call(leave, 'admin', { action: 'update', id, data: { status: 'approved', greenOnly: true } })).statusCode, 409);
  }
  rows.set('leave_requests/staff', { userId: 'a', date: '2026-10-08', status: 'pending', leaveType: 'regular_day_off' });
  assert.equal((await call(leave, 'manager', { action: 'update', id: 'staff', data: { status: 'approved', greenOnly: true } })).statusCode, 200);
  assert.equal(rows.get('leave_requests/staff').decidedBy.id, 'm');
});

test('concurrent green submissions cannot consume the same remaining cover', async () => {
  rows.set('leave_settings/global', { autoApprove: true });
  rows.set('staffing_rules/guide', { jobRoleId: 'guide', minimumRequired: 1, enforcement: 'warning_only', dayOfWeek: null });
  const results = await Promise.all([['staff', 'a'], ['receiver', 'b']].map(([token, userId]) =>
    call(leave, token, { action: 'create', data: { userId, date: '2026-10-07', leaveType: 'regular_day_off' } })));
  assert.deepEqual(results.map(r => r.statusCode), [200, 200]);
  assert.deepEqual(results.map(r => r.body.request.status).sort(), ['approved', 'pending']);
  assert(rows.has('leave_day_locks/2026-10-07'));
});

test('automatic move approval cancels the source exactly once in the same transaction', async () => {
  rows.set('leave_settings/global', { autoApprove: true });
  rows.set('leave_requests/source', { userId: 'a', date: '2026-10-07', status: 'approved', leaveType: 'regular_day_off' });
  const data = { userId: 'a', date: '2026-10-08', leaveType: 'regular_day_off', staffNote: 'Move request | move_from:source' };
  const result = await call(leave, 'staff', { action: 'create', data });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.request.status, 'approved');
  assert.deepEqual(result.body.cancelledIds, ['source']);
  assert.equal(rows.get('leave_requests/source').status, 'cancelled');
  assert.equal(rows.get('leave_requests/source').replacedBy, result.body.id);
  assert.equal((await call(leave, 'staff', { action: 'create', data: { ...data, date: '2026-10-09' } })).statusCode, 409);
});

test('automatic approval retains automatic-day replacement at the monthly allowance', async () => {
  rows.set('leave_settings/global', { autoApprove: true });
  for (let i = 1; i <= 6; i++) rows.set('leave_requests/old' + i, { userId: 'a', date: `2026-10-0${i}`, status: 'approved', leaveType: i === 6 ? 'auto_assigned' : 'regular_day_off', createdAt: '2026-09-01' });
  const result = await call(leave, 'staff', { action: 'create', data: { userId: 'a', date: '2026-10-08', leaveType: 'regular_day_off' } });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body.cancelledIds, ['old6']);
  assert.equal(rows.get('leave_requests/old6').status, 'cancelled');
  assert.equal([...rows.entries()].filter(([key, value]) => key.startsWith('leave_requests/') && value.status === 'approved').length, 6);
});
test('swap acceptance transfers once and rejects the wrong receiver', async () => {
  rows.set('leave_requests/original', { userId: 'a', date: '2026-10-01', leaveType: 'regular_day_off', status: 'approved' });
  assert.equal((await call(swaps, 'staff', { action: 'propose', originalRequestId: 'original', receiverId: 'b' })).statusCode, 200);
  assert.equal((await call(swaps, 'manager', { action: 'accept', id: 'original' })).statusCode, 409);
  const results = await Promise.all([call(swaps, 'receiver', { action: 'accept', id: 'original' }), call(swaps, 'receiver', { action: 'accept', id: 'original' })]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
  assert.equal(rows.get('leave_requests/original').status, 'cancelled');
  assert.equal([...rows.entries()].filter(([path,r]) => path.startsWith('leave_requests/') && r.userId === 'b' && r.status === 'approved').length, 1);
});
test('login reads only server credentials and rate limits bad attempts', async () => {
  rows.set('user_credentials/a', { pinHash: hashPin('4321') });
  for (let i = 0; i < 10; i++) assert.equal((await call(session, null, { username: 'a', pin: '4321' })).statusCode, 200);
  for (let i = 0; i < 8; i++) assert.equal((await call(session, null, { username: 'a', pin: '0000' })).statusCode, 401);
  assert.equal((await call(session, null, { username: 'a', pin: '4321' })).statusCode, 429);
});
test('Rome shift times respect summer/winter time and overnight shifts', () => {
  assert.equal(atLocal('2026-07-01', '09:00').toISOString(), '2026-07-01T07:00:00.000Z');
  assert.equal(atLocal('2026-01-01', '09:00').toISOString(), '2026-01-01T08:00:00.000Z');
  const shift = shiftFor({ userId: 'a', checkInAt: '2026-07-01T22:30:00Z' }, [{ userId: 'a', jobRoleId: 'night' }], [{ id: 'night', shiftStart: '22:00', shiftEnd: '06:00' }]);
  assert.equal(shift.end.toISOString(), '2026-07-02T04:00:00.000Z');
});
test('attendance correction rejects non-admins and backwards times', async () => {
  const body = { action: 'save', data: { userId: 'a', checkInAt: '2026-09-23T09:00Z', checkOutAt: '2026-09-23T08:00Z', isWfh: true }, reason: 'Correction' };
  assert.equal((await call(attendance, 'manager', body)).statusCode, 403);
  assert.equal((await call(attendance, 'admin', body)).statusCode, 400);
});
test('attendance reminders deduplicate and automatic checkout persists', async () => {
  rows.set('check_ins/c', { userId: 'a', userName: 'a', checkInAt: '2026-09-23T08:00:00Z', checkOutAt: null });
  await runAttendance(db, new Date('2026-09-23T16:30:00Z'));
  const count = [...rows.keys()].filter(k => k.startsWith('notifications/')).length;
  assert(count > 0);
  await runAttendance(db, new Date('2026-09-23T16:45:00Z'));
  assert.equal([...rows.keys()].filter(k => k.startsWith('notifications/')).length, count);
  await runAttendance(db, new Date('2026-09-23T18:30:00Z'));
  assert.equal(rows.get('check_ins/c').checkOutAt, '2026-09-23T16:00:00.000Z');
  assert.equal(rows.get('check_ins/c').autoCheckedOut, true);
});

test('work arrangement API rejects unsigned and spectator mutations and scopes employee reads', async () => {
  assert.equal((await call(work, null, { action: 'request' })).statusCode, 401);
  rows.set('users/a', { ...rows.get('users/a'), role: 'spectator' });
  assert.equal((await call(work, 'staff', { action: 'request' })).statusCode, 403);
  assert.equal((await call(work, 'manager', { action: 'policy', data: {} })).statusCode, 403);
  rows.set('work_arrangements/private', { userId: 'm', requesterRole: 'manager', reason: 'private' });
  assert.equal((await call(work, 'receiver', { action: 'list' })).body.arrangements.length, 0);
});

test('group completion requires an assignee and commits all legacy and current copies together', async () => {
  const tasks = require('../api/tasks.js');
  rows.set('tasks/first', { group_id: 'shared', assigned_to: 'a', status: 'pending' });
  rows.set('tasks/second', { groupId: 'shared', assignedTo: 'b', status: 'pending' });
  const body = { action: 'complete-group', id: 'first' };
  assert.equal((await call(tasks, 'receiver', body)).statusCode, 403);
  assert.equal(rows.get('tasks/first').status, 'pending');
  assert.equal((await call(tasks, 'staff', body)).statusCode, 200);
  assert.equal(rows.get('tasks/first').status, 'done');
  assert.equal(rows.get('tasks/second').completedBy, 'a');
});

test('a shared push device has one owner while a second device stays registered', async () => {
  const { bindDevice } = require('../server/push-devices.cjs');
  const subscription = endpoint => ({ endpoint: 'https://fcm.googleapis.com/' + endpoint, auth: 'a'.repeat(22), p256dh: 'b'.repeat(87) });
  const bind = (id, endpoint, action = 'subscribe') => bindDevice(db, { id }, { action, subscription: subscription(endpoint) });
  await bind('a','phone');
  await bind('a','tablet');
  await bind('b','tablet');
  await bind('a','tablet','unsubscribe');
  const devices = () => [...rows.entries()].filter(([p]) => p.startsWith('push_devices/')).map(([,v]) => v.userId).sort();
  assert.deepEqual(devices(), ['a','b']);
  await bind('b','tablet','unsubscribe');
  assert.deepEqual(devices(), ['a']);
});

test('approval preserves automatic leave when vacation or sick leave is approved', async () => {
  rows.set('users/a', { ...rows.get('users/a'), regularOverride: 2 });
  rows.set('leave_requests/assigned', { userId: 'a', date: '2026-10-07', leaveType: 'auto_assigned', status: 'approved' });
  for (const [leaveType,date] of [['paid_vacation','2026-10-08'], ['sick_day','2026-10-09']]) {
    rows.set('leave_requests/' + leaveType, { userId: 'a', date, leaveType, status: 'pending' });
    const result = await call(leave, 'manager', { action: 'update', id: leaveType, data: { status: 'approved' } });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.body.cancelledIds, []);
  }
  assert.equal(rows.get('leave_requests/assigned').status, 'approved');
  const moved = await call(leave, 'staff', { action: 'create', data: { userId: 'a', date: '2026-10-12', leaveType: 'regular_day_off', staffNote: 'move_from:assigned' } });
  assert.equal(moved.statusCode, 200);
  assert.equal(rows.get('leave_requests/assigned').status, 'approved');
  assert.equal((await call(leave, 'manager', { action: 'update', id: moved.body.id, data: { status: 'approved' } })).statusCode, 200);
  assert.equal(rows.get('leave_requests/assigned').status, 'cancelled');
});

test('scheduler generates each eligible recurring task once and marks earlier tasks missed', async () => {
  const { maintainTasks } = require('../server/tasks.cjs');
  const { DEFAULT_POLICY } = await import('../shared/work-arrangements.mjs');
  const context = { roles: [], assignments: [], arrangements: [] };
  const people = ['a','b'].map(id => rows.get('users/' + id));
  const now = new Date('2026-10-07T09:00:00Z');
  rows.set('task_templates/daily', { isActive: true, title: 'Open office', recurrence: 'daily' });
  rows.set('tasks/old', { date: '2026-10-06', status: 'pending' });
  await Promise.all([1,2].map(() => maintainTasks(db, now, context, people, DEFAULT_POLICY)));
  assert.equal(rows.get('tasks/old').status, 'missed');
  assert.deepEqual([...rows.values()].filter(d => d.templateId === 'daily').map(d => d.assignedTo).sort(), ['a','b']);
});

test('interrupted deletion disables the account and a later run finishes cleanup once', async () => {
  const { startDeletion, finishDeletion } = require('../server/user-deletion.cjs');
  rows.set('check_ins/old', {userId: 'a'});
  rows.set('tasks/own', {assigned_to:'a'});
  const ref = db.collection('user_deletions').doc('a');
  await assert.rejects(startDeletion(db, { deleteUser: async () => { throw Error('temporarily unavailable'); } }, 'a', { id:'root' }), /temporarily unavailable/);
  assert.equal(rows.get('users/a').isActive, false);
  rows.get(ref.path).leaseUntil = 0;
  await finishDeletion(db, { deleteUser: async () => {} }, ref);
  assert.equal(rows.has('users/a'), false);
  assert.equal(rows.has('check_ins/old'), false);
  assert.equal(rows.get('tasks/own').assigned_to, null);
  assert.equal(rows.has(ref.path), false);
});

test('a staff request queues a manager phone alert in the same commit as the inbox entry', async () => {
  const result = await call(leave, 'staff', { action:'create', data:{ userId:'a', date:'2026-10-07', leaveType:'sick_day' } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.request.status, 'pending');
  const notices = [...rows.entries()].filter(([p,n]) => p.startsWith('notifications/') && n.entityId === result.body.id);
  assert.deepEqual(notices.filter(([,n]) => n.pushPending === true).map(([,n]) => n.userId).sort(), ['m','root']);
});

test('bulk special day includes only employees who received it', async () => {
  rows.get('users/a').regularOverride = 1;
  const result = await call(leave, 'admin', { action:'assign-all', data:{ date:'2026-10-07', name:'Team day', consumesBalance:true } });
  assert.equal(result.statusCode, 200);
  const day = [...rows.entries()].find(([key]) => key.startsWith('special_days/'))[1];
  assert.equal(day.appliesToAll, false);
  assert.equal(day.appliesTo.includes('a'), false);
  assert.equal(day.appliesTo.includes('b'), true);
  assert.deepEqual(result.body.skipped.map(s => s.name), ['a']);
});

test('swap cannot exceed quota or break a second job role; original leave stays approved', async () => {
  rows.set('leave_requests/source', { userId:'a', date:'2026-10-07', leaveType:'regular_day_off', status:'approved' });
  rows.get('users/b').regularOverride = 1;
  assert.equal((await call(swaps, 'staff', { action:'propose', originalRequestId:'source', receiverId:'b' })).statusCode, 200);
  const accept = () => call(swaps, 'receiver', { action:'accept', id:'source' });
  assert.equal((await accept()).statusCode, 409);
  rows.get('users/b').regularOverride = 6;
  rows.set('role_assignments/second', { userId:'b', jobRoleId:'second' });
  rows.set('staffing_rules/second', { jobRoleId:'second', minimumRequired:1, enforcement:'hard_block', dayOfWeek:null });
  assert.equal((await accept()).statusCode, 409);
  assert.equal(rows.get('leave_requests/source').status, 'approved');
});
