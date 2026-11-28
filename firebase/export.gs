/**
 * Holoul — export the basics for the Firebase version (run once, when moving).
 *
 * How: in the Apps Script project, File > + > Script, name it "export", paste this file, Save.
 * Pick exportForFirebase in the toolbar and press Run. When it finishes, the log shows a Drive link to
 * "holoul-export-<date>.json". Download it and open "Import from the old app" in the new app's settings.
 *
 * It only READS the sheets (Users, equipment, spare parts) and the photo folders. Nothing is changed.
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

  const out = { format: 'holoul-export', version: 1, exported: new Date().toISOString(),
                users: users, equipment: equipment, spares: spares, photos: photos };
  const name = 'holoul-export-' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd') + '.json';
  const file = DriveApp.createFile(name, JSON.stringify(out), 'application/json');
  Logger.log('Users: %s, equipment: %s, spare parts: %s, photos: %s', users.length, equipment.length,
             spares.electrical.length + spares.mechanical.length, photos.length);
  Logger.log('File: ' + file.getUrl());
  return file.getUrl();
}
