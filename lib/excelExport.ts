// Read-only monthly staff attendance export to .xlsx.
// This module only SELECTs from Supabase. It never writes to Supabase,
// localdb/Dexie or localStorage. It is loaded with a dynamic import() from
// ReportsTab so neither it nor exceljs are part of the normal app bundle.

import { supabase, AttendanceRecord, Employee } from './supabase';
import { getEmployeeOrganisation } from './organisation';
import { getEmployeeExitDate } from './exitStatus';
import { convertTo24Hour } from './timeFormat';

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

function hasOut(r: AttendanceRecord): boolean {
  if (toNumber(r.outTimestamp) !== null) return true;
  const t = (r.outTime || '').trim();
  return t !== '' && t !== '--:--';
}

/** Session duration as a fraction of a day, or null if not completed. */
function durationFraction(r: AttendanceRecord, inFrac: number | null, outFrac: number | null): number | null {
  if (!hasOut(r)) return null;
  const inTs = toNumber(r.inTimestamp);
  const outTs = toNumber(r.outTimestamp);
  let d: number | null = null;
  if (inTs !== null && outTs !== null) {
    d = (outTs - inTs) / DAY_MS;
  } else if (inFrac !== null && outFrac !== null) {
    d = outFrac - inFrac;
    if (d < 0) d += 1; // OUT after midnight (night shift)
  }
  return d !== null && d > 0 ? d : null;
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
  rows: any[][]
) {
  const ws = workbook.addWorksheet(sheetName, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  // An Excel table needs at least one data row.
  const tableRows = rows.length > 0 ? rows : [columns.map(() => null)];

  ws.addTable({
    name: tableName,
    ref: 'A1',
    headerRow: true,
    totalsRow: false,
    style: { theme: 'TableStyleLight9', showRowStripes: true },
    columns: columns.map(c => ({ name: c.name, filterButton: c.filterButton })),
    rows: tableRows,
  });

  columns.forEach((c, i) => {
    ws.getColumn(i + 1).width = c.width;
  });

  for (let r = 1; r <= tableRows.length + 1; r++) {
    const row = ws.getRow(r);
    columns.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      cell.font = { name: FONT_NAME, size: 10, bold: r === 1 };
      if (r > 1 && c.numFmt) cell.numFmt = c.numFmt;
    });
  }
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

  const [records, employees] = await Promise.all([
    fetchAllPages<AttendanceRecord>((from, to) =>
      supabase
        .from('attendance')
        .select('*')
        .gte('date', monthStart)
        .lt('date', nextMonthStart)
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

  const empMap = new Map<string, Employee>();
  employees.forEach(e => { if (e?.empId) empMap.set(e.empId, e); });

  // ---- All Records ----
  type Row = {
    rec: AttendanceRecord;
    date: Date | null;
    empId: string;
    name: string;
    org: string;
    dept: string;
    inFrac: number | null;
    outFrac: number | null;
    duration: number | null;
    status: string;
    out: boolean;
  };

  const rows: Row[] = [];
  for (const rec of records) {
    if (!rec || !rec.empId) continue;
    const emp = empMap.get(rec.empId);
    const isStaff = emp ? isStaffCategory(emp.category) : isStaffCategory(rec.category);
    if (!isStaff) continue;

    const inFrac = timeFraction(rec.inTime, rec.inTimestamp);
    const out = hasOut(rec);
    const outFrac = out ? timeFraction(rec.outTime, rec.outTimestamp) : null;
    rows.push({
      rec,
      date: excelDate(rec.date),
      empId: rec.empId,
      name: clean(emp?.name) || clean(rec.empName),
      org: getEmployeeOrganisation(emp) || UNASSIGNED,
      dept: clean(emp?.department) || clean(rec.department) || UNASSIGNED,
      inFrac,
      outFrac,
      duration: durationFraction(rec, inFrac, outFrac),
      status: clean(rec.status) || (out ? 'OUT' : 'IN'),
      out,
    });
  }

  rows.sort((a, b) =>
    (a.rec.date || '').localeCompare(b.rec.date || '') ||
    byText(a.name, b.name) ||
    (a.inFrac ?? -1) - (b.inFrac ?? -1)
  );

  // ---- Summary ----
  type Summary = {
    empId: string;
    name: string;
    org: string;
    dept: string;
    dates: Set<string>;
    total: number;
    missingOut: number;
  };
  const summary = new Map<string, Summary>();

  for (const emp of employees) {
    if (!emp?.empId || !isStaffCategory(emp.category)) continue;
    const exit = getEmployeeExitDate(emp);
    if (exit && exit < monthStart) continue;
    summary.set(emp.empId, {
      empId: emp.empId,
      name: clean(emp.name),
      org: getEmployeeOrganisation(emp) || UNASSIGNED,
      dept: clean(emp.department) || UNASSIGNED,
      dates: new Set(),
      total: 0,
      missingOut: 0,
    });
  }

  for (const r of rows) {
    let s = summary.get(r.empId);
    if (!s) {
      s = { empId: r.empId, name: r.name, org: r.org, dept: r.dept, dates: new Set(), total: 0, missingOut: 0 };
      summary.set(r.empId, s);
    }
    if (!s.name) s.name = r.name;
    if (s.dept === UNASSIGNED && r.dept !== UNASSIGNED) s.dept = r.dept;
    if (r.rec.date) s.dates.add(r.rec.date);
    if (r.duration !== null) s.total += r.duration;
    if (!r.out) s.missingOut += 1;
  }

  const summaryList = Array.from(summary.values()).sort((a, b) =>
    byText(a.org, b.org) || byText(a.dept, b.dept) || byText(a.name, b.name)
  );

  // ---- Workbook ----
  const mod: any = await import('exceljs');
  const ExcelJS = mod.default ?? mod;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Attendance Manager';
  workbook.created = new Date();

  addTableSheet(
    workbook,
    'All Records',
    'AllRecords',
    [
      { name: 'Date', width: 12, numFmt: 'dd-mm-yyyy', filterButton: false },
      { name: 'Employee ID', width: 14, filterButton: false },
      { name: 'Name', width: 24, filterButton: false },
      { name: 'Organisation', width: 22, filterButton: true },
      { name: 'Department', width: 20, filterButton: true },
      { name: 'IN Time', width: 11, numFmt: 'h:mm AM/PM', filterButton: false },
      { name: 'OUT Time', width: 11, numFmt: 'h:mm AM/PM', filterButton: false },
      { name: 'Total Hours', width: 12, numFmt: '[h]:mm', filterButton: false },
      { name: 'Status', width: 9, filterButton: false },
    ],
    rows.map(r => [r.date, r.empId, r.name, r.org, r.dept, r.inFrac, r.outFrac, r.duration, r.status])
  );

  addTableSheet(
    workbook,
    'Summary',
    'SummaryTable',
    [
      { name: 'Employee ID', width: 14, filterButton: false },
      { name: 'Name', width: 24, filterButton: false },
      { name: 'Organisation', width: 22, filterButton: true },
      { name: 'Department', width: 20, filterButton: true },
      { name: 'Days Present', width: 14, filterButton: true },
      { name: 'Total Hours', width: 12, numFmt: '[h]:mm', filterButton: false },
      { name: 'Days With Missing OUT', width: 22, filterButton: false },
    ],
    summaryList.map(s => [s.empId, s.name, s.org, s.dept, s.dates.size, s.total, s.missingOut])
  );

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
