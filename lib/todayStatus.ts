import type { AttendanceRecord, Employee } from './supabase';
import { getEmployeeExitDate, isEmployeeExited } from './exitStatus';
import { formatTimeForDisplay } from './timeFormat';

const INDIA_TZ = 'Asia/Kolkata';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Today's date in India as YYYY-MM-DD. */
export function getIndiaDateString(now: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD
  return now.toLocaleDateString('en-CA', { timeZone: INDIA_TZ });
}

/**
 * Start (inclusive) and end (exclusive) timestamps in ms of TODAY in India time
 * (00:00 to 24:00 IST). India has no daylight saving, so a day is always 24h.
 */
export function getIndiaDayRange(now: Date = new Date()): { start: number; end: number } {
  const start = new Date(`${getIndiaDateString(now)}T00:00:00+05:30`).getTime();
  return { start, end: start + DAY_MS };
}

/** Short India date label, e.g. "Mon, 30 Nov". */
export function formatIndiaShortDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: INDIA_TZ,
  }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)?.value || '';
  return `${get('weekday')}, ${get('day')} ${get('month')}`;
}

/** Keep only records whose inTimestamp falls inside today's India day. */
export function filterTodayRecords<T extends { inTimestamp?: number | null }>(
  records: T[],
  range: { start: number; end: number } = getIndiaDayRange()
): T[] {
  return records.filter(r => {
    const ts = Number(r?.inTimestamp);
    return Number.isFinite(ts) && ts >= range.start && ts < range.end;
  });
}

export interface TodayStaffPerson {
  empId: string;
  name: string;
  department: string;
  employee?: Employee;
  /** Present people only: latest record of today. */
  latestRecord?: AttendanceRecord;
  status?: 'IN' | 'OUT';
  inTime?: string;
  /** null while the person is still inside. */
  outTime?: string | null;
}

export interface TodayStaffStatus {
  present: TodayStaffPerson[];
  inside: TodayStaffPerson[];
  goneOut: TodayStaffPerson[];
  notCame: TodayStaffPerson[];
}

export type TodayStaffGroup = keyof TodayStaffStatus;

function isStaffRecord(r: AttendanceRecord): boolean {
  return (r.category || 'Staff') === 'Staff';
}

function isActiveStaffEmployee(emp: Employee, todayStr: string): boolean {
  if (!emp?.empId) return false;
  const cat = (emp.category || '').trim();
  if (cat === 'Guard' || cat === 'GuestGuard') return false;
  if (cat && cat !== 'Staff') return false;
  if (isEmployeeExited(emp)) {
    const exitDate = (getEmployeeExitDate(emp) || '').slice(0, 10);
    // Exited only once the exit date is today or earlier.
    if (!exitDate || exitDate <= todayStr) return false;
  }
  return true;
}

const byName = (a: TodayStaffPerson, b: TodayStaffPerson) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

/**
 * Today's staff status, counting PEOPLE (grouped by empId), not scans.
 * Only Staff records whose inTimestamp is inside today's India day are used.
 */
export function computeTodayStaffStatus(
  records: AttendanceRecord[],
  employees: Employee[],
  now: Date = new Date()
): TodayStaffStatus {
  const range = getIndiaDayRange(now);
  const todayStr = getIndiaDateString(now);

  const empById = new Map<string, Employee>();
  for (const e of employees || []) {
    if (e?.empId && !empById.has(e.empId)) empById.set(e.empId, e);
  }

  // Latest staff record of today per person
  const latestById = new Map<string, AttendanceRecord>();
  for (const r of filterTodayRecords(records || [], range)) {
    if (!r?.empId || !isStaffRecord(r)) continue;
    const prev = latestById.get(r.empId);
    if (!prev || (Number(r.inTimestamp) || 0) > (Number(prev.inTimestamp) || 0)) {
      latestById.set(r.empId, r);
    }
  }

  const present: TodayStaffPerson[] = [];
  latestById.forEach((rec, empId) => {
    const emp = empById.get(empId);
    const hasOut = !!(rec.outTime && rec.outTime.trim()) || rec.outTimestamp != null;
    present.push({
      empId,
      name: emp?.name || rec.empName || empId,
      department: emp?.department || rec.department || '',
      employee: emp,
      latestRecord: rec,
      status: rec.status === 'IN' ? 'IN' : 'OUT',
      inTime: formatTimeForDisplay(rec.inTime, rec.inTimestamp),
      outTime: hasOut ? formatTimeForDisplay(rec.outTime, rec.outTimestamp) : null,
    });
  });
  present.sort(byName);

  const inside = present.filter(p => p.latestRecord?.status === 'IN');
  const goneOut = present.filter(p => p.latestRecord?.status === 'OUT');

  const notCame: TodayStaffPerson[] = [];
  empById.forEach(emp => {
    if (!isActiveStaffEmployee(emp, todayStr)) return;
    if (latestById.has(emp.empId)) return;
    notCame.push({
      empId: emp.empId,
      name: emp.name || emp.empId,
      department: emp.department || '',
      employee: emp,
    });
  });
  notCame.sort(byName);

  return { present, inside, goneOut, notCame };
}
