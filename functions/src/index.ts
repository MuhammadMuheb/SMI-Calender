import { getAuth } from 'firebase-admin/auth';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';

// Retained names disable previously deployed insecure legacy endpoints.
const retired = () => onCall({ region: 'us-central1' }, () => {
  throw new HttpsError('failed-precondition', 'Use the current application API');
});
export const signInWithPin = retired();
export const calculateUserBalance = retired();
export const calculateMonthlyPayment = retired();
export const submitLeaveRequest = retired();
export const decideLeaveRequest = retired();
export const cancelLeaveRequest = retired();
export const acceptSwap = retired();
export const adjustVacationBalance = retired();
export const migrateData = onRequest({ region: 'us-central1' }, (_req, res) => {
  res.status(410).json({ error: 'Legacy migration endpoint retired' });
});

initializeApp();
export const attendanceScheduler = onSchedule({ schedule: 'every 30 minutes', timeZone: 'Europe/Rome', region: 'us-central1' }, async () => {
  const runtimePath = './attendance.cjs';
  const runtime = await import(runtimePath) as { runAttendance: (db: Firestore) => Promise<unknown> };
  const db = getFirestore();
  const pending = await db.collection('user_deletions').limit(10).get();
  const deletionPath = './user-deletion.cjs';
  const { finishDeletion } = await import(deletionPath);
  for (const job of pending.docs) {
    try { await finishDeletion(db, getAuth(), job.ref); }
    catch { console.error('An account deletion is pending retry', job.id); }
  }
  await runtime.runAttendance(db);
});
