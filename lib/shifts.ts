// Shift presets and the "Day Value" calculation.
//
// Every time is India time (Asia/Kolkata). Day value is only 1, 0.5 or 0.
//
// TWO-HALF shifts (A, B, D, F and kitchen E): each half is worth 0.5.
//   worked = full length of the half          -> COMPLETE   -> 0.5
//   MIN_PRESENCE <= worked < full length      -> INCOMPLETE -> 0, flag "Ask mentor"
//   worked < MIN_PRESENCE                     -> did not come in that half -> 0
// FOUR-HOUR shifts (C, G): minutes inside the whole window
//   4 h -> 1, at least 2 h -> 0.5, otherwise 0 (never "Ask mentor").
//
// Arrival graces are applied to IN times first, then whole minutes inside the
// windows are counted. Overlapping records are counted once; time outside the
// windows never counts. There is no exit buffer and no grace after lunch.
//
// Keep this file free of runtime imports so it can also be run directly by
// node (see lib/shifts.check.mts).

import type { AttendanceRecord, Employee } from './supabase';

export interface ShiftPart {
  name: string;
  /** "HH:MM", 24 hour, India time */
  start: string;
  /** "HH:MM", 24 hour, India time */
  end: string;
}

export type ShiftKind = 'halves' | 'fourHour';

export interface ShiftPreset {
  id: string;
  label: string;
  /** 'halves': two parts worth 0.5 each. 'fourHour': one 4-hour part. */
  kind: ShiftKind;
  parts: ShiftPart[];
  /** Shift has the 1–2 PM lunch break (taken out of Work Hours). */
  lunchBreak: boolean;
}

/** Add new shifts here. Ids are stored on the employee, so never change an existing id. */
export const SHIFTS: ShiftPreset[] = [
  {
    id: 'A',
    label: '9:00 AM – 6:00 PM',
    kind: 'halves',
    lunchBreak: true,
    parts: [
      { name: 'Morning', start: '09:00', end: '13:00' },
      { name: 'Afternoon', start: '14:00', end: '18:00' },
    ],
  },
  {
    id: 'B',
    label: '9:00 AM – 5:00 PM',
    kind: 'halves',
    lunchBreak: true,
    parts: [
      { name: 'Morning', start: '09:00', end: '13:00' },
      { name: 'Afternoon', start: '14:00', end: '17:00' },
    ],
  },
  {
    id: 'C',
    label: '9:00 AM – 1:00 PM',
    kind: 'fourHour',
    lunchBreak: false,
    parts: [{ name: 'Day', start: '09:00', end: '13:00' }],
  },
  {
    id: 'D',
    label: '9:00 AM – 6:30 PM',
    kind: 'halves',
    lunchBreak: true,
    parts: [
      { name: 'Morning', start: '09:00', end: '13:00' },
      { name: 'Afternoon', start: '14:00', end: '18:30' },
    ],
  },
  {
    id: 'E',
    label: 'Kitchen 8:00 AM – 2:00 PM + 6:00 PM – 8:00 PM',
    kind: 'halves',
    lunchBreak: false,
    parts: [
      { name: 'Morning', start: '08:00', end: '14:00' },
      { name: 'Evening', start: '18:00', end: '20:00' },
    ],
  },
  {
    id: 'F',
    label: '8:00 AM – 5:00 PM',
    kind: 'halves',
    lunchBreak: true,
    parts: [
      { name: 'Morning', start: '08:00', end: '13:00' },
      { name: 'Afternoon', start: '14:00', end: '17:00' },
    ],
  },
  {
    id: 'G',
    label: '8:00 AM – 12:00 PM',
    kind: 'fourHour',
    lunchBreak: false,
    parts: [{ name: 'Day', start: '08:00', end: '12:00' }],
  },
];

// ---- Buffers (minutes). Change here only. ----

/** IN between the shift's first start time and start + this is treated as IN at the start time. */
export const MORNING_ARRIVAL_GRACE = 15;
/** Kitchen (E) only: IN between 18:00 and 18:00 + this is treated as IN at 18:00. */
export const KITCHEN_EVENING_ARRIVAL_GRACE = 5;
/** Less than this inside a half counts as "did not come" in that half (no flag). */
export const MIN_PRESENCE = 15;
/** Lunch break taken out of Work Hours for shifts with lunchBreak (A, B, D, F). */
export const LUNCH_BREAK = { start: '13:00', end: '14:00' };

const KITCHEN_SHIFT_ID = 'E';
const KITCHEN_EVENING_START = '18:00';

