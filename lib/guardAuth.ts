import { supabase, Employee } from './supabase';
import { localdb } from './localdb';
import { appLogger } from './logger';

export interface GuardAccount {
  id: string; // Unique ID, e.g. "GUARD-01", "GUEST-01"
  loginId: string; // User-facing login identifier, e.g. "guard1", "guest_gate"
  name: string; // e.g. "Ramesh Guard" or "Temp Gate Guard"
  password: string; // Plaintext/hash on legacy or input; empty when fetched from secure server
  hasPassword?: boolean;
  type: 'permanent' | 'guest'; // Permanent or Guest/Temporary
  phone?: string;
  gate?: string; // e.g. "Main Gate", "North Gate"
  expiresAt?: string | null; // ISO string for temporary guards
  createdAt: string;
  status: 'active' | 'suspended';
}

const STORAGE_KEY = 'ams_guard_accounts';

/**
 * Hash password securely using SHA-256 via Web Crypto API
 */
export async function hashPassword(plain: string): Promise<string> {
  if (!plain) return '';
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const enc = new TextEncoder().encode(plain);
      const hashBuf = await crypto.subtle.digest('SHA-256', enc);
      return Array.from(new Uint8Array(hashBuf))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // Fallback if crypto.subtle unavailable
  }
  return plain;
}

/**
 * Pre-seeded default guard accounts if none exist in local storage or cloud
 */
const DEFAULT_GUARDS: GuardAccount[] = [
  {
    id: 'GUARD-001',
    loginId: 'guard',
    name: 'Duty Guard (Main Gate)',
    password: 'password123',
    hasPassword: true,
    type: 'permanent',
    gate: 'Main Gate',
    phone: '+91 9876500001',
    createdAt: new Date().toISOString(),
    status: 'active'
  },
  {
    id: 'GUEST-001',
    loginId: 'guest',
    name: 'Temporary Guest Guard',
    password: 'guest123',
    hasPassword: true,
    type: 'guest',
    gate: 'Visitor Desk',
    phone: '+91 9876500002',
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), // 30 days default
    createdAt: new Date().toISOString(),
    status: 'active'
  }
];

/**
 * Convert GuardAccount to Employee format (used only in legacy fallback before SUPABASE_SERVICE_ROLE_KEY is set)
 */
export const guardToEmployee = (g: GuardAccount): Employee => {
  return {
    empId: g.id,
    name: g.name,
    department: g.gate || (g.type === 'guest' ? 'Temporary Gate' : 'Main Gate'),
    phone: g.phone || '+91 ',
    category: g.type === 'guest' ? 'GuestGuard' : 'Guard',
    vehicle_plate: g.password,
    group_members: JSON.stringify({
      loginId: g.loginId.toLowerCase().trim(),
      type: g.type,
      expiresAt: g.expiresAt || null,
      status: g.status || 'active'
    }),
    createdAt: g.createdAt || new Date().toISOString()
  };
};

/**
 * Parse a legacy Employee record into a GuardAccount
 */
export const employeeToGuard = (emp: Employee): GuardAccount | null => {
  if (emp.category !== 'Guard' && emp.category !== 'GuestGuard') return null;
  let meta: any = {};
  try {
    if (emp.group_members && emp.group_members.startsWith('{')) {
      meta = JSON.parse(emp.group_members);
    }
  } catch {
    // Ignore invalid JSON
  }

  return {
    id: emp.empId,
    loginId: meta.loginId || emp.empId.toLowerCase().replace(/[^a-z0-9_]/g, ''),
    name: emp.name,
    password: emp.vehicle_plate || '',
    hasPassword: Boolean(emp.vehicle_plate),
    type: (meta.type || (emp.category === 'GuestGuard' ? 'guest' : 'permanent')) as 'permanent' | 'guest',
    phone: emp.phone,
    gate: emp.department,
    expiresAt: meta.expiresAt || undefined,
    createdAt: emp.createdAt,
    status: meta.status || 'active'
  };
};

async function getCurrentAccessToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || null;
  } catch {
    return null;
  }
}

function readLocalGuardAccounts(): GuardAccount[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore parse error
  }
  return [];
}

function writeLocalGuardAccounts(accounts: GuardAccount[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts));
  } catch {
    // Ignore quota errors
  }
}

async function cacheGuardForOfflineReLogin(guard: GuardAccount, plainPass: string): Promise<void> {
  if (typeof window === 'undefined') return;
  const secureHash = await hashPassword(plainPass);
  const existing = readLocalGuardAccounts();
  const nextEntry: GuardAccount = { ...guard, password: secureHash, hasPassword: true };
  const idx = existing.findIndex(
    (g) => g.id === guard.id || g.loginId.toLowerCase() === guard.loginId.toLowerCase()
  );
  if (idx !== -1) {
    existing[idx] = nextEntry;
  } else {
    existing.unshift(nextEntry);
  }
  writeLocalGuardAccounts(existing);
}

