
cat << 'EOF' > src/db.js
import { CapacitorSQLite, SQLiteConnection } from '@capacitor-community/sqlite';

const sqlite = new SQLiteConnection(CapacitorSQLite);
let dbInstance = null;

export const INTERNAL_SYSTEM_COLUMNS = new Set(['id', 'تاريخ_الترحيل_النظام']);
export const FALLBACK_SCHEMA_COLUMNS = [
  'البند التعريفي', 'الفئة', 'المنشأ', 'رقم البيان',
  'تاريخ البيان', 'الشركة', 'القيمة الجمركية'
];

export function isTariffColumn(colName) {
  if (!colName) return false;
  const s = String(colName).trim();
  return s === 'البند التعريفي' || s.includes('البند التعريفي');
}

export function formatTariffCode(val) {
  if (val === null || val === undefined) return '-';
  let s = String(val).trim();
  if (!s || ['nan', 'none', '-'].includes(s.toLowerCase())) return '-';
  s = s.replace(/\.0+$/, '');
  const digits = s.replace(/\D/g, '');
  return digits ? digits.padStart(8, '0') : '-';
}

export function cleanNumberDisplay(val, colName = null) {
  if (isTariffColumn(colName)) return formatTariffCode(val);
  if (val === null || val === undefined) return '-';
  const s = String(val).trim();
  if (!s || ['nan', 'none'].includes(s.toLowerCase())) return '-';
  if (s.length > 1 && s.startsWith('0') && /^\d+$/.test(s)) return s;
  const num = Number(s);
  if (!Number.isNaN(num) && Number.isInteger(num) && s !== '') return String(num);
  return s;
}

export function sanitizeName(name) {
  return String(name).replace(/[^a-zA-Z0-9\u0600-\u06FF]/g, '_');
}

