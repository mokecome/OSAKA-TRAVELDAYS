'use strict';
// One-off: re-create the `bunkaen` property (文華苑 大正 Guest House) that was
// hard-deleted from the admin on 2026-11-19. No DB backup existed, so it is
// rebuilt from seed.js / seed-details.js data, the 3-language content in
// scripts/apply-translations.js, and the image files still on disk.
//
// Usage: ~/.nvm/versions/node/v22.22.2/bin/node scripts/restore-bunkaen.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.DB_PATH || path.join(ROOT, '..', 'private_html', 'osaka-minshuku.db');
const ID = 'bunkaen';
const IMG_DIR = '/images/airbnb/1278927863693438873';

// Pull `ml`, `mlArray` and the `translations` object out of apply-translations.js
// without running its DB-writing tail.
const src = fs.readFileSync(path.join(__dirname, 'apply-translations.js'), 'utf8');
const start = src.indexOf('function ml(');
const end = src.indexOf('// ─── APPLY TRANSLATIONS');
if (start < 0 || end < 0) throw new Error('apply-translations.js layout changed');
const ctx = {};
vm.runInNewContext(src.slice(start, end) + '\nthis.translations = translations; this.ml = ml;', ctx);
const t = ctx.translations[ID];
const ml = ctx.ml;
if (!t) throw new Error('no bunkaen entry in apply-translations.js');

const db = new Database(DB_PATH);
if (db.prepare('SELECT 1 FROM properties WHERE id = ?').get(ID)) {
  console.error(`[ABORT] ${ID} already exists`);
  process.exit(1);
}

const row = {
  id: ID,
  name: t.name,
  type: 'Guest House',
  regionZh: '大正區',
  regionEn: 'Taisho Ward',
  regionDesc: '大阪的小沖繩，充滿獨特文化魅力的下町風情',
  badge: t.badge,
  secondaryBadge: t.secondaryBadge,
  shortDesc: t.shortDesc,
  address: ml('大阪市大正区三軒家西', '', ''),
  transportInfo: t.transportInfo,
  introduction: t.introduction,
  videoUrl: '',
  mapEmbedUrl: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3281.5!2d135.4875!3d34.6589!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x6000e7c3d3b3b3b3%3A0x0!2zMzTCsDM5JzMyLjAiTiAxMzXCsDI5JzE1LjAiRQ!5e0!3m2!1szh-TW!2sjp!4v1700000000000!5m2!1szh-TW!2sjp',
  airbnbUrl: 'https://www.airbnb.com.tw/rooms/1278927863693438873',
  capacity: '',
  size: '',
  checkIn: '下午3點以後',
  checkOut: '上午10點之前',
  transportDetail: t.transportDetail,
  quickInfo: t.quickInfo,
  createdAt: '2026-02-12 12:19:38',
  amenities: JSON.stringify(['Wi-Fi', '電視', '廚房', '洗衣機', '空調設備', '吹風機', '冰箱', '自助入住']),
  spaceIntro: t.spaceIntro,
  nearestStation: ml('JR / 大阪地下鐵 大正站', '', ''),
  regionId: 2,
  nearbyAttractions: ml('', '', ''),
  parkingInfo: ml('', '', ''),
  ical_url: '',
  hasStairs: 0,
  hasElevator: 0,
  categoryTags: '[]',
  hasGarage: 0,
  monthlyFeatures: '[]',
};

// Only insert columns the live table actually has.
const cols = db.prepare('PRAGMA table_info(properties)').all().map(c => c.name);
const keys = Object.keys(row).filter(k => cols.includes(k));
const dropped = Object.keys(row).filter(k => !cols.includes(k));
if (dropped.length) console.log('[WARN] columns not in table, skipped:', dropped.join(', '));

// Images: 01..09.jpg on disk; url carries ?<mtime> like the other airbnb rows.
const images = [];
for (let n = 1; n <= 9; n++) {
  const file = String(n).padStart(2, '0') + '.jpg';
  const abs = path.join(ROOT, IMG_DIR, file);
  if (!fs.existsSync(abs)) { console.log('[WARN] missing image', abs); continue; }
  const mtime = Math.floor(fs.statSync(abs).mtimeMs / 1000);
  images.push({ url: `${IMG_DIR}/${file}?${mtime}`, filename: file });
}

const insProp = db.prepare(
  `INSERT INTO properties (${keys.join(', ')}, updatedAt) VALUES (${keys.map(k => '@' + k).join(', ')}, datetime('now','localtime'))`
);
const insImg = db.prepare(
  'INSERT INTO property_images (propertyId, url, isLocal, filename, sortOrder, isCover) VALUES (?, ?, 1, ?, ?, ?)'
);

db.transaction(() => {
  insProp.run(Object.fromEntries(keys.map(k => [k, row[k]])));
  images.forEach((img, i) => insImg.run(ID, img.url, img.filename, i, i === 0 ? 1 : 0));
})();

console.log(`[OK] restored ${ID} with ${images.length} images`);
