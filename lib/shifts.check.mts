// Quick checks for computeDayValue. Run with:
//   npm run check:shifts
// (node --experimental-strip-types lib/shifts.check.mts — no extra packages)

import {
  computeDayValue,
  recordWorkMinutes,
  getShiftById,
  setShiftTag,
  getEmployeeShiftId,
  SHIFTS,
  MORNING_ARRIVAL_GRACE,
  KITCHEN_EVENING_ARRIVAL_GRACE,
  MIN_PRESENCE,
} from './shifts.ts';

const DATE = '2026-11-05';
const NOW = new Date('2026-12-01T12:00:00+05:30').getTime(); // a later day, so open records end at the shift end

const ts = (hhmm: string) => new Date(`${DATE}T${hhmm}:00+05:30`).getTime();
const rec = (inT: string, outT?: string) => ({ inTimestamp: ts(inT), outTimestamp: outT ? ts(outT) : undefined });

let failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ->  ${JSON.stringify(actual)}${ok ? '' : `  (expected ${JSON.stringify(expected)})`}`);
}

const A = getShiftById('A');
const B = getShiftById('B');
const C = getShiftById('C');
const D = getShiftById('D');
const E = getShiftById('E');
const F = getShiftById('F');
const G = getShiftById('G');

/** [value, askMentor] */
const day = (shift: any, records: any[]) => {
  const r = computeDayValue(shift, records, DATE, NOW);
  return [r.value, r.askMentor];
};
const flag = (v: number) => [v, true];
const ok = (v: number) => [v, false];

check('MORNING_ARRIVAL_GRACE is 15', MORNING_ARRIVAL_GRACE, 15);
check('KITCHEN_EVENING_ARRIVAL_GRACE is 5', KITCHEN_EVENING_ARRIVAL_GRACE, 5);
check('MIN_PRESENCE is 15', MIN_PRESENCE, 15);

// Shift A (9–1, 2–6)
check('A 9:00–6:00', day(A, [rec('09:00', '18:00')]), ok(1));
check('A 9:15–6:00 (arrival grace)', day(A, [rec('09:15', '18:00')]), ok(1));
check('A 9:16–6:00', day(A, [rec('09:16', '18:00')]), flag(0.5));
check('A 9:00–5:59 (no exit buffer)', day(A, [rec('09:00', '17:59')]), flag(0.5));
check('A 9:00–5:30', day(A, [rec('09:00', '17:30')]), flag(0.5));
check('A 9–1 only', day(A, [rec('09:00', '13:00')]), ok(0.5));
check('A 9:00–12:58 only', day(A, [rec('09:00', '12:58')]), flag(0));
check('A 2–6 only', day(A, [rec('14:00', '18:00')]), ok(0.5));
check('A 9–12 only', day(A, [rec('09:00', '12:00')]), flag(0));
check('A 9–11 only', day(A, [rec('09:00', '11:00')]), flag(0));
check('A 12:50–6 (10 min ignored)', day(A, [rec('12:50', '18:00')]), ok(0.5));
check('A 9–1 + 2:05–6 (no grace after lunch)', day(A, [rec('09:00', '13:00'), rec('14:05', '18:00')]), flag(0.5));
check('A 7 AM–8 PM (outside windows ignored)', day(A, [rec('07:00', '20:00')]), ok(1));
check('A duplicate records not double counted', day(A, [rec('09:00', '13:00'), rec('09:00', '13:00')]), ok(0.5));
const open = computeDayValue(A, [rec('09:00')], DATE, NOW);
check('A 9:00 IN, no OUT -> 1 + Missing OUT', [open.value, open.missingOut], [1, true]);

// Shift B (9–1, 2–5)
check('B 9–5', day(B, [rec('09:00', '17:00')]), ok(1));
check('B 9–1 + 2–4:55', day(B, [rec('09:00', '13:00'), rec('14:00', '16:55')]), flag(0.5));
check('B 9:00–4:40', day(B, [rec('09:00', '16:40')]), flag(0.5));

// Shift D (9–1, 2–6:30)
check('D 9–6:30', day(D, [rec('09:00', '18:30')]), ok(1));
check('D 9–6', day(D, [rec('09:00', '18:00')]), flag(0.5));

// Shift F (8–1, 2–5)
check('F 8–5', day(F, [rec('08:00', '17:00')]), ok(1));
check('F 8:15–5 (arrival grace)', day(F, [rec('08:15', '17:00')]), ok(1));
check('F 8:20–5', day(F, [rec('08:20', '17:00')]), flag(0.5));
check('F 8–1 only', day(F, [rec('08:00', '13:00')]), ok(0.5));

// Shift C (9–1, four-hour)
check('C 9–1', day(C, [rec('09:00', '13:00')]), ok(1));
check('C 9:15–1 (arrival grace)', day(C, [rec('09:15', '13:00')]), ok(1));
check('C 9–12:55', day(C, [rec('09:00', '12:55')]), ok(0.5));
check('C 9–12', day(C, [rec('09:00', '12:00')]), ok(0.5));
check('C 9:15–11', day(C, [rec('09:15', '11:00')]), ok(0.5));
check('C 11–1', day(C, [rec('11:00', '13:00')]), ok(0.5));
check('C 11:05–1', day(C, [rec('11:05', '13:00')]), ok(0));
check('C 9–10:30 (no flag)', day(C, [rec('09:00', '10:30')]), ok(0));

// Shift G (8–12, four-hour)
check('G 8–12', day(G, [rec('08:00', '12:00')]), ok(1));
check('G 8–10', day(G, [rec('08:00', '10:00')]), ok(0.5));
check('G 10–12', day(G, [rec('10:00', '12:00')]), ok(0.5));
check('G 8–9:30', day(G, [rec('08:00', '09:30')]), ok(0));

// Shift E (kitchen: 8–2 straight, 6–8)
check('E 8–2 + 6–8', day(E, [rec('08:00', '14:00'), rec('18:00', '20:00')]), ok(1));
check('E 8:10–2 + 6:04–8 (arrival graces)', day(E, [rec('08:10', '14:00'), rec('18:04', '20:00')]), ok(1));
check('E 8–2 + 6:12–8', day(E, [rec('08:00', '14:00'), rec('18:12', '20:00')]), flag(0.5));
check('E 8–1:55 + 6–8', day(E, [rec('08:00', '13:55'), rec('18:00', '20:00')]), flag(0.5));
check('E 8–2 only', day(E, [rec('08:00', '14:00')]), ok(0.5));
check('E 6–8 only', day(E, [rec('18:00', '20:00')]), ok(0.5));
check('E 8–12 only', day(E, [rec('08:00', '12:00')]), flag(0));

// No shift: any record = 1
const ns = computeDayValue(null, [rec('10:00', '10:30')], DATE, NOW);
check('No shift, any record -> 1', [ns.value, ns.noShift], [1, true]);
check('No records -> 0', day(A, []), ok(0));
check('Record on another India date ignored', day(A, [{ inTimestamp: ts('09:00') - 24 * 3600 * 1000, outTimestamp: ts('18:00') }]), ok(0));

// Work Hours (h:mm): time inside, minus 1–2 PM for A/B/D/F, no graces
const hm = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
const work = (shift: any, records: any[]) => hm(records.reduce((t, r) => t + (recordWorkMinutes(shift, r) ?? 0), 0));
check('Work Hours A 9:00–6:00', work(A, [rec('09:00', '18:00')]), '8:00');
check('Work Hours A 9:05–6:00', work(A, [rec('09:05', '18:00')]), '7:55');
check('Work Hours E 8–2 + 6–8', work(E, [rec('08:00', '14:00'), rec('18:00', '20:00')]), '8:00');
check('Work Hours C 9–1', work(C, [rec('09:00', '13:00')]), '4:00');
check('Work Hours no OUT -> null', recordWorkMinutes(A, rec('09:00')), null);

// Tag helpers keep other tags untouched
check('setShiftTag adds', setShiftTag('__ORG:Peepal Farm__, __EXIT_DATE:2026-01-01__', 'b'), '__ORG:Peepal Farm__, __EXIT_DATE:2026-01-01__, __SHIFT:B__');
check('setShiftTag replaces', setShiftTag('__SHIFT:A__, __ORG:Peepal Farm__', 'E'), '__ORG:Peepal Farm__, __SHIFT:E__');
check('setShiftTag removes', setShiftTag('__ORG:Peepal Farm__, __SHIFT:A__', ''), '__ORG:Peepal Farm__');
check('getEmployeeShiftId from tag', getEmployeeShiftId({ group_members: '__ORG:Peepal Farm__, __SHIFT:D__' } as any), 'D');
check('getEmployeeShiftId column wins', getEmployeeShiftId({ shift: 'C', group_members: '__SHIFT:D__' } as any), 'C');

check('Presets in order', SHIFTS.map(s => s.id), ['A', 'B', 'C', 'D', 'E', 'F', 'G']);

console.log(failed === 0 ? '\nAll shift checks passed.' : `\n${failed} shift check(s) FAILED.`);
if (failed > 0) process.exit(1);
