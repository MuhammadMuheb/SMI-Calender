const { createHash } = require('node:crypto');
const { fail } = require('./leave.cjs');
function deviceId(endpoint) { return createHash('sha256').update(endpoint).digest('hex'); }
function validateEndpoint(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { fail('Invalid push endpoint'); }
  const known = ['fcm.googleapis.com', 'android.googleapis.com', 'push.apple.com', 'push.services.mozilla.com', 'notify.windows.com'];
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !known.some(h => url.hostname === h || url.hostname.endsWith('.' + h))) fail('Unsupported push service');
}
async function bindDevice(db, actor, body) {
  const { endpoint, auth, p256dh } = body.subscription || {};
  if (typeof endpoint !== 'string' || endpoint.length > 4096) fail('Invalid subscription');
  validateEndpoint(endpoint);
  const detach = body.action === 'unsubscribe';
  if (!detach && (!/^[\w-]{22}={0,2}$/.test(auth || '') || !/^[\w-]{87}={0,2}$/.test(p256dh || ''))) fail('Invalid push keys');
  const ref = db.collection('push_devices').doc(deviceId(endpoint));
  await db.runTransaction(async tx => {
    const [prior, legacy] = await Promise.all([tx.get(ref),tx.get(db.collection('push_subscriptions').where('endpoint', '==', endpoint))]);
    if (detach && prior.exists && prior.data().userId !== actor.id) return;
    for (const row of legacy.docs) if (!detach || row.id === actor.id) tx.delete(row.ref);
    if (detach) tx.delete(ref);
    else tx.set(ref, { userId: actor.id, endpoint, auth, p256dh, updatedAt: new Date().toISOString() });
  });
}
async function deliver(db, webpush, userId, payload) {
  const rows = await db.collection('push_devices').where('userId', '==', userId).get();
  const result = { sent: 0, total: rows.size, retry: false };
  for (const row of rows.docs) {
    const sub = row.data();
    try {
      validateEndpoint(sub.endpoint);
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { auth: sub.auth, p256dh: sub.p256dh } }, JSON.stringify(payload), { timeout: 3000 });
      result.sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await db.runTransaction(async tx => {
          const current = await tx.get(row.ref);
          if (current.exists && current.updateTime.isEqual(row.updateTime)) tx.delete(row.ref);
        });
      } else if (!e.status) result.retry = true;
    }
  }
  return result;
}
module.exports = { bindDevice, deliver, deviceId, validateEndpoint };
