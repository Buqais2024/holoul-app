/**
 * Holoul — export the basics for the Firebase version (run once, when moving).
 *
 * How: in the Apps Script project, File > + > Script, name it "export", paste this file, Save.
 * Pick exportForFirebase in the toolbar and press Run. When it finishes, the log shows a Drive link to
 * "holoul-export-<date>.json". Download it and open "Import from the old app" in the new app's settings.
 *
 * It only READS the sheets (Users, equipment, spare parts, reading pages, daily checks, limits, failure causes)
 * and the photo folders. Nothing is changed. Old work orders and readings stay in the sheets as the archive;
 * only the last 10 days of each reading page come along (for the "odd reading" hints).
 * The file holds every PIN: keep it private and delete it from Drive after the import.
 */
function exportForFirebase() {
  const users = usersTable(true).map(u => ({
    id: String(u.id), name: u.name, username: u.username, pin: String(u.pin), active: !!u.active,
    role: u.role, equipment: u.equipment || '',
    perms: { tasks: !!u.canTasks, equipment: !!u.canEquipment, spares: !!u.canSpares }
  }));
  const equipment = equipmentList(true, true);
  const spares = sparesList(true, true);

  // photos: Drive's own resizer gives a JPEG up to 1280 px, small enough for the new app
  const photos = [];
  let token = '';
  const take = (kind, key) => {
    const folder = itemFolder(kind, key, false);
    if (!folder) return;
    Object.keys(ITEM_FILES).forEach(slot => {
      const it = folder.getFilesByName(ITEM_FILES[slot]);
      if (!it.hasNext()) return;
      const f = it.next();
      try {
        if (!token) token = ScriptApp.getOAuthToken();
        const r = UrlFetchApp.fetch('https://drive.google.com/thumbnail?sz=w1280&id=' + f.getId(),
          { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
        const blob = r.getResponseCode() === 200 ? r.getBlob() : f.getBlob();
        photos.push({ kind: kind, key: key, slot: slot,
          data: 'data:' + (blob.getContentType() || 'image/jpeg') + ';base64,' + Utilities.base64Encode(blob.getBytes()) });
      } catch (err) { Logger.log('Photo skipped: ' + kind + ' ' + key + ' ' + slot + ' — ' + err); }
    });
  };
  if (props().getProperty('PHOTOS_FOLDER_ID')) {
    equipment.forEach(e => take('equipment', equipmentKey(e.no, e.name)));
    spares.electrical.forEach(p => take('spare', spareKey('electrical', p.no)));
    spares.mechanical.forEach(p => take('spare', spareKey('mechanical', p.no)));
  }

  // reading pages: the layout (the rows) and the last 10 days, so the "odd reading" hints keep working from day one
  const pages = [];
  Object.keys(RECORD_SHEETS).forEach(name => {
    let sh = null;
    try { sh = readings().getSheetByName(name); } catch (err) { Logger.log('Reading pages not found: ' + err); }
    if (!sh) return;
    const cfg = RECORD_SHEETS[name], n = sh.getLastRow() - cfg.dataRow + 1;
    const blank = () => '';
    const rows = n < 1 ? [] : cfg.layout === 'vibration' ? vibrationRows(sh, cfg, n, blank)
               : cfg.layout === 'grouped' ? groupedRows(sh, cfg, n, blank) : listRows(sh, cfg, n, blank);
    rows.forEach(r => { delete r.value; });
    const days = [], lastCol = sh.getLastColumn();
    if (lastCol >= cfg.firstDayCol && n >= 1) {
      const top = sh.getRange(1, cfg.firstDayCol, 1, lastCol - cfg.firstDayCol + 1).getValues()[0];
      const cols = [];
      top.forEach((v, i) => { const hd = headerDate(v); if (hd) cols.push({ c: cfg.firstDayCol + i, hd: hd }); });
      cols.sort((a, b) => a.hd - b.hd).slice(-10).forEach(x => {
        const vals = sh.getRange(cfg.dataRow, x.c, n, 1).getDisplayValues(), values = {};
        vals.forEach((v, i) => { const s = String(v[0]).trim(); if (s !== '') values[String(cfg.dataRow + i)] = s; });
        days.push({ iso: Utilities.formatDate(x.hd, TZ, 'yyyy-MM-dd'), values: values });
      });
    }
    pages.push({ page: name, layout: cfg.layout, refHeader: cfg.refCol ? (sh.getRange(1, cfg.refCol).getDisplayValue() || 'Ref Value') : '',
                 rows: rows, days: days });
  });

  // daily checks: the checklist and the units of each type
  const checklists = [];
  try {
    const ss = checksBook();
    CHECK_TYPES.forEach(type => {
      try { checklists.push({ type: type, items: readChecklist(ss, type), units: readUnits(ss, type) }); }
      catch (err) { Logger.log('Checklist skipped: ' + type + ' — ' + err); }
    });
  } catch (err) { Logger.log('Daily checks not set up: ' + err); }

  let limits = [], causes = [];
  try { limits = limitRows().map(limitOut); } catch (err) {}
  try { causes = causeRows().map(r => ({ name: r['Cause'], active: r['Active'] !== 'No' })); } catch (err) {}

  // the latest running hours of every asset and check unit, so hour-based repeats carry on
  const hourMeters = [], seenNo = {};
  equipment.map(e => e.no).concat([].concat.apply([], checklists.map(c => c.units))).forEach(no => {
    if (!no || seenNo[no]) return;
    seenNo[no] = true;
    try { const v = latestHourMeter(no); if (v !== null) hourMeters.push({ no: no, reading: v }); } catch (err) {}
  });

  const out = { format: 'holoul-export', version: 1, exported: new Date().toISOString(),
                users: users, equipment: equipment, spares: spares, photos: photos,
                pages: pages, checklists: checklists, limits: limits, causes: causes, hourMeters: hourMeters };
  const name = 'holoul-export-' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd') + '.json';
  const file = DriveApp.createFile(name, JSON.stringify(out), 'application/json');
  Logger.log('Users: %s, equipment: %s, spare parts: %s, photos: %s', users.length, equipment.length,
             spares.electrical.length + spares.mechanical.length, photos.length);
  Logger.log('Reading pages: %s, checklists: %s, limits: %s, hour meters: %s', pages.length, checklists.length, limits.length, hourMeters.length);
  Logger.log('File: ' + file.getUrl());
  return file.getUrl();
}
