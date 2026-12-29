import crypto from 'crypto';
import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import type { Employee } from './supabase';

export const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://rcsjwdtatnqodekwqpur.supabase.co';
export const SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'sb_publishable_oczVf9MN6xKzfYNcIy37uQ_4V0Y4mE0';

export interface ServerGuardRecord {
  id: string;
  loginId: string;
  name: string;
  password: string;
  hasPassword?: boolean;
  type: 'permanent' | 'guest';
  phone?: string;
  gate?: string;
  expiresAt?: string | null;
  createdAt: string;
  status: 'active' | 'suspended';
}

export const DEFAULT_SERVER_GUARDS: ServerGuardRecord[] = [
  {
    id: 'GUARD-001',
    loginId: 'guard',
    name: 'Duty Guard (Main Gate)',
    password: 'password123',
    type: 'permanent',
    gate: 'Main Gate',
    phone: '+91 9876500001',
    createdAt: new Date(0).toISOString(),
    status: 'active',
  },
  {
    id: 'GUEST-001',
    loginId: 'guest',
    name: 'Temporary Guest Guard',
    password: 'guest123',
    type: 'guest',
    gate: 'Visitor Desk',
    phone: '+91 9876500002',
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date(0).toISOString(),
    status: 'active',
  },
];

export function hasServiceRoleKey(): boolean {
  return Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_SERVICE_ROLE_KEY.trim());
}

/**
 * Returns a privileged Supabase client using SUPABASE_SERVICE_ROLE_KEY (server-only).
 * Returns null if SUPABASE_SERVICE_ROLE_KEY is not configured in the environment.
 */
export function getSupabaseAdmin(): SupabaseClient | null {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceKey) return null;
  return createClient(SUPABASE_URL, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

/**
 * Returns the admin client when configured, or falls back to a stateless anon client
 * so environments in pre-migration state keep working until SUPABASE_SERVICE_ROLE_KEY is added.
 */
export function getSupabaseServerClient(): SupabaseClient {
  return (
    getSupabaseAdmin() ||
    createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    })
  );
}

/**
 * Creates a fresh stateless anon Supabase client for server-side signInWithPassword calls.
 */
export function createEphemeralAnonClient(): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export function guardLoginToEmail(loginId: string): string {
  const clean = (loginId || '').trim().toLowerCase();
  if (clean.includes('@')) return clean;
  const slug = clean.replace(/[^a-z0-9._-]/g, '') || 'guard';
  return `${slug}@guard.peepalfarm.local`;
}

export function hashGuardPin(plain: string): string {
  return crypto.createHash('sha256').update(plain).digest('hex');
}

export function normalizeToPinHash(raw: string): string {
  const trimmed = (raw || '').trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return hashGuardPin(trimmed);
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPinMatch(candidate: string, storedHashOrPlain: string): boolean {
  if (!candidate || !storedHashOrPlain) return false;
  const candidateHash = hashGuardPin(candidate);
  return (
    safeStringEqual(candidateHash, storedHashOrPlain.toLowerCase()) ||
    safeStringEqual(candidate, storedHashOrPlain)
  );
}

/**
 * Derives a deterministic internal Supabase Auth password per guard email using HMAC-SHA256
 * keyed by SUPABASE_SERVICE_ROLE_KEY. Because it stays stable across logins, signing in on one
 * gate device never revokes sessions on other devices.
 */
export function deriveGuardInternalPassword(guardEmail: string): string {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || 'fallback-dev-secret';
  return crypto
    .createHmac('sha256', secret)
    .update(`ams-guard-internal-v1:${guardEmail.toLowerCase()}`)
    .digest('hex');
}

export async function listAllAuthUsers(admin: SupabaseClient): Promise<User[]> {
  const all: User[] = [];
  let page = 1;
  const perPage = 1000;
  while (true) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const batch = data?.users || [];
    all.push(...batch);
    if (batch.length < perPage) break;
    page += 1;
  }
  return all;
}

export function isGuardAuthUser(user: User): boolean {
  return (
    user.app_metadata?.account_type === 'guard' ||
    (user.email || '').endsWith('@guard.peepalfarm.local')
  );
}