export const NO_SHIFT_LABEL = 'No shift set';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * MINUTE_MS;
const SHIFT_TAG_RE = /__SHIFT:([^_\n,]+)__/;
const SHIFT_TAG_RE_GLOBAL = /__SHIFT:[^_\n,]+__/g;

export function getShiftById(id: string | null | undefined): ShiftPreset | null {
  if (!id) return null;
  const key = String(id).trim().toUpperCase();
  return SHIFTS.find(s => s.id === key) || null;
}

/** e.g. "A · 9:00 AM – 6:00 PM" (used in dropdowns, profile and Excel). */
export function shiftDisplayName(shift: ShiftPreset | null | undefined): string {
  return shift ? `${shift.id} · ${shift.label}` : NO_SHIFT_LABEL;
}

/**
 * Shift id stored on an employee. Checks the direct column (shift) first,
 * then the fallback tag (__SHIFT:<id>__) in group_members.
 */
export function getEmployeeShiftId(emp: Employee | null | undefined): string | null {
  if (!emp) return null;
  if (emp.shift && typeof emp.shift === 'string' && emp.shift.trim()) {
    return emp.shift.trim();
  }
  if (typeof emp.group_members === 'string') {
    const match = emp.group_members.match(SHIFT_TAG_RE);
    if (match && match[1]) return match[1].trim();
  }
  return null;
}

/** The employee's shift preset, or null when none is set (or the id is unknown). */
export function getEmployeeShift(emp: Employee | null | undefined): ShiftPreset | null {
  return getShiftById(getEmployeeShiftId(emp));
}

/**
 * Returns group_members with the shift tag set to shiftId (or removed when
 * shiftId is empty). Every other entry/tag is kept as it is.
 */
export function setShiftTag(groupMembers: string | null | undefined, shiftId: string | null | undefined): string | undefined {
  const entries = (groupMembers || '')
    .split(',')
    .map(e => e.replace(SHIFT_TAG_RE_GLOBAL, '').trim())
    .filter(e => e !== '');
  if (shiftId && getShiftById(shiftId)) entries.push(`__SHIFT:${getShiftById(shiftId)!.id}__`);
  return entries.length > 0 ? entries.join(', ') : undefined;
}

/** True when the employee object came from a table that has a "shift" column. */
export function hasShiftColumn(emp: object | null | undefined): boolean {
  return !!emp && Object.prototype.hasOwnProperty.call(emp, 'shift');
}

