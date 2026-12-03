import { auth } from '@/lib/firebase';
export async function serverApi<T = void>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
  const controller = new AbortController();
  async function send() {
    const token = await auth.currentUser?.getIdToken();
    const response = await fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to save changes');
    return result as T;
  }
  if (!timeoutMs) return send();
  // The deadline also covers an offline token refresh, before fetch starts.
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('The request timed out. Check your connection and refresh your attendance status.'));
      controller.abort();
    }, timeoutMs);
  });
  try { return await Promise.race([send(), deadline]); }
  finally { clearTimeout(timer!); }
}
