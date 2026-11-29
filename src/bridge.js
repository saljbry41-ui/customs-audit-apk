import { DatabaseManager, ColumnConfigManager } from './db.js';
import { ReportEngine } from './engine.js';

window.api = async function(path, method = 'GET', body = null) {
  const [route, queryStr] = path.split('?');
  const qs = new URLSearchParams(queryStr || '');
  const db = await DatabaseManager.getDb();

  if (route === '/kpis') return DatabaseManager.getSystemKpis();

  if (route === '/reports') {
    const res = await db.query('SELECT * FROM custom_reports_registry ORDER BY id DESC;');
    return { reports: res.values || [] };
  }

  if (route === '/report_data') {
    const tbl = qs.get('table');
    const res = await db.query(`SELECT * FROM [${tbl}];`);
    const rows = res.values || [];
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const reserved = new Set(['من_تاريخ', 'إلى_تاريخ', 'العدد_التكرار', 'إجمالي حالات البند']);
    const gCols = cols.filter(c => !reserved.has(c));
    return { grouping_cols: gCols, columns: cols, rows };
  }

  if (route === '/group_config') {
    const g = qs.get('group_name') || 'المجموعة الثانية';
    return {
      schema_columns: await DatabaseManager.getGroupSchemaColumns(g),
      config: await ColumnConfigManager.getGroupConfig(g)
    };
  }

  if (route === '/column_values') {
    return { values: await DatabaseManager.getDistinctColumnValues(qs.get('group_name'), qs.get('col_name')) };
  }

  if (route === '/tables') {
    const res = await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'system_groups' ORDER BY name;");
    return { tables: (res.values || []).map(r => r.name) };
  }

  if (route === '/groups' && method === 'POST') {
    await db.run('INSERT OR IGNORE INTO system_groups (group_name, is_locked) VALUES (?, 0);', [body.group_name]);
    return { ok: true };
  }

  if (route === '/groups/rename') { await DatabaseManager.renameGroup(body.old_name, body.new_name); return { ok: true }; }
  if (route === '/groups/toggle_lock') { return { ok: true, is_locked: await DatabaseManager.toggleGroupLock(body.group_name) }; }
  if (route === '/groups/delete') { await DatabaseManager.deleteGroupCompletely(body.group_name); return { ok: true }; }

  if (route === '/save_group_config') {
    const all = ColumnConfigManager.loadSettings();
    all[body.group_name] = body.config;
    ColumnConfigManager.saveSettings(all);
    return { ok: true };
  }

  if (route === '/generate_report') {
    return ReportEngine.generateAndSaveReport(body.report_title, body.group_name, body.grouping_cols);
  }

  if (route === '/reset_cache') { ColumnConfigManager.resetToFreshSchema(); return { ok: true }; }

  if (route === '/tables/drop') {
    await db.execute(`DROP TABLE IF EXISTS [${body.table_name}];`);
    await db.run('DELETE FROM custom_reports_registry WHERE table_name = ?;', [body.table_name]);
    return { ok: true };
  }

  if (route === '/stage_raw') {
    return ReportEngine.fetchRawRecordsForStage(body.group_name, body.grouping_cols, body.row_dict);
  }

  if (route === '/export_grouped') {
    const headers = [...body.grouping_cols, 'من_تاريخ', 'إلى_تاريخ', 'العدد_التكرار', 'إجمالي حالات البند'];
    return ReportEngine.exportExcel(body.report_title, headers, body.rows, 'Pivot');
  }

  if (route === '/export_raw') {
    return ReportEngine.exportExcel(body.title, body.columns, body.rows, 'Raw');
  }

  throw new Error('المسار غير مدعوم: ' + route);
};

window.startFileBrowser = function(groupName) {
  window.closeModal('modal-mig-groups');
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.xlsx,.xls,.csv';
  input.onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    window.notify('جاري ترحيل الملف...');
    try {
      const res = await ReportEngine.migrateFileObject(groupName, file);
      window.notify(`تم ترحيل ${res.migrated_rows} سجل بنجاح`);
      window.loadMigrationSummary();
    } catch (err) {
      window.notify(err.message);
    }
  };
  input.click();
};