/**
 * Retrieve all guard and guest guard accounts (Secure Server API -> Legacy / Local Cache fallback)
 */
export async function getGuardAccounts(): Promise<GuardAccount[]> {
  if (typeof window === 'undefined') return DEFAULT_GUARDS;

  const localCached = readLocalGuardAccounts();
  const token = navigator.onLine ? await getCurrentAccessToken() : null;

  // 1. Try secure Admin API endpoint when online with an active session
  if (navigator.onLine && token) {
    try {
      const res = await fetch('/api/admin/guards', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const payload = await res.json();
        if (!payload.fallbackToLegacy && Array.isArray(payload.guards)) {
          const merged = (payload.guards as GuardAccount[]).map((srvGuard) => {
            const cached = localCached.find((c) => c.id === srvGuard.id);
            return {
              ...srvGuard,
              password: cached?.password || '',
              hasPassword: srvGuard.hasPassword ?? true,
            };
          });
          writeLocalGuardAccounts(merged);
          return merged;
        }
      }
    } catch (err) {
      console.warn('Could not fetch guards from admin API:', err);
    }
  }

  // 2. Legacy / offline fallback
  let accounts: GuardAccount[] = [...localCached];

  try {
    const rawEmps = localStorage.getItem('cached_employees');
    if (rawEmps) {
      const emps: Employee[] = JSON.parse(rawEmps);
      const guardEmps = emps
        .filter((e) => e.category === 'Guard' || e.category === 'GuestGuard')
        .map(employeeToGuard)
        .filter(Boolean) as GuardAccount[];

      const map = new Map<string, GuardAccount>();
      accounts.forEach((a) => map.set(a.id, a));
      guardEmps.forEach((a) => map.set(a.id, a));
      accounts = Array.from(map.values());
    }
  } catch {
    // Ignore cache parse error
  }

  if (navigator.onLine) {
    try {
      const { data, error } = await supabase
        .from('employees')
        .select('*')
        .in('category', ['Guard', 'GuestGuard'])
        .order('createdAt', { ascending: false });

      if (!error && data && data.length > 0) {
        const cloudGuards = data.map(employeeToGuard).filter(Boolean) as GuardAccount[];
        const map = new Map<string, GuardAccount>();
        accounts.forEach((a) => map.set(a.id, a));
        cloudGuards.forEach((a) => map.set(a.id, a));
        accounts = Array.from(map.values());
      }
    } catch (err) {
      console.warn('Could not fetch legacy guards from cloud:', err);
    }
  }

  if (accounts.length === 0) {
    accounts = [...DEFAULT_GUARDS];
  }

  writeLocalGuardAccounts(accounts);
  return accounts;
}

/**
 * Create or update a Guard / Guest Guard account
 */
export async function saveGuardAccount(guard: GuardAccount): Promise<{ success: boolean; error?: string }> {
  try {
    const token = navigator.onLine ? await getCurrentAccessToken() : null;

    if (navigator.onLine && token) {
      const res = await fetch('/api/admin/guards', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ guard }),
      });

      const payload = await res.json().catch(() => ({}));
      if (!payload.fallbackToLegacy) {
        if (!res.ok) {
          return { success: false, error: payload.error || 'Failed to save guard account' };
        }
        const saved: GuardAccount = payload.guard || { ...guard, password: '', hasPassword: true };
        const secureHash = guard.password ? await hashPassword(guard.password) : '';
        const current = readLocalGuardAccounts();
        const cacheEntry: GuardAccount = {
          ...saved,
          password: secureHash,
          hasPassword: true,
        };
        const idx = current.findIndex(
          (g) => g.id === cacheEntry.id || g.loginId.toLowerCase() === cacheEntry.loginId.toLowerCase()
        );
        if (idx !== -1) current[idx] = cacheEntry;
        else current.unshift(cacheEntry);
        writeLocalGuardAccounts(current);

        appLogger.info('GuardAuth', `Saved ${guard.type} guard login '${guard.loginId}' (${guard.name})`);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('ams_guard_accounts_updated'));
        }
        return { success: true };
      }
    }

    // Legacy fallback when offline or SUPABASE_SERVICE_ROLE_KEY is not set
    let securePass = guard.password;
    if (securePass && !/^[0-9a-f]{64}$/i.test(securePass)) {
      securePass = await hashPassword(securePass);
    }
    const guardRecord: GuardAccount = { ...guard, password: securePass, hasPassword: true };
    const emp = guardToEmployee(guardRecord);

    if (navigator.onLine) {
      const { error } = await supabase.from('employees').upsert([emp]);
      if (error) {
        console.warn('Supabase guard upsert error:', error.message);
      }
    } else {
      await localdb.employeeQueue.put(emp);
    }

    const current = readLocalGuardAccounts();
    const idx = current.findIndex(
      (g) => g.id === guardRecord.id || g.loginId.toLowerCase() === guardRecord.loginId.toLowerCase()
    );
    if (idx !== -1) current[idx] = guardRecord;
    else current.unshift(guardRecord);
    writeLocalGuardAccounts(current);

    appLogger.info('GuardAuth', `Saved ${guard.type} guard login '${guard.loginId}' (${guard.name})`);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ams_guard_accounts_updated'));
    }

    return { success: true };
  } catch (err: any) {
    console.error('Failed to save guard account:', err);
    return { success: false, error: err.message || String(err) };
  }
}

