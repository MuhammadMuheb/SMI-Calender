// Persisted in-app notifications are the source of truth. Push is a retryable delivery channel.
async function flushWorkPush(db) {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    // Firebase's scheduler delegates push to Vercel, where the existing VAPID keys live.
    if (process.env.WORK_PUSH_URL && process.env.WORK_PUSH_SECRET) {
      const response = await fetch(process.env.WORK_PUSH_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.WORK_PUSH_SECRET }, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error('Push relay unavailable');
      return response.json();
    }
    return { configured: false };
  }
  const webpush = require('web-push');
  webpush.setVapidDetails('mailto:admin@showmeitaly.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  const pending = await db.collection('notifications').where('pushPending', '==', true).limit(40).get();
  let sent = 0;
  const deadline = Date.now() + 8000;
  for (const item of pending.docs) {
    if (Date.now() > deadline) break;
    const n = item.data();
    // Exclude notifications from other features or untrusted client-created entries.
    if (!['work_arrangement', 'leave_request'].includes(n.entityType) || !n.createdAt) continue;
    const result = await require('./push-devices.cjs').deliver(db, webpush, n.userId, { title: n.title, body: n.body, tag: item.id });
    const attempts = (n.pushAttempts || 0) + 1;
    await item.ref.update({ pushAttempts: attempts, pushPending: result.retry && attempts < 5,
      pushDelivery: result.retry ? 'retry' : result.sent ? 'sent' : 'no_subscription' });
    sent += result.sent;
  }
  return { configured: true, sent };
}
module.exports = { flushWorkPush };
