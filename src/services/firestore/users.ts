import { serverApi } from '@/lib/serverApi';
import {
  type DocumentReference, collection, getDocs, writeBatch,
} from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import type { StaffUser } from '@/models/user';
import type { Role } from '@/config/roles';

export async function fetchUsers(): Promise<StaffUser[]> {
  try {
    const snapshot = await getDocs(collection(db, 'users'));
    const users = snapshot.docs
      .map((docSnap) => {
        const data = docSnap.data();
        if (!data) return null;

        const username = (data.username ?? docSnap.id) as string;
        const displayName = (data.displayName ?? data.name ?? username) as string;
        const id = (data.id ?? docSnap.id) as string;

        return {
          id,
          username,
          displayName,
          pin: '',
          role: (data.role ?? 'staff') as Role,
          isActive: data.isActive !== false,
          createdAt: (data.createdAt ?? new Date().toISOString()) as string,
          updatedAt: (data.updatedAt ?? new Date().toISOString()) as string,
          vacationOverride: (data.vacationOverride as number | null) ?? null,
          vacationOverrideAt: data.vacationOverrideAt ?? null,
          regularOverride: (data.regularOverride as number | null) ?? null,
          jobRole: (Array.isArray(data.jobRole) ? data.jobRole : ['Office']) as string[],
        } as StaffUser;
      })
      .filter((u): u is StaffUser => u !== null);

    // CRITICAL: Deduplicate by BOTH ID and USERNAME
    // Multiple documents with different IDs but same username must be filtered
    // Keep only the first occurrence by ID, then deduplicate by username
    const seenIds = new Set<string>();
    const seenUsernames = new Set<string>();
    const uniqueUsers: StaffUser[] = [];

    for (const user of users) {
      const usernameLower = user.username.toLowerCase().trim();

      // Skip if we've already seen this username
      if (seenUsernames.has(usernameLower)) {
        console.warn(`[Deduplication] Duplicate username detected: "${user.displayName}" (username: ${usernameLower}, id: ${user.id}) - FILTERED OUT`);
        continue;
      }

      // Skip if we've already seen this ID
      if (seenIds.has(user.id)) {
        console.warn(`[Deduplication] Duplicate user ID detected: "${user.displayName}" (id: ${user.id}) - keeping first occurrence only`);
        continue;
      }

      // This is a unique user - add it
      seenIds.add(user.id);
      seenUsernames.add(usernameLower);
      uniqueUsers.push(user);
    }

    if (uniqueUsers.length < users.length) {
      const duplicatesRemoved = users.length - uniqueUsers.length;
      console.log(`[Deduplication] ✓ Removed ${duplicatesRemoved} duplicate user record(s). Final count: ${uniqueUsers.length} unique active users`);
    }

    return uniqueUsers;
  } catch (err) {
    console.error('fetchUsers:', err);
    return [];
  }
}

export async function insertUser(user: {
  id: string;
  username: string;
  displayName: string;
  pin: string;
  role: Role;
}): Promise<string> {
  await serverApi('users', { action: 'create', id: user.id, updates: user });
  return user.id;
}
export async function updateUserDb(id: string, updates: Record<string, unknown>): Promise<void> {
  await serverApi('users', { action: 'update', id, updates });
}
export async function deleteUserDb(id: string): Promise<void> {
  await serverApi('users', { action: 'delete', id });
}

export async function deleteUserWithDataHandling(userId: string, mode: 'hard_delete' | 'soft_delete') {
  if (auth.currentUser?.uid === userId) throw new Error('You cannot delete or archive your own account');
  if (mode === 'hard_delete') await deleteUserDb(userId);
  else await updateUserDb(userId, { isActive: false });
}

/**
 * Clean up orphaned schedules (schedules that reference users no longer in the users collection)
 * Runs periodically to maintain data integrity and prevent ghost entries
 */
export async function cleanupOrphanedSchedules(): Promise<number> {
  try {
    const allUsers = await getDocs(collection(db, 'users'));
    const validUserNames = new Set(
      allUsers.docs.map(doc => (doc.data().displayName || doc.data().name || '').toLowerCase())
    );

    const schedules = await getDocs(collection(db, 'schedules'));
    const orphanedDocs: DocumentReference[] = [];

    schedules.docs.forEach(doc => {
      const guide = (doc.data().guide || '').toLowerCase();
      if (guide && !validUserNames.has(guide)) {
        orphanedDocs.push(doc.ref);
      }
    });

    if (orphanedDocs.length === 0) return 0;

    // Delete in batches to respect Firestore limits
    for (let offset = 0; offset < orphanedDocs.length; offset += 450) {
      const batch = writeBatch(db);
      orphanedDocs.slice(offset, offset + 450).forEach(ref => batch.delete(ref));
      await batch.commit();
    }
    console.log(`[Orphan Cleanup] Deleted ${orphanedDocs.length} orphaned schedule entries`);
    return orphanedDocs.length;
  } catch (err) {
    console.error(`Error cleaning up orphaned schedules:`, err);
    throw err;
  }
}
