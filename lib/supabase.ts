import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://rcsjwdtatnqodekwqpur.supabase.co";
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "sb_publishable_oczVf9MN6xKzfYNcIy37uQ_4V0Y4mE0";

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

/**
 * Checks whether a Supabase error stems from an expired/missing JWT or RLS denial.
 */
export function isSupabaseAuthOrRlsError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const status = Number(err.status || err.statusCode || 0);
  const msg = String(err.message || err.error_description || '').toLowerCase();
  return (
    code === '42501' ||
    code === 'PGRST301' ||
    code === 'PGRST302' ||
    status === 401 ||
    status === 403 ||
    msg.includes('row-level security') ||
    msg.includes('permission denied') ||
    msg.includes('jwt')
  );
}

/**
 * Dispatches an upgrade prompt event if a legacy guard session (no Supabase JWT)
 * hits an RLS error after database policies are tightened.
 */
export function notifySessionUpgradeIfNeeded(err: any): void {
  if (typeof window === 'undefined' || !isSupabaseAuthOrRlsError(err)) return;
  window.dispatchEvent(new CustomEvent('ams_auth_upgrade_needed'));
}

export interface Employee {
  empId: string;
  name: string;
  department: string;
  phone?: string;
  createdAt: string;
  category?: string;
  document_url?: string;
  vehicle_plate?: string;
  group_members?: string;
  allow_entry_time_edit?: boolean;
  default_checkout_time?: string;
  organisation?: string;
  organization?: string;
  exit_date?: string | null;
  shift?: string | null;
}

export interface AttendanceRecord {
  recordId: string;
  empId: string;
  empName: string;
  department: string;
  date: string;
  inTime: string;
  inTimestamp: number;
  outTime?: string;
  outTimestamp?: number;
  totalHours?: string;
  status: string;
  isSynced: number;
  updatedAt: string;
  category?: string;
  driver_name?: string;
  meter_out?: number;
  meter_in?: number;
  location?: string;
}

export interface Parcel {
  id: string;
  company_name: string;
  recipient_name: string;
  order_id?: string;
  barcode?: string;
  photo_url?: string;
  received_at: string;
  status: string; // 'At Gate' | 'Picked Up'
  picked_up_by?: string;
  picked_up_at?: string;
}
