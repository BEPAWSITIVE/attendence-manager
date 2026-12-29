import { NextResponse } from 'next/server';
import {
  authUserToGuardAccount,
  createEphemeralAnonClient,
  deriveGuardInternalPassword,
  getSupabaseAdmin,
  guardLoginToEmail,
  hasServiceRoleKey,
  syncAndMigrateGuards,
  syncGuardRoleInDb,
  verifyPinMatch,
} from '@/lib/supabaseAdmin';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    if (!hasServiceRoleKey()) {
      // Allow graceful transition before SUPABASE_SERVICE_ROLE_KEY is configured in hosting env
      return NextResponse.json({ success: false, fallbackToLegacy: true }, { status: 200 });
    }

    const admin = getSupabaseAdmin()!;
    const body = await req.json().catch(() => ({}));
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!identifier || !password) {
      return NextResponse.json(
        { success: false, error: 'Please enter both Login ID and Password.' },
        { status: 400 }
      );
    }

    const cleanId = identifier.toLowerCase();
    const guardUsers = await syncAndMigrateGuards(admin);

    const matchedUser = guardUsers.find((u) => {
      const guardId = (u.app_metadata?.guard_id || '').toLowerCase();
      const loginId = (u.app_metadata?.login_id || u.user_metadata?.login_id || '').toLowerCase();
      const email = (u.email || '').toLowerCase();
      return guardId === cleanId || loginId === cleanId || email === cleanId;
    });

    if (!matchedUser) {
      return NextResponse.json(
        { success: false, error: `Invalid Login ID '${identifier}'. Check with your Admin.` },
        { status: 401 }
      );
    }

    const guard = authUserToGuardAccount(matchedUser);

    if (guard.status === 'suspended') {
      return NextResponse.json(
        { success: false, error: 'This guard account has been suspended. Please contact Admin.' },
        { status: 403 }
      );
    }

    if (guard.type === 'guest' && guard.expiresAt) {
      const expiryTime = new Date(guard.expiresAt).getTime();
      if (!Number.isNaN(expiryTime) && Date.now() > expiryTime) {
        return NextResponse.json(
          {
            success: false,
            error: `Temporary guest access expired on ${new Date(guard.expiresAt).toLocaleDateString()}. Please request Admin for a new pass.`,
          },
          { status: 403 }
        );
      }
    }

    const storedPin = String(matchedUser.app_metadata?.pin_hash || '');
    if (!verifyPinMatch(password, storedPin)) {
      return NextResponse.json(
        { success: false, error: 'Incorrect password. Please try again.' },
        { status: 401 }
      );
    }

    await syncGuardRoleInDb(admin, matchedUser.id, 'active');

    const guardEmail = matchedUser.email || guardLoginToEmail(guard.loginId);
    const internalPassword = deriveGuardInternalPassword(guardEmail);
    const anonClient = createEphemeralAnonClient();

    let signInRes = await anonClient.auth.signInWithPassword({
      email: guardEmail,
      password: internalPassword,
    });

    // If internal password was out of sync for an upgraded user, sync it once and retry
    if (signInRes.error || !signInRes.data?.session) {
      await admin.auth.admin.updateUserById(matchedUser.id, {
        password: internalPassword,
        email_confirm: true,
      });
      signInRes = await anonClient.auth.signInWithPassword({
        email: guardEmail,
        password: internalPassword,
      });
    }

    if (signInRes.error || !signInRes.data?.session) {
      return NextResponse.json(
        {
          success: false,
          error: signInRes.error?.message || 'Unable to establish authenticated guard session.',
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      guard,
      session: {
        access_token: signInRes.data.session.access_token,
        refresh_token: signInRes.data.session.refresh_token,
      },
    });
  } catch (err: any) {
    console.error('Guard auth error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Guard login failed.' },
      { status: 500 }
    );
  }
}