export function authUserToGuardAccount(user: User): ServerGuardRecord {
  const appMeta = (user.app_metadata || {}) as Record<string, any>;
  const userMeta = (user.user_metadata || {}) as Record<string, any>;
  const loginId =
    appMeta.login_id ||
    userMeta.login_id ||
    (user.email ? user.email.split('@')[0] : user.id);

  return {
    id: appMeta.guard_id || userMeta.guard_id || `GUARD-${user.id.slice(0, 8).toUpperCase()}`,
    loginId: String(loginId).toLowerCase(),
    name: String(appMeta.name || userMeta.name || loginId),
    password: '',
    hasPassword: Boolean(appMeta.pin_hash),
    type: appMeta.guard_type === 'guest' ? 'guest' : 'permanent',
    phone: appMeta.phone || '+91 ',
    gate: appMeta.gate || (appMeta.guard_type === 'guest' ? 'Visitor Desk' : 'Main Gate'),
    expiresAt: appMeta.expires_at ?? null,
    createdAt: appMeta.created_at || user.created_at || new Date().toISOString(),
    status: appMeta.status === 'suspended' ? 'suspended' : 'active',
  };
}

export function parseLegacyEmployeeGuard(emp: Employee): ServerGuardRecord | null {
  if (emp.category !== 'Guard' && emp.category !== 'GuestGuard') return null;
  let meta: Record<string, any> = {};
  try {
    if (emp.group_members && emp.group_members.startsWith('{')) {
      meta = JSON.parse(emp.group_members);
    }
  } catch {
    // Ignore malformed JSON metadata
  }

  return {
    id: emp.empId,
    loginId: (meta.loginId || emp.empId.toLowerCase().replace(/[^a-z0-9_]/g, '')).toLowerCase(),
    name: emp.name,
    password: emp.vehicle_plate || '',
    hasPassword: Boolean(emp.vehicle_plate),
    type: meta.type || (emp.category === 'GuestGuard' ? 'guest' : 'permanent'),
    phone: emp.phone,
    gate: emp.department,
    expiresAt: meta.expiresAt || null,
    createdAt: emp.createdAt || new Date().toISOString(),
    status: meta.status === 'suspended' ? 'suspended' : 'active',
  };
}

export async function syncGuardRoleInDb(
  admin: SupabaseClient,
  userId: string,
  status: 'active' | 'suspended'
): Promise<void> {
  if (status === 'suspended') {
    await admin.from('user_roles').delete().eq('user_id', userId);
  } else {
    await admin.from('user_roles').upsert({ user_id: userId, role: 'guard' }, { onConflict: 'user_id' });
  }
}

export async function upsertGuardAuthUser(
  admin: SupabaseClient,
  existingUsers: User[],
  guard: ServerGuardRecord,
  options: { updatePin?: boolean } = {}
): Promise<{ user: User; created: boolean }> {
  const cleanLogin = guard.loginId.trim().toLowerCase();
  const email = guardLoginToEmail(cleanLogin);

  const byGuardId = existingUsers.find(
    (u) => isGuardAuthUser(u) && u.app_metadata?.guard_id === guard.id
  );
  const byEmail = existingUsers.find((u) => (u.email || '').toLowerCase() === email);

  if (byEmail && !isGuardAuthUser(byEmail)) {
    throw new Error('This login ID/email belongs to an Admin account. Please choose another Login ID.');
  }

  const existing = byGuardId || byEmail;
  const pinHash = guard.password
    ? normalizeToPinHash(guard.password)
    : existing?.app_metadata?.pin_hash || '';

  const nextAppMeta: Record<string, any> = {
    ...(existing?.app_metadata || {}),
    account_type: 'guard',
    guard_id: guard.id,
    login_id: cleanLogin,
    name: guard.name,
    guard_type: guard.type,
    gate: guard.gate || 'Main Gate',
    phone: guard.phone || '+91 ',
    expires_at: guard.expiresAt || null,
    status: guard.status || 'active',
    created_at: existing?.app_metadata?.created_at || guard.createdAt || new Date().toISOString(),
    ...(options.updatePin !== false || !existing?.app_metadata?.pin_hash ? { pin_hash: pinHash } : {}),
  };

  const nextUserMeta: Record<string, any> = {
    name: guard.name,
    guard_id: guard.id,
    login_id: cleanLogin,
    role: 'guard',
  };

  const internalPassword = deriveGuardInternalPassword(email);

  if (existing) {
    const { data, error } = await admin.auth.admin.updateUserById(existing.id, {
      email,
      email_confirm: true,
      app_metadata: nextAppMeta,
      user_metadata: nextUserMeta,
    });
    if (error || !data?.user) {
      throw new Error(error?.message || 'Failed to update guard auth user');
    }
    await syncGuardRoleInDb(admin, data.user.id, nextAppMeta.status);
    return { user: data.user, created: false };
  }

  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: internalPassword,
    email_confirm: true,
    app_metadata: nextAppMeta,
    user_metadata: nextUserMeta,
  });
  if (error || !data?.user) {
    throw new Error(error?.message || 'Failed to create guard auth user');
  }
  await syncGuardRoleInDb(admin, data.user.id, nextAppMeta.status);
  return { user: data.user, created: true };
}