// ---------------------------------------------------------------------------
// Day value
// ---------------------------------------------------------------------------

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function validTs(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "YYYY-MM-DD" India date of a timestamp in ms. */
export function indiaDateOf(ts: number): string {
  return new Date(ts + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Start of an India date (00:00 IST) in ms. */
export function indiaDayStart(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00+05:30`).getTime();
}

/** Parses "6:00 PM" / "18:00" into minutes after midnight, or null. */
function parseTimeText(text: string): number | null {
  const m = text.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

type DayRecord = Pick<AttendanceRecord, 'inTimestamp'> & Partial<Pick<AttendanceRecord, 'outTimestamp' | 'outTime'>>;

/** A record has an OUT when it has an OUT timestamp or an OUT time text. */
export function recordHasOut(r: DayRecord): boolean {
  if (validTs(r.outTimestamp) !== null) return true;
  const t = (r.outTime || '').trim();
  return t !== '' && t !== '--:--';
}

/** OUT timestamp of a record, using the OUT time text when there is no timestamp. */
function outTimestampOf(r: DayRecord, inTs: number): number | null {
  const ts = validTs(r.outTimestamp);
  if (ts !== null) return ts;
  const t = (r.outTime || '').trim();
  if (!t || t === '--:--') return null;
  const mins = parseTimeText(t);
  if (mins === null) return null;
  let out = indiaDayStart(indiaDateOf(inTs)) + mins * MINUTE_MS;
  if (out < inTs) out += DAY_MS; // OUT after midnight
  return out;
}


export interface DayValueResult {
  /** 1, 0.5 or 0 */
  value: number;
  /** Number of records found on this India date. */
  recordCount: number;
  /** Minutes inside the shift windows after arrival graces (0 when no shift is set). */
  workedMinutes: number;
  /** At least one record that day has no OUT. */
  missingOut: boolean;
  /** A half was started (at least MIN_PRESENCE) but not completed. Two-half shifts only. */
  askMentor: boolean;
  /** Staff member has no shift: any record = 1. */
  noShift: boolean;
}

/** IN minute after the arrival graces of this shift. */
function graceIn(shift: ShiftPreset, inMin: number): number {
  const firstStart = Math.min(...shift.parts.map(p => toMinutes(p.start)));
  if (inMin >= firstStart && inMin <= firstStart + MORNING_ARRIVAL_GRACE) return firstStart;
  if (shift.id === KITCHEN_SHIFT_ID) {
    const evening = toMinutes(KITCHEN_EVENING_START);
    if (inMin >= evening && inMin <= evening + KITCHEN_EVENING_ARRIVAL_GRACE) return evening;
  }
  return inMin;
}

function overlapMinutes(merged: Array<[number, number]>, start: number, end: number): number {
  let total = 0;
  for (const [a, b] of merged) {
    const o = Math.min(b, end) - Math.max(a, start);
    if (o > 0) total += o;
  }
  return total;
}

/**
 * Day value of one staff member on one India date ("YYYY-MM-DD").
 * Uses only records whose inTimestamp falls on that India date.
 */
export function computeDayValue(
  shift: ShiftPreset | null | undefined,
  records: DayRecord[],
  indiaDate: string,
  now: number = Date.now()
): DayValueResult {
  const dayStart = indiaDayStart(indiaDate);
  const dayEnd = dayStart + DAY_MS;
  const dayRecords = records.filter(r => {
    const ts = validTs(r?.inTimestamp);
    return ts !== null && ts >= dayStart && ts < dayEnd;
  });

  const missingOut = dayRecords.some(r => !recordHasOut(r));
  const base = { recordCount: dayRecords.length, missingOut, noShift: !shift };

  if (dayRecords.length === 0) return { ...base, value: 0, workedMinutes: 0, askMentor: false };
  if (!shift) return { ...base, value: 1, workedMinutes: 0, askMentor: false };

  const shiftEnd = Math.max(...shift.parts.map(p => toMinutes(p.end)));
  const openEndTs = now >= dayStart && now < dayEnd ? now : dayStart + shiftEnd * MINUTE_MS;

  // Time inside, in whole minutes after 00:00 IST of that day (graces applied to IN).
  const intervals: Array<[number, number]> = [];
  for (const r of dayRecords) {
    const inTs = validTs(r.inTimestamp)!;
    const outTs = recordHasOut(r) ? outTimestampOf(r, inTs) : openEndTs;
    if (outTs === null) continue;
    const a = graceIn(shift, Math.floor((inTs - dayStart) / MINUTE_MS));
    const b = Math.floor((outTs - dayStart) / MINUTE_MS);
    if (b > a) intervals.push([a, b]);
  }

  // Merge overlapping records so the same minute is never counted twice.
  intervals.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }

  let value = 0;
  let askMentor = false;
  let workedTotal = 0;

  if (shift.kind === 'fourHour') {
    let length = 0;
    for (const p of shift.parts) {
      const ps = toMinutes(p.start);
      const pe = toMinutes(p.end);
      length += pe - ps;
      workedTotal += overlapMinutes(merged, ps, pe);
    }
    if (workedTotal >= length) value = 1;
    else if (workedTotal >= length / 2) value = 0.5;
  } else {
    for (const p of shift.parts) {
      const ps = toMinutes(p.start);
      const pe = toMinutes(p.end);
      const worked = overlapMinutes(merged, ps, pe);
      workedTotal += worked;
      if (worked >= pe - ps) value += 0.5;
      else if (worked >= MIN_PRESENCE) askMentor = true;
    }
  }

  return { ...base, value, workedMinutes: workedTotal, askMentor };
}

/**
 * Work Hours of one record in whole minutes: time inside, minus the 1–2 PM
 * lunch break for shifts with lunchBreak (A, B, D, F). No graces.
 * Null when the record has no OUT.
 */
export function recordWorkMinutes(shift: ShiftPreset | null | undefined, r: DayRecord): number | null {
  const inTs = validTs(r?.inTimestamp);
  if (inTs === null || !recordHasOut(r)) return null;
  const outTs = outTimestampOf(r, inTs);
  if (outTs === null || outTs <= inTs) return null;
  const dayStart = indiaDayStart(indiaDateOf(inTs));
  const a = Math.floor((inTs - dayStart) / MINUTE_MS);
  const b = Math.floor((outTs - dayStart) / MINUTE_MS);
  let minutes = b - a;
  if (shift?.lunchBreak) {
    const ls = toMinutes(LUNCH_BREAK.start);
    const le = toMinutes(LUNCH_BREAK.end);
    minutes -= Math.max(0, Math.min(b, le) - Math.max(a, ls));
  }
  return Math.max(0, minutes);
}