/**
 * Delete a Guard account
 */
export async function deleteGuardAccount(id: string): Promise<{ success: boolean; error?: string }> {
  try {
    const token = navigator.onLine ? await getCurrentAccessToken() : null;

    if (navigator.onLine && token) {
      const res = await fetch(`/api/admin/guards?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const payload = await res.json().catch(() => ({}));
      if (!payload.fallbackToLegacy) {
        if (!res.ok) {
          return { success: false, error: payload.error || 'Failed to delete guard' };
        }
      } else {
        const { error } = await supabase.from('employees').delete().eq('empId', id);
        if (error) console.warn('Supabase delete guard error:', error.message);
      }
    } else if (navigator.onLine) {
      const { error } = await supabase.from('employees').delete().eq('empId', id);
      if (error) console.warn('Supabase delete guard error:', error.message);
    }

    const current = readLocalGuardAccounts().filter((g) => g.id !== id);
    writeLocalGuardAccounts(current);

    try {
      const raw = localStorage.getItem('cached_employees');
      if (raw) {
        const emps: Employee[] = JSON.parse(raw);
        localStorage.setItem('cached_employees', JSON.stringify(emps.filter((e) => e.empId !== id)));
      }
    } catch {
      // Ignore cache cleanup error
    }

    appLogger.info('GuardAuth', `Deleted guard account ${id}`);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ams_guard_accounts_updated'));
    }

    return { success: true };
  } catch (err: any) {
    console.error('Failed to delete guard account:', err);
    return { success: false, error: err.message || String(err) };
  }
}

async function verifyGuardLocally(
  loginId: string,
  pass: string
): Promise<{ success: boolean; guard?: GuardAccount; error?: string }> {
  const cleanId = loginId.trim().toLowerCase();
  const accounts = await getGuardAccounts();

  const match = accounts.find(
    (g) => g.loginId.toLowerCase() === cleanId || g.id.toLowerCase() === cleanId
  );

  if (!match) {
    return { success: false, error: `Invalid Login ID '${loginId}'. Check with your Admin.` };
  }

  if (match.status === 'suspended') {
    return { success: false, error: 'This guard account has been suspended. Please contact Admin.' };
  }

  const hashedPass = await hashPassword(pass);
  const passwordMatches =
    Boolean(match.password) && (match.password === pass || match.password === hashedPass);

  if (!passwordMatches) {
    return { success: false, error: 'Incorrect password. Please try again.' };
  }

  if (match.type === 'guest' && match.expiresAt) {
    const expiryTime = new Date(match.expiresAt).getTime();
    if (Date.now() > expiryTime) {
      return {
        success: false,
        error: `Temporary guest access expired on ${new Date(match.expiresAt).toLocaleDateString()}. Please request Admin for a new pass.`,
      };
    }
  }

  appLogger.info('GuardAuth', `Guard '${match.name}' (${match.loginId}) authenticated locally.`);
  return { success: true, guard: match };
}

/**
 * Verify guard credentials at login.
 * Online: authenticates via /api/guard-auth and activates a real Supabase Auth session (role='guard').
 * Offline / pre-service-key fallback: validates against cached local guard records.
 */
export async function verifyGuardLogin(
  loginId: string,
  pass: string
): Promise<{ success: boolean; guard?: GuardAccount; error?: string }> {
  if (!loginId || !pass) {
    return { success: false, error: 'Please enter both Login ID and Password.' };
  }

  if (typeof window !== 'undefined' && navigator.onLine) {
    try {
      const res = await fetch('/api/guard-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: loginId.trim(), password: pass }),
      });

      const payload = await res.json().catch(() => null);

      if (payload && !payload.fallbackToLegacy) {
        if (!res.ok || !payload.success || !payload.guard) {
          return {
            success: false,
            error: payload.error || 'Invalid Login ID / Email or Password. Please check your credentials.',
          };
        }

        if (payload.session?.access_token && payload.session?.refresh_token) {
          const { error: sessErr } = await supabase.auth.setSession({
            access_token: payload.session.access_token,
            refresh_token: payload.session.refresh_token,
          });
          if (sessErr) {
            console.warn('Could not bind guard Supabase session:', sessErr.message);
          }
        }

        await cacheGuardForOfflineReLogin(payload.guard as GuardAccount, pass);
        appLogger.info(
          'GuardAuth',
          `Guard '${payload.guard.name}' (${payload.guard.loginId}) authenticated via Supabase Auth.`
        );
        return { success: true, guard: payload.guard as GuardAccount };
      }
    } catch (err) {
      console.warn('Guard auth API unavailable, checking local cache:', err);
    }
  }

  return verifyGuardLocally(loginId, pass);
}