/**
 * Migrates any legacy Guard/GuestGuard rows from public.employees into Supabase Auth
 * and removes their legacy credential rows from employees. If zero guard accounts exist
 * anywhere, seeds DEFAULT_SERVER_GUARDS.
 */
export async function syncAndMigrateGuards(admin: SupabaseClient): Promise<User[]> {
  let allUsers = await listAllAuthUsers(admin);
  let guardUsers = allUsers.filter(isGuardAuthUser);

  const { data: legacyRows } = await admin
    .from('employees')
    .select('*')
    .in('category', ['Guard', 'GuestGuard']);

  if (Array.isArray(legacyRows) && legacyRows.length > 0) {
    for (const row of legacyRows) {
      const legacyGuard = parseLegacyEmployeeGuard(row as Employee);
      if (!legacyGuard) continue;

      const alreadyMigrated = guardUsers.some(
        (u) =>
          u.app_metadata?.guard_id === legacyGuard.id ||
          (u.app_metadata?.login_id || '').toLowerCase() === legacyGuard.loginId
      );

      if (!alreadyMigrated) {
        const { user } = await upsertGuardAuthUser(admin, allUsers, legacyGuard, { updatePin: true });
        allUsers = [...allUsers.filter((u) => u.id !== user.id), user];
        guardUsers = allUsers.filter(isGuardAuthUser);
      }

      // Remove credential row from public.employees once safely stored in auth.users
      await admin.from('employees').delete().eq('empId', legacyGuard.id);
    }
  }

  if (guardUsers.length === 0) {
    for (const defGuard of DEFAULT_SERVER_GUARDS) {
      const seedGuard: ServerGuardRecord = {
        ...defGuard,
        createdAt: new Date().toISOString(),
        expiresAt:
          defGuard.type === 'guest'
            ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
            : null,
      };
      const { user } = await upsertGuardAuthUser(admin, allUsers, seedGuard, { updatePin: true });
      allUsers.push(user);
      guardUsers.push(user);
    }
  }

  return guardUsers;
}

export async function verifyAdminRequest(
  req: Request
): Promise<{ user?: User; admin?: SupabaseClient; error?: string; status?: number }> {
  const admin = getSupabaseAdmin();
  if (!admin) {
    return { error: 'SUPABASE_SERVICE_ROLE_KEY not configured', status: 503 };
  }

  const authHeader = req.headers.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return { error: 'Missing Authorization header', status: 401 };
  }

  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData?.user) {
    return { error: 'Invalid or expired session token', status: 401 };
  }

  const { data: roleRow, error: roleErr } = await admin
    .from('user_roles')
    .select('role')
    .eq('user_id', userData.user.id)
    .maybeSingle();

  if (roleErr || !roleRow || roleRow.role !== 'admin') {
    return { error: 'Admin privileges required', status: 403 };
  }

  return { user: userData.user, admin };
}
