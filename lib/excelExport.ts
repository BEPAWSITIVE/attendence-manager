// Read-only monthly staff attendance export to .xlsx.
// This module only SELECTs from Supabase. It never writes to Supabase,
// localdb/Dexie or localStorage. It is loaded with a dynamic import() from
// ReportsTab so neither it nor exceljs are part of the normal app bundle.

import { supabase, AttendanceRecord, Employee } from './supabase';
import { getEmployeeOrganisation } from './organisation';
import { getEmployeeExitDate } from './exitStatus';
import { convertTo24Hour } from './timeFormat';
import {
  getEmployeeShift,
  shiftDisplayName,
  computeDayValue,
  recordHasOut,
  recordWorkMinutes,
  indiaDateOf,
  indiaDayStart,
  type ShiftPreset,
  type DayValueResult,
} from './shifts';

const PAGE_SIZE = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const UNASSIGNED = 'Unassigned';
const FONT_NAME = 'Arial';

async function fetchAllPages<T>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message || 'Could not load data from the server');
    const rows = data || [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return all;
}

function isStaffCategory(category?: string | null): boolean {
  const c = (category || '').trim();
  return c === '' || c === 'Staff';
}

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Time of day in India time as a fraction of a day (Excel time value). */
function timeFraction(text?: string | null, timestamp?: unknown): number | null {
  const ts = toNumber(timestamp);
  if (ts !== null) {
    const msOfDay = (((ts + IST_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
    return msOfDay / DAY_MS;
  }
  if (text && text.trim()) {
    const t24 = convertTo24Hour(text);
    if (t24) {
      const [hh, mm] = t24.split(':').map(Number);
      if (hh >= 0 && hh < 24 && mm >= 0 && mm < 60) return (hh * 60 + mm) / (24 * 60);
    }
  }
  return null;
}

const hasOut = (r: AttendanceRecord): boolean => recordHasOut(r);

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-05" -> "5 Nov" */
function shortDate(dateStr: string): string {
  return `${Number(dateStr.slice(8, 10))} ${MONTHS_SHORT[Number(dateStr.slice(5, 7)) - 1] || ''}`.trim();
}

const MISSING_OUT_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE2E2' } };
const ASK_MENTOR_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
const MINUTES_PER_DAY = 24 * 60;

/** Work Hours of a record as a fraction of a day (Excel time), or null if not completed. */
function workFraction(shift: ShiftPreset | null, r: AttendanceRecord): number | null {
  const minutes = recordWorkMinutes(shift, r);
  return minutes === null ? null : minutes / MINUTES_PER_DAY;
}

/** "2 (5 Dec, 18 Dec)" or "0" */
function datesText(dates: Set<string>): string {
  const list = Array.from(dates).sort();
  return list.length === 0 ? '0' : `${list.length} (${list.map(shortDate).join(', ')})`;
}

function excelDate(dateStr: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || '');
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function clean(v?: string | null): string {
  return (v || '').trim();
}

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

interface ColumnDef {
  name: string;
  width: number;
  numFmt?: string;
  filterButton: boolean;
}

function addTableSheet(
  workbook: any,
  sheetName: string,
  tableName: string,
  columns: ColumnDef[],
  rows: any[][],
  startRow = 1
) {
  const ws = workbook.addWorksheet(sheetName, {
    views: [{ state: 'frozen', ySplit: startRow }],
  });

  // An Excel table needs at least one data row.
  const tableRows = rows.length > 0 ? rows : [columns.map(() => null)];

  ws.addTable({
    name: tableName,
    ref: `A${startRow}`,
    headerRow: true,
    totalsRow: false,
    style: { theme: 'TableStyleLight9', showRowStripes: true },
    columns: columns.map(c => ({ name: c.name, filterButton: c.filterButton })),
    rows: tableRows,
  });

  columns.forEach((c, i) => {
    ws.getColumn(i + 1).width = c.width;
  });

  for (let r = startRow; r <= startRow + tableRows.length; r++) {
    const row = ws.getRow(r);
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      cell.font = { name: FONT_NAME, size: 10, bold: r === startRow };
      if (r > startRow && c.numFmt) cell.numFmt = c.numFmt;
    });
  }

  return ws;
}

/** Excel-safe, unique (case-insensitive) worksheet name, at most 31 characters. */
function uniqueSheetName(raw: string, used: Set<string>): string {
  const tidy = (t: string) => t.replace(/^['\s]+|['\s]+$/g, ''); // Excel: no leading/trailing apostrophe
  const base = tidy(raw.replace(/[[\]:*?\/\\]/g, '').slice(0, 31)) || 'Employee';
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = tidy(base.slice(0, 31 - suffix.length)) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
}

/** Builds and downloads Attendance_<Month>_<Year>.xlsx for a "YYYY-MM" month. */
export async function downloadMonthlyStaffExcel(month: string): Promise<void> {
  const match = /^(\d{4})-(\d{2})$/.exec(month || '');
  if (!match) throw new Error('Please select a valid month');
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  const monthStart = `${match[1]}-${match[2]}-01`;
  const nextYear = monthNum === 12 ? year + 1 : year;
  const nextMonth = monthNum === 12 ? 1 : monthNum + 1;
  const nextMonthStart = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

  // Records are assigned to days by the India date of inTimestamp (not the
  // "date" field). Fetch with a one-day margin around the month, then filter.
  const monthStartTs = indiaDayStart(monthStart);
  const nextMonthStartTs = indiaDayStart(nextMonthStart);

  const [fetchedRecords, employees] = await Promise.all([
    fetchAllPages<AttendanceRecord>((from, to) =>
      supabase
        .from('attendance')
        .select('*')
        .gte('inTimestamp', monthStartTs - DAY_MS)
        .lt('inTimestamp', nextMonthStartTs + DAY_MS)
        .order('inTimestamp', { ascending: true })
        .order('recordId', { ascending: true })
        .range(from, to)
    ),
    fetchAllPages<Employee>((from, to) =>
      supabase
        .from('employees')
        .select('*')
        .order('empId', { ascending: true })
        .range(from, to)
    ),
  ]);

  const records: Array<{ rec: AttendanceRecord; indiaDate: string }> = [];
  for (const rec of fetchedRecords) {
    const ts = toNumber(rec?.inTimestamp);
    if (ts === null) continue;
    const indiaDate = indiaDateOf(ts);
    if (indiaDate >= monthStart && indiaDate < nextMonthStart) records.push({ rec, indiaDate });
  }

  const empMap = new Map<string, Employee>();
  employees.forEach(e => { if (e?.empId) empMap.set(e.empId, e); });

  const shiftOf = (empId: string): ShiftPreset | null => getEmployeeShift(empMap.get(empId));

  // ---- All Records ----
  type Row = {
    rec: AttendanceRecord;
    indiaDate: string;
    dayKey: string;
    date: Date | null;
    empId: string;
    name: string;
    org: string;
    dept: string;
    shift: string;
    inFrac: number | null;
    outFrac: number | null;
    work: number | null;
    status: string;
    out: boolean;
  };

  const rows: Row[] = [];
  for (const { rec, indiaDate } of records) {
    if (!rec || !rec.empId) continue;
    const emp = empMap.get(rec.empId);
    const isStaff = emp ? isStaffCategory(emp.category) : isStaffCategory(rec.category);
    if (!isStaff) continue;

    const inFrac = timeFraction(rec.inTime, rec.inTimestamp);
    const out = hasOut(rec);
    const outFrac = out ? timeFraction(rec.outTime, rec.outTimestamp) : null;
    const shift = shiftOf(rec.empId);
    rows.push({
      rec,
      indiaDate,
      dayKey: `${rec.empId}|${indiaDate}`,
      date: excelDate(indiaDate),
      empId: rec.empId,
      name: clean(emp?.name) || clean(rec.empName),
      org: getEmployeeOrganisation(emp) || UNASSIGNED,
      dept: clean(emp?.department) || clean(rec.department) || UNASSIGNED,
      shift: shiftDisplayName(shift),
      inFrac,
      outFrac,
      work: workFraction(shift, rec),
      status: clean(rec.status) || (out ? 'OUT' : 'IN'),
      out,
    });
  }

  rows.sort((a, b) =>
    a.indiaDate.localeCompare(b.indiaDate) ||
    byText(a.name, b.name) ||
    a.empId.localeCompare(b.empId) ||
    (a.inFrac ?? -1) - (b.inFrac ?? -1)
  );

  // ---- Day values (one per person per India date) ----
  const dayRecords = new Map<string, { empId: string; indiaDate: string; recs: AttendanceRecord[] }>();
  for (const r of rows) {
    let d = dayRecords.get(r.dayKey);
    if (!d) {
      d = { empId: r.empId, indiaDate: r.indiaDate, recs: [] };
      dayRecords.set(r.dayKey, d);
    }
    d.recs.push(r.rec);
  }
  const now = Date.now();
  const dayValues = new Map<string, DayValueResult>();
  dayRecords.forEach((d, key) => {
    dayValues.set(key, computeDayValue(shiftOf(d.empId), d.recs, d.indiaDate, now));
  });

  // ---- Summary ----
  type Summary = {
    empId: string;
    name: string;
    org: string;
    dept: string;
    shift: string;
    dates: Set<string>;
    fullDays: number;
    halfDays: number;
    work: number;
    askMentorDates: Set<string>;
    missingOutDates: Set<string>;
  };
  const summary = new Map<string, Summary>();
  const newSummary = (empId: string, name: string, org: string, dept: string): Summary => ({
    empId,
    name,
    org,
    dept,
    shift: shiftDisplayName(shiftOf(empId)),
    dates: new Set(),
    fullDays: 0,
    halfDays: 0,
    work: 0,
    askMentorDates: new Set(),
    missingOutDates: new Set(),
  });

  for (const emp of employees) {
    if (!emp?.empId || !isStaffCategory(emp.category)) continue;
    const exit = getEmployeeExitDate(emp);
    if (exit && exit < monthStart) continue;
    summary.set(
      emp.empId,
      newSummary(emp.empId, clean(emp.name), getEmployeeOrganisation(emp) || UNASSIGNED, clean(emp.department) || UNASSIGNED)
    );
  }

  for (const r of rows) {
    let s = summary.get(r.empId);
    if (!s) {
      s = newSummary(r.empId, r.name, r.org, r.dept);
      summary.set(r.empId, s);
    }
    if (!s.name) s.name = r.name;
    if (s.dept === UNASSIGNED && r.dept !== UNASSIGNED) s.dept = r.dept;
    if (r.work !== null) s.work += r.work;
  }

  dayRecords.forEach((d, key) => {
    const s = summary.get(d.empId);
    const dv = dayValues.get(key);
    if (!s || !dv) return;
    s.dates.add(d.indiaDate);
    if (dv.value === 1) s.fullDays++;
    else if (dv.value === 0.5) s.halfDays++;
    if (dv.askMentor) s.askMentorDates.add(d.indiaDate);
    if (dv.missingOut) s.missingOutDates.add(d.indiaDate);
  });

  const summaryList = Array.from(summary.values()).sort((a, b) =>
    byText(a.org, b.org) || byText(a.dept, b.dept) || byText(a.name, b.name)
  );

  // Day Value only on the first row of each person's day. Remark on every row.
  const seenDays = new Set<string>();
  const recordCells = rows.map(r => {
    const dv = dayValues.get(r.dayKey);
    const askMentor = !!dv?.askMentor;
    const first = !seenDays.has(r.dayKey);
    seenDays.add(r.dayKey);
    const remarks: string[] = [];
    if (askMentor) remarks.push('Ask mentor');
    if (!r.out) remarks.push('Missing OUT');
    return {
      dayValue: first ? dv?.value ?? 0 : null,
      remark: remarks.join(', '),
      askMentor,
    };
  });

  // ---- Workbook ----
  const mod: any = await import('exceljs');
  const ExcelJS = mod.default ?? mod;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Attendance Manager';
  workbook.created = new Date();

  const recordColumns: ColumnDef[] = [
    { name: 'Date', width: 12, numFmt: 'dd-mm-yyyy', filterButton: true },
    { name: 'Employee ID', width: 14, filterButton: false },
    { name: 'Name', width: 24, filterButton: true },
    { name: 'Organisation', width: 22, filterButton: true },
    { name: 'Department', width: 20, filterButton: true },
    { name: 'Shift', width: 30, filterButton: true },
    { name: 'IN Time', width: 11, numFmt: 'h:mm AM/PM', filterButton: false },
    { name: 'OUT Time', width: 11, numFmt: 'h:mm AM/PM', filterButton: false },
    { name: 'Work Hours', width: 12, numFmt: '[h]:mm', filterButton: false },
    { name: 'Status', width: 9, filterButton: false },
    { name: 'Day Value', width: 10, filterButton: false },
    { name: 'Remark', width: 24, filterButton: true },
  ];

  const recordRow = (i: number) => {
    const r = rows[i];
    return [
      r.date, r.empId, r.name, r.org, r.dept, r.shift, r.inFrac, r.outFrac, r.work, r.status,
      recordCells[i].dayValue, recordCells[i].remark,
    ];
  };

  // Rows of an "Ask mentor" day: light amber. Rows with no OUT: light red.
  const fillRecordRows = (ws: any, firstRow: number, indices: number[], colCount: number) => {
    indices.forEach((i, k) => {
      const fill = !rows[i].out ? MISSING_OUT_FILL : recordCells[i].askMentor ? ASK_MENTOR_FILL : null;
      if (!fill) return;
      const row = ws.getRow(firstRow + k);
      for (let c = 1; c <= colCount; c++) row.getCell(c).fill = fill;
    });
  };

  const allIndices = rows.map((_, i) => i);
  const recordsSheet = addTableSheet(workbook, 'All Records', 'AllRecords', recordColumns, allIndices.map(recordRow));
  fillRecordRows(recordsSheet, 2, allIndices, recordColumns.length);

  const summaryColumns: ColumnDef[] = [
    { name: 'Employee ID', width: 14, filterButton: false },
    { name: 'Name', width: 24, filterButton: false },
    { name: 'Organisation', width: 22, filterButton: true },
    { name: 'Department', width: 20, filterButton: true },
    { name: 'Shift', width: 30, filterButton: true },
    { name: 'Days Present', width: 13, filterButton: false },
    { name: 'Full Days', width: 10, filterButton: false },
    { name: 'Half Days', width: 10, filterButton: false },
    { name: 'Total Shifts', width: 12, numFmt: '0.0', filterButton: false },
    { name: 'Work Hours', width: 12, numFmt: '[h]:mm', filterButton: false },
    { name: 'Ask Mentor', width: 28, filterButton: false },
    { name: 'Missing OUT', width: 28, filterButton: false },
  ];

  const summaryRow = (s: Summary) => [
    s.empId, s.name, s.org, s.dept, s.shift, s.dates.size, s.fullDays, s.halfDays,
    s.fullDays + 0.5 * s.halfDays, s.work, datesText(s.askMentorDates), datesText(s.missingOutDates),
  ];

  const summarySheet = addTableSheet(workbook, 'Summary', 'SummaryTable', summaryColumns, summaryList.map(summaryRow));

  // Notes under the table: header row + data rows + one blank row.
  const noteRow = Math.max(summaryList.length, 1) + 3;
  const notes = [
    'Full day = both halves complete. Half day = one half complete. Ask Mentor = a half was started but not completed. 4-hour shifts: 4 hours = full day, 2 hours = half day.',
    'Total Shifts = Full Days + ½ × Half Days. Total Shifts × daily rate = pay. Work Hours do not include the 1–2 PM break.',
  ];
  notes.forEach((text, i) => {
    const noteCell = summarySheet.getRow(noteRow + i).getCell(1);
    noteCell.value = text;
    noteCell.font = { name: FONT_NAME, size: 10, italic: true, color: { argb: 'FF555555' } };
  });

  // ---- One sheet per employee (same people and order as Summary) ----
  const indicesByEmp = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const list = indicesByEmp.get(r.empId);
    if (list) list.push(i);
    else indicesByEmp.set(r.empId, [i]);
  });

  // Employee sheets drop the Shift column: it is already in the top block.
  const shiftCol = recordColumns.findIndex(c => c.name === 'Shift');
  const empColumns = recordColumns.filter((_, j) => j !== shiftCol);
  const empRecordRow = (i: number) => recordRow(i).filter((_, j) => j !== shiftCol);

  const usedNames = new Set(['summary', 'all records', 'history']);
  summaryList.forEach((s, k) => {
    const values = summaryRow(s);
    const fields = summaryColumns
      .map((c, j) => [c, values[j]] as const)
      .filter(([c]) => c.name !== 'Employee ID' && c.name !== 'Department');

    const indices = indicesByEmp.get(s.empId) || [];
    const headerRow = 4; // labels row, values row, one blank row
    const ws = addTableSheet(
      workbook,
      uniqueSheetName(s.name, usedNames),
      `Emp_${k + 1}`,
      empColumns,
      indices.map(empRecordRow),
      headerRow
    );
    fields.forEach(([c, v], j) => {
      const label = ws.getRow(1).getCell(j + 1);
      label.value = c.name;
      // Same colours as the TableStyleLight9 header: accent1 fill, white text.
      label.font = { name: FONT_NAME, size: 10, bold: true, color: { theme: 0 } };
      label.fill = { type: 'pattern', pattern: 'solid', fgColor: { theme: 4 } };
      const cell = ws.getRow(2).getCell(j + 1);
      cell.value = v;
      cell.font = { name: FONT_NAME, size: 10 };
      cell.alignment = { wrapText: true, vertical: 'top' };
      if (c.numFmt) cell.numFmt = c.numFmt;
    });
    fillRecordRows(ws, headerRow + 1, indices, empColumns.length);
  });

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });

  const monthName = new Date(Date.UTC(year, monthNum - 1, 1)).toLocaleString('en-US', {
    month: 'long',
    timeZone: 'UTC',
  });
  const fileName = `Attendance_${monthName}_${year}.xlsx`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
