import { NextResponse } from 'next/server';
import {
  authUserToGuardAccount,
  hasServiceRoleKey,
  isGuardAuthUser,
  listAllAuthUsers,
  ServerGuardRecord,
  syncAndMigrateGuards,
  upsertGuardAuthUser,
  verifyAdminRequest,
} from '@/lib/supabaseAdmin';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  if (!hasServiceRoleKey()) {
    return NextResponse.json({ fallbackToLegacy: true }, { status: 200 });
  }

  const auth = await verifyAdminRequest(req);
  if (auth.error || !auth.admin) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  try {
    const guardUsers = await syncAndMigrateGuards(auth.admin);
    const guards = guardUsers
      .map(authUserToGuardAccount)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return NextResponse.json({ guards });
  } catch (err: any) {
    console.error('Error listing guards:', err);
    return NextResponse.json({ error: err?.message || 'Failed to load guards' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  if (!hasServiceRoleKey()) {
    return NextResponse.json({ fallbackToLegacy: true }, { status: 200 });
  }

  const auth = await verifyAdminRequest(req);
  if (auth.error || !auth.admin) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const raw = body?.guard || body;

    if (!raw?.loginId || !raw?.name) {
      return NextResponse.json({ error: 'Guard Name and Login ID are required.' }, { status: 400 });
    }

    const cleanLogin = String(raw.loginId)
      .toLowerCase()
      .trim()
      .replace(raw.loginId.includes('@') ? /\s+/g : /[^a-z0-9_.-]/g, '');

    if (!cleanLogin) {
      return NextResponse.json({ error: 'Invalid Login ID.' }, { status: 400 });
    }

    const guardPayload: ServerGuardRecord = {
      id: String(raw.id || `GUARD-${Date.now().toString(36).toUpperCase()}`),
      loginId: cleanLogin,
      name: String(raw.name).trim(),
      password: typeof raw.password === 'string' ? raw.password.trim() : '',
      type: raw.type === 'guest' ? 'guest' : 'permanent',
      gate: typeof raw.gate === 'string' && raw.gate.trim() ? raw.gate.trim() : 'Main Gate',
      phone: typeof raw.phone === 'string' ? raw.phone.trim() : '+91 ',
      expiresAt: raw.expiresAt ?? null,
      createdAt: raw.createdAt || new Date().toISOString(),
      status: raw.status === 'suspended' ? 'suspended' : 'active',
    };

    const allUsers = await listAllAuthUsers(auth.admin);
    const { user } = await upsertGuardAuthUser(auth.admin, allUsers, guardPayload, {
      updatePin: Boolean(guardPayload.password),
    });

    // Ensure no legacy credential row remains in public.employees
    await auth.admin.from('employees').delete().eq('empId', guardPayload.id);

    return NextResponse.json({ success: true, guard: authUserToGuardAccount(user) });
  } catch (err: any) {
    console.error('Error saving guard:', err);
    return NextResponse.json({ error: err?.message || 'Failed to save guard' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  if (!hasServiceRoleKey()) {
    return NextResponse.json({ fallbackToLegacy: true }, { status: 200 });
  }

  const auth = await verifyAdminRequest(req);
  if (auth.error || !auth.admin) {
    return NextResponse.json({ error: auth.error }, { status: auth.status || 401 });
  }

  try {
    const url = new URL(req.url);
    const id = url.searchParams.get('id')?.trim();
    if (!id) {
      return NextResponse.json({ error: 'Missing guard id' }, { status: 400 });
    }

    const allUsers = await listAllAuthUsers(auth.admin);
    const target = allUsers.find(
      (u) => isGuardAuthUser(u) && u.app_metadata?.guard_id === id
    );

    if (target) {
      await auth.admin.from('user_roles').delete().eq('user_id', target.id);
      await auth.admin.auth.admin.deleteUser(target.id);
    }

    // Also remove any legacy row from employees if present
    await auth.admin.from('employees').delete().eq('empId', id);

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting guard:', err);
    return NextResponse.json({ error: err?.message || 'Failed to delete guard' }, { status: 500 });
  }
}