export const DatabaseManager = {
  async getDb() {
    if (dbInstance) return dbInstance;
    const ret = await sqlite.checkConnectionsConsistency();
    const isConn = (await sqlite.isConnection('dynamic_report', false)).result;
    dbInstance = (ret.result && isConn)
      ? await sqlite.retrieveConnection('dynamic_report', false)
      : await sqlite.createConnection('dynamic_report', false, 'no-encryption', 1, false);
    await dbInstance.open();
    await this.ensureSystemTables(dbInstance);
    return dbInstance;
  },

  async ensureSystemTables(db) {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS system_groups (
        group_name TEXT PRIMARY KEY,
        is_locked INTEGER DEFAULT 0
      );
      INSERT OR IGNORE INTO system_groups (group_name, is_locked) VALUES ('المجموعة الأولى', 0);
      INSERT OR IGNORE INTO system_groups (group_name, is_locked) VALUES ('المجموعة الثانية', 0);
      CREATE TABLE IF NOT EXISTS custom_reports_registry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_title TEXT,
        table_name TEXT UNIQUE,
        group_name TEXT,
        grouping_cols TEXT,
        created_at TEXT,
        record_count INTEGER
      );
    `);
  },

  async getMatchingTables(groupName) {
    const db = await this.getDb();
    const prefix = sanitizeName(groupName);
    const res = await db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('system_groups','custom_reports_registry');"
    );
    return (res.values || [])
      .map(r => r.name)
      .filter(n => n.startsWith(prefix + '__') || n === prefix);
  },

  async getGroupSchemaColumns(groupName) {
    const tables = await this.getMatchingTables(groupName);
    if (!tables.length) return [...FALLBACK_SCHEMA_COLUMNS];
    const db = await this.getDb();
    const res = await db.query(`PRAGMA table_info([${tables[0]}]);`);
    const cols = (res.values || [])
      .map(c => String(c.name).trim())
      .filter(c => !INTERNAL_SYSTEM_COLUMNS.has(c));
    return cols.length ? cols : [...FALLBACK_SCHEMA_COLUMNS];
  },

  async getDistinctColumnValues(groupName, colName) {
    const db = await this.getDb();
    const tables = await this.getMatchingTables(groupName);
    const set = new Set();
    for (const tbl of tables) {
      try {
        const res = await db.query(
          `SELECT DISTINCT [${colName}] as val FROM [${tbl}] WHERE [${colName}] IS NOT NULL AND TRIM(CAST([${colName}] AS TEXT)) != '';`
        );
        for (const r of (res.values || [])) {
          let v = String(r.val).trim();
          if (isTariffColumn(colName)) v = formatTariffCode(v);
          if (v) set.add(v);
        }
      } catch {}
    }
    return Array.from(set).sort();
  },

  async getSystemKpis() {
    const db = await this.getDb();
    const groupsRes = await db.query("SELECT group_name, is_locked FROM system_groups ORDER BY group_name;");
    const allGroups = groupsRes.values || [];

    const rawTablesRes = await db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('system_groups','custom_reports_registry') AND name NOT LIKE 'rpt_%';"
    );
    const tableCounts = {};
    let totalRecords = 0;
    for (const t of (rawTablesRes.values || [])) {
      const cRes = await db.query(`SELECT COUNT(*) as cnt FROM [${t.name}];`);
      const cnt = cRes.values?.[0]?.cnt || 0;
      tableCounts[t.name] = cnt;
      totalRecords += cnt;
    }

    const groupsSummary = [];
    for (const g of allGroups) {
      const mTables = await this.getMatchingTables(g.group_name);
      const gCnt = mTables.reduce((sum, t) => sum + (tableCounts[t] || 0), 0);
      groupsSummary.push({
        group_name: g.group_name,
        is_locked: Number(g.is_locked),
        records_count: gCnt
      });
    }

    const repRes = await db.query("SELECT COUNT(*) as cnt FROM custom_reports_registry;");
    return {
      total_records: totalRecords,
      groups_count: allGroups.length,
      reports_count: repRes.values?.[0]?.cnt || 0,
      groups_summary: groupsSummary
    };
  },

  async renameGroup(oldName, newName) {
    oldName = String(oldName).trim();
    newName = String(newName).trim();
    if (!oldName || !newName) throw new Error('يرجى إدخال اسم صحيح للمجموعة.');
    if (oldName === newName) return;

    const db = await this.getDb();
    const exists = await db.query('SELECT group_name FROM system_groups WHERE group_name = ?;', [newName]);
    if (exists.values?.length) throw new Error('الاسم الجديد موجود مسبقاً!');

    await db.run('UPDATE system_groups SET group_name = ? WHERE group_name = ?;', [newName, oldName]);
    await db.run('UPDATE custom_reports_registry SET group_name = ? WHERE group_name = ?;', [newName, oldName]);

    const oldPrefix = sanitizeName(oldName);
    const newPrefix = sanitizeName(newName);
    const tbls = await this.getMatchingTables(oldName);
    for (const t of tbls) {
      const newT = t === oldPrefix ? newPrefix : newPrefix + t.slice(oldPrefix.length);
      await db.execute(`ALTER TABLE [${t}] RENAME TO [${newT}];`);
    }

    const cfg = ColumnConfigManager.loadSettings();
    if (cfg[oldName]) {
      cfg[newName] = cfg[oldName];
      delete cfg[oldName];
      ColumnConfigManager.saveSettings(cfg);
    }
  },

  async toggleGroupLock(groupName) {
    const db = await this.getDb();
    const res = await db.query('SELECT is_locked FROM system_groups WHERE group_name = ?;', [groupName]);
    if (!res.values?.length) throw new Error('المجموعة غير موجودة.');
    const next = Number(res.values[0].is_locked) === 1 ? 0 : 1;
    await db.run('UPDATE system_groups SET is_locked = ? WHERE group_name = ?;', [next, groupName]);
    return next;
  },

  async deleteGroupCompletely(groupName) {
    const db = await this.getDb();
    const rawTables = await this.getMatchingTables(groupName);
    for (const t of rawTables) await db.execute(`DROP TABLE IF EXISTS [${t}];`);

    const repRes = await db.query('SELECT table_name FROM custom_reports_registry WHERE group_name = ?;', [groupName]);
    for (const r of (repRes.values || [])) await db.execute(`DROP TABLE IF EXISTS [${r.table_name}];`);

    await db.run('DELETE FROM custom_reports_registry WHERE group_name = ?;', [groupName]);
    await db.run('DELETE FROM system_groups WHERE group_name = ?;', [groupName]);

    const cfg = ColumnConfigManager.loadSettings();
    delete cfg[groupName];
    ColumnConfigManager.saveSettings(cfg);
  }
};

export const ColumnConfigManager = {
  KEY: 'screen_columns_settings_v1',

  loadSettings() {
    try { return JSON.parse(localStorage.getItem(this.KEY) || '{}'); }
    catch { return {}; }
  },

  saveSettings(obj) {
    localStorage.setItem(this.KEY, JSON.stringify(obj));
  },

  resetToFreshSchema() {
    localStorage.removeItem(this.KEY);
  },

  async getGroupConfig(groupName) {
    const settings = this.loadSettings();
    const actualCols = await DatabaseManager.getGroupSchemaColumns(groupName);
    const saved = settings[groupName];
    if (saved?.grouping?.length) {
      const grouping = saved.grouping.filter(c => actualCols.includes(c));
      const details = (saved.details || []).filter(c => actualCols.includes(c));
      if (grouping.length) {
        return {
          grouping,
          details: details.length ? details : actualCols.slice(0, 12),
          filter_col: actualCols.includes(saved.filter_col) ? saved.filter_col : '',
          filter_vals: saved.filter_vals || []
        };
      }
    }
    const preferred = ['البند التعريفي', 'الفئة', 'ف.الرسوم', 'المنشأ', 'المنفذ', 'المركز'];
    const grouping = [];
    for (const p of preferred) {
      const match = actualCols.find(c => c === p || (c.includes(p) && !grouping.includes(c)));
      if (match) grouping.push(match);
      if (grouping.length >= 3) break;
    }
    return {
      grouping: grouping.length ? grouping : actualCols.slice(0, 3),
      details: actualCols.slice(0, 14),
      filter_col: '',
      filter_vals: []
    };
  }
};
