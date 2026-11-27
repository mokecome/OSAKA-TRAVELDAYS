'use strict';
// Daily SQLite backup. Uses better-sqlite3's online backup API, so it is safe
// to run while server.js has the DB open. Keeps the newest KEEP_DAYS files.
//
// Run via scripts/backup-db.sh (cron), or directly with Node 22:
//   ~/.nvm/versions/node/v22.22.2/bin/node scripts/backup-db.js
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'private_html', 'osaka-minshuku.db');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(DB_PATH), 'backups');
const KEEP_DAYS = Number(process.env.BACKUP_KEEP_DAYS) || 14;
const PREFIX = 'osaka-minshuku-';

(async () => {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const d = new Date();
  const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const dest = path.join(BACKUP_DIR, `${PREFIX}${stamp}.db`);
  const tmp = dest + '.tmp';

  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  await db.backup(tmp);
  db.close();

  // Sanity check before replacing today's file.
  const check = new Database(tmp, { readonly: true });
  const ok = check.pragma('integrity_check', { simple: true });
  const count = check.prepare('SELECT COUNT(*) AS c FROM properties').get().c;
  check.close();
  if (ok !== 'ok') { fs.unlinkSync(tmp); throw new Error('integrity_check failed: ' + ok); }
  fs.renameSync(tmp, dest);

  // Prune: keep the newest KEEP_DAYS backups.
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith(PREFIX) && f.endsWith('.db'))
    .sort()
    .reverse();
  const removed = files.slice(KEEP_DAYS);
  removed.forEach(f => fs.unlinkSync(path.join(BACKUP_DIR, f)));

  console.log(`[${d.toISOString()}] backup ok: ${dest} (${count} properties, ${fs.statSync(dest).size} bytes), pruned ${removed.length}`);
})().catch(err => {
  console.error(`[${new Date().toISOString()}] backup FAILED: ${err.message}`);
  process.exit(1);
});
