import { auth } from '@/lib/firebase';
import { serverApi } from '@/lib/serverApi';

// Must match the VAPID_PUBLIC_KEY configured for /api/send-push on the server.
const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY?.startsWith('B')
  ? import.meta.env.VITE_VAPID_PUBLIC_KEY
  : 'BKLKHNr-4AE6fR0ZwNOqMC9oD8SfaInfzkus_ORrorTyfp16YUY_GT9hqtRhlqGT-ikfcXcI31zj2tMgxwyYyO0';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function subscribeToPush(userId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!('serviceWorker' in navigator)) return { ok: false, error: 'Service Worker not supported' };
    if (!('PushManager' in window)) return { ok: false, error: 'Push API not supported — install as PWA first' };

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return { ok: false, error: `Permission ${permission}` };

    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    const applicationServerKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
    if (subscription) {
      const existingKey = subscription.options.applicationServerKey;
      const bytes = existingKey ? new Uint8Array(existingKey) : null;
      if (!bytes || bytes.length !== applicationServerKey.length || bytes.some((value, index) => value !== applicationServerKey[index])) {
        if (!await subscription.unsubscribe()) return { ok: false, error: 'Unable to replace the old push subscription. Please try again.' };
        subscription = null;
      }
    }

    if (!subscription) {
      try {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey as BufferSource,
        });
      } catch (subErr) {
        return { ok: false, error: `Subscribe failed: ${(subErr as Error).message}` };
      }
    }

    // Save subscription to Firestore
    try {
      // toJSON() gives the keys as base64url strings, which is what both
      // Firestore and the web-push library on the server expect.
      const { keys } = subscription.toJSON();
      const subscriptionData = {
        endpoint: subscription.endpoint,
        auth: keys?.auth ?? '',
        p256dh: keys?.p256dh ?? '',
        userId,
        createdAt: new Date().toISOString(),
      };
      if (auth.currentUser?.uid !== userId) return { ok: false, error: 'Account changed' };
      await serverApi('send-push', { action: 'subscribe', subscription: subscriptionData });
    } catch (firestoreErr) {
      console.error('Failed to save subscription to Firestore:', firestoreErr);
      return { ok: false, error: 'Failed to save subscription' };
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: `${(err as Error).message}` };
  }
}

export async function sendPushToUser(userId: string, title: string, body: string, tag?: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/send-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await auth.currentUser?.getIdToken()}` },
      body: JSON.stringify({ userId, title, body, tag }),
    });
    if (!res.ok) return { ok: false, error: `API error: ${res.status}` };
    const result = await res.json();
    return result.sent > 0 ? { ok: true } : { ok: false, error: 'No device received this notification. Enable notifications on this device and retry.' };
  } catch (err) {
    return { ok: false, error: `${(err as Error).message}` };
  }
}

export async function detachPushDevice() {
  if (!('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription) return;
  try { await serverApi('send-push', { action: 'unsubscribe', subscription: { endpoint: subscription.endpoint } }, 5000); }
  finally { await subscription.unsubscribe(); }
}
