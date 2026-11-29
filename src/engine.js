import * as XLSX from 'xlsx';
import ExcelJS from 'exceljs';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  DatabaseManager, ColumnConfigManager, INTERNAL_SYSTEM_COLUMNS,
  isTariffColumn, formatTariffCode, cleanNumberDisplay, sanitizeName
} from './db.js';

const DATE_CANDIDATES = [
  'تاريخ البيان', 'تاريخ التسجيل', 'تاريخ الإيصال',
  'تاريخ التصفية', 'تاريخه', 'أول ايصال', 'تاريخ'
];

function detectDateColumn(cols) {
  for (const cand of DATE_CANDIDATES) {
    const found = cols.find(c => c.replace(/_/g, ' ').includes(cand));
    if (found) return found;
  }
  return cols.find(c => c.includes('تاريخ')) || null;
}

function parseDateValue(val) {
  if (val === null || val === undefined || val === '' || val === '-') return null;
  if (typeof val === 'number') {
    const d = new Date(Date.UTC(1899, 11, 30) + val * 86400000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(val).trim();
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmy) return new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtYMD(d) {
  if (!d) return '-';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

export const ReportEngine = {
  async migrateFileObject(groupName, file) {
    const buffer = await file.arrayBuffer();
    const wb = XLSX.read(buffer, { type: 'array' });
    const sheetName = wb.SheetNames.includes('Data') ? 'Data' : wb.SheetNames[0];
    let rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '-' });
    if (!rows.length) throw new Error('الملف فارغ.');

    const rawCols = Object.keys(rows[0]).map((c, idx) => String(c).trim() || `عمود_${idx + 1}`);
    const tblName = `${sanitizeName(groupName)}__${sanitizeName(file.name.replace(/\.[^.]+$/, ''))}`;
    const allCols = [...rawCols, 'id', 'تاريخ_الترحيل_النظام'];

    const db = await DatabaseManager.getDb();
    const colDefs = allCols.map(c => `[${c}] TEXT`).join(', ');
    await db.execute(`CREATE TABLE IF NOT EXISTS [${tblName}] (${colDefs});`);

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const placeholders = allCols.map(() => '?').join(',');
    const insertSql = `INSERT INTO [${tblName}] (${allCols.map(c => `[${c}]`).join(',')}) VALUES (${placeholders});`;

    const statements = rows.map((r, i) => {
      const vals = rawCols.map(c => {
        const v = r[c];
        return isTariffColumn(c) ? formatTariffCode(v) : String(v ?? '-').trim();
      });
      vals.push(`ID_${Date.now()}_${i + 1}`, nowStr);
      return { statement: insertSql, values: vals };
    });

    for (const st of statements) { await db.run(st.statement, st.values); }
    return { migrated_rows: rows.length, table_name: tblName };
  },

  async buildGroupedData(groupName, activeGroupCols = null) {
    const cfg = await ColumnConfigManager.getGroupConfig(groupName);
    const configuredGrouping = activeGroupCols?.length ? activeGroupCols : cfg.grouping;
    const db = await DatabaseManager.getDb();
    const tables = await DatabaseManager.getMatchingTables(groupName);

    let rawRows = [];
    for (const tbl of tables) {
      let offset = 0;
      while (true) {
        const res = await db.query(`SELECT * FROM [${tbl}] LIMIT 100 OFFSET ${offset};`);
        const chunk = res.values || [];
        if (!chunk.length) break;
        rawRows.push(...chunk.filter(r => r && typeof r === "object"));
        if (chunk.length < 100) break;
        offset += 100;
      }
    }
    if (!rawRows.length) throw new Error(`لا توجد سجلات خام لتجميعها في [${groupName}].`);

    if (cfg.filter_col && cfg.filter_vals?.length) {
      const fSet = new Set(cfg.filter_vals.map(v => isTariffColumn(cfg.filter_col) ? formatTariffCode(v) : String(v).trim()));
      rawRows = rawRows.filter(r => {
        const val = isTariffColumn(cfg.filter_col) ? formatTariffCode(r[cfg.filter_col]) : String(r[cfg.filter_col] ?? '').trim();
        return fSet.has(val);
      });
      if (!rawRows.length) throw new Error('لا توجد سجلات مطابقة لمعايير الفلترة.');
    }

    const availCols = Object.keys(rawRows[0]).filter(c => !INTERNAL_SYSTEM_COLUMNS.has(c));
    let validGroupCols = configuredGrouping.filter(c => availCols.includes(c));
    if (!validGroupCols.length) validGroupCols = availCols.slice(0, 3);

    const dateCol = detectDateColumn(availCols);
    const prepared = rawRows.map(r => {
      const copy = { ...r, __dt: dateCol ? parseDateValue(r[dateCol]) : null };
      for (const c of validGroupCols) {
        copy[c] = isTariffColumn(c) ? formatTariffCode(r[c]) : String(r[c] ?? '-').trim();
      }
      return copy;
    });

    prepared.sort((a, b) => {
      for (const c of validGroupCols) {
        const cmp = String(a[c]).localeCompare(String(b[c]));
        if (cmp !== 0) return cmp;
      }
      return (a.__dt?.getTime() || 0) - (b.__dt?.getTime() || 0);
    });

    const grouped = [];
    let cur = null;
    for (const r of prepared) {
      const key = validGroupCols.map(c => r[c]).join('||');
      if (!cur || cur.__key !== key) {
        cur = { __key: key, minDt: r.__dt, maxDt: r.__dt, count: 1 };
        for (const c of validGroupCols) cur[c] = r[c];
        grouped.push(cur);
      } else {
        cur.count++;
        if (r.__dt && (!cur.minDt || r.__dt < cur.minDt)) cur.minDt = r.__dt;
        if (r.__dt && (!cur.maxDt || r.__dt > cur.maxDt)) cur.maxDt = r.__dt;
      }
    }

    const tariffCol = validGroupCols.find(isTariffColumn) || validGroupCols[0];
    const totals = {};
    for (const g of grouped) totals[g[tariffCol]] = (totals[g[tariffCol]] || 0) + g.count;

    const finalRows = grouped.map(g => {
      const obj = {};
      for (const c of validGroupCols) obj[c] = g[c];
      obj['من_تاريخ'] = fmtYMD(g.minDt);
      obj['إلى_تاريخ'] = fmtYMD(g.maxDt);
      obj['العدد_التكرار'] = g.count;
      obj['إجمالي حالات البند'] = totals[g[tariffCol]];
      return obj;
    });

    return { rows: finalRows, validGroupCols };
  },

  async generateAndSaveReport(reportTitle, groupName, groupingCols) {
    const { rows, validGroupCols } = await this.buildGroupedData(groupName, groupingCols);
    const tableName = `rpt_${Date.now()}`;
    const cols = [...validGroupCols, 'من_تاريخ', 'إلى_تاريخ', 'العدد_التكرار', 'إجمالي حالات البند'];

    const db = await DatabaseManager.getDb();
    await db.execute(`DROP TABLE IF EXISTS [${tableName}];`);
    await db.execute(`CREATE TABLE [${tableName}] (${cols.map(c => `[${c}] TEXT`).join(', ')});`);

    const placeholders = cols.map(() => '?').join(',');
    const sql = `INSERT INTO [${tableName}] (${cols.map(c => `[${c}]`).join(',')}) VALUES (${placeholders});`;
    for (const r of rows) { await db.run(sql, cols.map(c => String(r[c] ?? '-'))); }

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `INSERT OR REPLACE INTO custom_reports_registry (report_title, table_name, group_name, grouping_cols, created_at, record_count) VALUES (?, ?, ?, ?, ?, ?);`,
      [reportTitle, tableName, groupName, JSON.stringify(validGroupCols), nowStr, rows.length]
    );
    return { table_name: tableName, record_count: rows.length, grouping_cols: validGroupCols };
  },

  async fetchRawRecordsForStage(groupName, groupingCols, rowDict) {
    const db = await DatabaseManager.getDb();
    const tables = await DatabaseManager.getMatchingTables(groupName);
    const where = [];
    const params = [];

    for (const col of groupingCols) {
      const val = String(rowDict[col] ?? '').trim();
      if (val && val !== '-') {
        where.push(`TRIM(CAST([${col}] AS TEXT)) = ?`);
        params.push(isTariffColumn(col) ? formatTariffCode(val) : val);
      }
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    let matched = [];
    for (const tbl of tables) {
      try {
        const res = await db.query(`SELECT * FROM [${tbl}]${whereSql};`, params);
        if (res.values?.length) matched = matched.concat(res.values);
      } catch {}
    }

    const cfg = await ColumnConfigManager.getGroupConfig(groupName);
    const allCols = matched.length ? Object.keys(matched[0]).filter(c => !INTERNAL_SYSTEM_COLUMNS.has(c)) : [];
    const detailCols = cfg.details.filter(c => allCols.includes(c));
    const finalCols = detailCols.length ? detailCols : allCols.slice(0, 8);
    const formatted = matched.map(r => Object.fromEntries(finalCols.map(c => [c, cleanNumberDisplay(r[c], c)])));
    return { columns: finalCols, rows: formatted };
  },

  async exportExcel(title, headers, rowsList, filePrefix = 'Pivot') {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Report', { views: [{ rightToLeft: true }] });

    ws.mergeCells(1, 1, 1, headers.length);
    const titleCell = ws.getCell(1, 1);
    titleCell.value = title;
    titleCell.font = { name: 'Arial', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'center' };
    ws.getRow(1).height = 30;

    const headerRow = ws.addRow(headers);
    headerRow.eachCell(c => {
      c.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
      c.alignment = { horizontal: 'center', vertical: 'center' };
    });

    for (const r of rowsList) {
      const row = ws.addRow(headers.map(h => cleanNumberDisplay(r[h], h)));
      row.eachCell((c, idx) => {
        if (isTariffColumn(headers[idx - 1])) c.numFmt = '@';
        c.alignment = { horizontal: 'center', vertical: 'center' };
      });
    }

    const buf = await wb.xlsx.writeBuffer();
    const base64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
    const fileName = `${filePrefix}_${sanitizeName(title).slice(0, 25)}_${Date.now()}.xlsx`;

    const saved = await Filesystem.writeFile({
      path: fileName,
      data: base64,
      directory: Directory.Documents
    });

    await Share.share({ title, url: saved.uri, dialogTitle: 'مشاركة أو فتح ملف الإكسل' });
    return { file_path: saved.uri };
  }
};
