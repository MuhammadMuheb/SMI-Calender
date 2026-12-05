import { serverApi } from '@/lib/serverApi';
import { fetchCheckInsForDate } from '@/features/attendance/services/checkInsService';
import { getDocs, collection, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';

export async function generateMonthlySchedule(year: number, month: number) {
  try {
    const q = query(
      collection(db, 'schedules'),
      where('date', '>=', `${year}-${String(month + 1).padStart(2, '0')}-01`)
    );
    const snapshot = await getDocs(q);
    return snapshot.docs.map(d => ({
      id: d.id,
      ...d.data(),
    }));
  } catch (error) {
    console.error('generateMonthlySchedule error:', error);
    return [];
  }
}

export async function getWorkersForDate(date: string) {
  try {
    const checkIns = await fetchCheckInsForDate(date);
    return Array.from(new Set(checkIns.map(c => c.userId)));
  } catch (error) {
    console.error('getWorkersForDate error:', error);
    return [];
  }
}

export async function recordAutoCheckout(_checkInId: string, _newCheckoutTime: string) {
  return serverApi('attendance', { action: 'run', checkInId: _checkInId, requestedTime: _newCheckoutTime });
}
export async function fixMissingCheckout(checkInId: string, checkoutTime: string) {
  return serverApi('attendance', { action: 'save', id: checkInId, data: { checkOutAt: checkoutTime }, reason: 'Repair missing checkout' });
}
export async function sendLateAlerts(_date: string) {
  return serverApi('attendance', { action: 'run', date: _date });
}
export async function sendCheckoutReminders(_date: string) {
  return serverApi('attendance', { action: 'run', date: _date });
}
