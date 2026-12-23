const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

const sharp = require('sharp');
const rateLimit = require('express-rate-limit');
const sanitizeHtml = require('sanitize-html');
const { generateWebpVariants, webpVariantPaths, buildWebpInfo } = require('./lib/webp');

const app = express();
const PORT = 3000;
const SITE_URL = process.env.SITE_URL || 'https://stay.traveldays.com.tw';

// ==================== AUTH ====================
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'CHANGE_ME_NOW';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(32).toString('hex');
if (!process.env.ADMIN_TOKEN) {
  console.log('⚠️  Auto-generated ADMIN_TOKEN:', ADMIN_TOKEN);
}

// Constant-time string compare to defeat timing attacks on credentials
function safeEqual(a, b) {
  const ab = Buffer.from(a == null ? '' : String(a));
  const bb = Buffer.from(b == null ? '' : String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function requireAuth(req, res, next) {
  if (!safeEqual(req.headers['x-admin-token'], ADMIN_TOKEN)) {
    return res.status(401).json({ error: '未授權' });
  }
  next();
}

// ==================== MIDDLEWARE ====================

// Gzip compression
app.use((req, res, next) => {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (!acceptEncoding.includes('gzip')) return next();

  const originalSend = res.send.bind(res);
  res.send = function(body) {
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      const contentType = res.getHeader('Content-Type') || '';
      if (contentType.includes('text') || contentType.includes('json') || contentType.includes('xml') || contentType.includes('javascript')) {
        res.setHeader('Content-Encoding', 'gzip');
        res.removeHeader('Content-Length');
        const compressed = zlib.gzipSync(typeof body === 'string' ? Buffer.from(body) : body);
        return originalSend(compressed);
      }
    }
    return originalSend(body);
  };
  next();
});

app.use(express.json({ limit: '50mb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    // GA4 (gtag.js): script from googletagmanager, hits sent to google-analytics
    // (per Google's GA4 + Google Signals CSP guidance; img-src already allows https:)
    "script-src 'self' 'unsafe-inline' https://*.googletagmanager.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://*.google.com https://*.g.doubleclick.net",
    "frame-src https://www.google.com https://maps.google.com https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com",
    "object-src 'none'",
    "base-uri 'self'"
  ].join('; '));
  next();
});

// CORS whitelist
const ALLOWED_ORIGINS = [
  'https://stay.traveldays.com.tw',
  'https://phpstack-1267721-6206156.cloudwaysapps.com'
];
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Admin-Token');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Rate limiting
app.use('/api/', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  message: { error: '請求過於頻繁，請稍後再試' }
}));

// Prevent nginx / browser from caching any API response
app.use('/api/', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Accel-Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  next();
});
app.post('/api/upload', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: '上傳次數過多' }
}));
app.post('/api/login', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  skipSuccessfulRequests: true,
  message: { error: '登入嘗試次數過多，請 15 分鐘後再試' }
}));

// Serve admin.html from views/ with no-cache headers
app.get('/admin.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, 'views', 'admin.html'));
});

// ==================== DATABASE SETUP ====================
// Lives outside public_html: nginx serves every file in the web root as-is.
const db = new Database(process.env.DB_PATH || path.join(__dirname, '..', 'private_html', 'osaka-minshuku.db'));
db.pragma('journal_mode = DELETE');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS properties (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT DEFAULT '包棟民宿',
    regionZh TEXT DEFAULT '',
    regionEn TEXT DEFAULT '',
    regionDesc TEXT DEFAULT '',
    badge TEXT DEFAULT '',
    secondaryBadge TEXT DEFAULT '',
    shortDesc TEXT DEFAULT '',
    address TEXT DEFAULT '',
    transportInfo TEXT DEFAULT '',
    introduction TEXT DEFAULT '',
    videoUrl TEXT DEFAULT '',
    mapEmbedUrl TEXT DEFAULT '',
    airbnbUrl TEXT DEFAULT '',
    capacity TEXT DEFAULT '',
    size TEXT DEFAULT '',
    checkIn TEXT DEFAULT '下午3點以後',
    checkOut TEXT DEFAULT '上午10點之前',
    transportDetail TEXT DEFAULT '',
    quickInfo TEXT DEFAULT '[]',
    amenities TEXT DEFAULT '[]',
    spaceIntro TEXT DEFAULT '[]',
    nearestStation TEXT DEFAULT '',
    nearbyAttractions TEXT DEFAULT '',
    parkingInfo TEXT DEFAULT '',
    createdAt TEXT DEFAULT (datetime('now','localtime')),
    updatedAt TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS property_images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    propertyId TEXT NOT NULL,
    url TEXT NOT NULL,
    isLocal INTEGER DEFAULT 0,
    filename TEXT DEFAULT '',
    sortOrder INTEGER DEFAULT 0,
    isCover INTEGER DEFAULT 0,
    FOREIGN KEY (propertyId) REFERENCES properties(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS regions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nameZh TEXT NOT NULL DEFAULT '',
    nameEn TEXT NOT NULL DEFAULT '',
    description TEXT DEFAULT '',
    sortOrder INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS site_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS ical_cache (
    property_id TEXT PRIMARY KEY,
    blocked_dates TEXT NOT NULL DEFAULT '[]',
    fetched_at INTEGER NOT NULL DEFAULT 0
  );

  -- Admin "recycle bin": a deleted property's row + images as JSON, so it can be restored.
  CREATE TABLE IF NOT EXISTS property_trash (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    images TEXT NOT NULL DEFAULT '[]',
    deletedAt TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS blog_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name_zh TEXT NOT NULL,
    name_ja TEXT,
    name_en TEXT,
    sortOrder INTEGER DEFAULT 0,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS blog_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    categoryId INTEGER REFERENCES blog_categories(id) ON DELETE SET NULL,
    primaryLang TEXT NOT NULL DEFAULT 'zh-TW' CHECK (primaryLang IN ('zh-TW','ja','en')),
    title_zh TEXT, body_zh TEXT, excerpt_zh TEXT, metaDesc_zh TEXT,
    title_ja TEXT, body_ja TEXT, excerpt_ja TEXT, metaDesc_ja TEXT,
    title_en TEXT, body_en TEXT, excerpt_en TEXT, metaDesc_en TEXT,
    coverImage TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
    publishedAt DATETIME,
    updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_blog_posts_status_pub
    ON blog_posts(status, publishedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_blog_posts_category
    ON blog_posts(categoryId);

`);

// Seed default blog categories on first run if empty
{
  const count = db.prepare('SELECT COUNT(*) AS c FROM blog_categories').get().c;
  if (count === 0) {
    const ins = db.prepare('INSERT INTO blog_categories (slug, name_zh, name_ja, name_en, sortOrder) VALUES (?,?,?,?,?)');
    ins.run('food',        '美食推薦', 'グルメ',     'Food',        0);
    ins.run('attractions', '景點推薦', '観光スポット', 'Attractions', 1);
    ins.run('experiences', '體驗推薦', '体験',       'Experiences', 2);
    console.log('[seed] Created 3 default blog categories');
  }
}

// Migrate existing DB: add new columns if missing
const migrations = [
  "ALTER TABLE properties ADD COLUMN amenities TEXT DEFAULT '[]'",
  "ALTER TABLE properties ADD COLUMN spaceIntro TEXT DEFAULT '[]'",
  "ALTER TABLE properties ADD COLUMN nearestStation TEXT DEFAULT ''",
  "ALTER TABLE properties ADD COLUMN regionId INTEGER DEFAULT NULL",
  "ALTER TABLE properties ADD COLUMN ical_url TEXT DEFAULT ''",
  "ALTER TABLE properties ADD COLUMN nearbyAttractions TEXT DEFAULT ''",
  "ALTER TABLE properties ADD COLUMN parkingInfo TEXT DEFAULT ''",
  "ALTER TABLE properties ADD COLUMN hasStairs INTEGER DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN hasElevator INTEGER DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN hasGarage INTEGER DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN categoryTags TEXT DEFAULT '[]'",
  "ALTER TABLE properties ADD COLUMN monthlyFeatures TEXT DEFAULT '[]'",
  "ALTER TABLE property_images ADD COLUMN isCover INTEGER DEFAULT 0"
];
for (const sql of migrations) {
  try { db.exec(sql); } catch(e) {
    if (!e.message.includes('duplicate column name')) console.error('[migration]', e.message);
  }
}

// Migrate: one-time mark of first image as cover for existing data before isCover feature
{
  const migrated = db.prepare("SELECT value FROM site_settings WHERE key = 'migration.isCover'").get();
  if (!migrated) {
    const count = db.prepare(`
      UPDATE property_images SET isCover = 1
      WHERE id IN (
        SELECT pi.id FROM property_images pi
        INNER JOIN (
          SELECT propertyId, MIN(sortOrder) as minSort
          FROM property_images
          GROUP BY propertyId
          HAVING SUM(isCover) = 0
        ) noCover ON pi.propertyId = noCover.propertyId AND pi.sortOrder = noCover.minSort
      )
    `).run();
    if (count.changes > 0) console.log(`[migration] Marked ${count.changes} existing cover images`);
    db.prepare("INSERT OR REPLACE INTO site_settings (key, value, updatedAt) VALUES ('migration.isCover', '\"done\"', datetime('now','localtime'))").run();
  }
}

// Migrate: lift 樓梯/電梯 out of amenities JSON array into dedicated flags
{
  const migrated = db.prepare("SELECT value FROM site_settings WHERE key = 'migration.accessFlags'").get();
  if (!migrated) {
    const rows = db.prepare('SELECT id, amenities, hasStairs, hasElevator FROM properties').all();
    const upd = db.prepare('UPDATE properties SET amenities = ?, hasStairs = ?, hasElevator = ? WHERE id = ?');
    let changed = 0;
    for (const r of rows) {
      let arr;
      try { arr = JSON.parse(r.amenities || '[]'); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      const hadStairs = arr.includes('樓梯');
      const hadElevator = arr.includes('電梯');
      if (!hadStairs && !hadElevator) continue;
      const filtered = arr.filter(x => x !== '樓梯' && x !== '電梯');
      upd.run(JSON.stringify(filtered), r.hasStairs || (hadStairs ? 1 : 0), r.hasElevator || (hadElevator ? 1 : 0), r.id);
      changed++;
    }
    if (changed > 0) console.log(`[migration] Lifted access flags on ${changed} properties`);
    db.prepare("INSERT OR REPLACE INTO site_settings (key, value, updatedAt) VALUES ('migration.accessFlags', '\"done\"', datetime('now','localtime'))").run();
  }
}

// Migrate: lift 車庫/停車場 etc. out of amenities JSON array into hasGarage flag
{
  const migrated = db.prepare("SELECT value FROM site_settings WHERE key = 'migration.garageFlag'").get();
  if (!migrated) {
    const KW_LC = ['車庫', '停車場', '駐車場', 'ガレージ', 'garage', 'parking'];
    const rows = db.prepare('SELECT id, amenities, hasGarage FROM properties').all();
    const upd = db.prepare('UPDATE properties SET amenities = ?, hasGarage = ? WHERE id = ?');
    let changed = 0;
    for (const r of rows) {
      let arr;
      try { arr = JSON.parse(r.amenities || '[]'); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      const matches = (x) => typeof x === 'string' && KW_LC.includes(x.toLowerCase());
      if (!arr.some(matches)) continue;
      const filtered = arr.filter(x => !matches(x));
      upd.run(JSON.stringify(filtered), r.hasGarage || 1, r.id);
      changed++;
    }
    if (changed > 0) console.log(`[migration] Lifted hasGarage flag on ${changed} properties`);
    db.prepare("INSERT OR REPLACE INTO site_settings (key, value, updatedAt) VALUES ('migration.garageFlag', '\"done\"', datetime('now','localtime'))").run();
  }
}

// Cleanup: drop redundant '停車位和設施' from amenities (covered by hasGarage when applicable)
{
  const migrated = db.prepare("SELECT value FROM site_settings WHERE key = 'migration.dropAmbiguousParking'").get();
  if (!migrated) {
    const TARGET = '停車位和設施';
    const rows = db.prepare('SELECT id, amenities FROM properties').all();
    const upd = db.prepare('UPDATE properties SET amenities = ? WHERE id = ?');
    let changed = 0;
    for (const r of rows) {
      let arr;
      try { arr = JSON.parse(r.amenities || '[]'); } catch { continue; }
      if (!Array.isArray(arr) || !arr.includes(TARGET)) continue;
      upd.run(JSON.stringify(arr.filter(x => x !== TARGET)), r.id);
      changed++;
    }
    if (changed > 0) console.log(`[migration] Dropped '${TARGET}' from amenities on ${changed} properties`);
    db.prepare("INSERT OR REPLACE INTO site_settings (key, value, updatedAt) VALUES ('migration.dropAmbiguousParking', '\"done\"', datetime('now','localtime'))").run();
  }
}

// Create indexes for frequently queried foreign keys
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_properties_regionId ON properties(regionId);
  CREATE INDEX IF NOT EXISTS idx_property_images_propertyId ON property_images(propertyId);
`);

// Migrate existing properties: create regions from regionZh and link
{
  const orphans = db.prepare("SELECT DISTINCT regionZh, regionEn, regionDesc FROM properties WHERE regionId IS NULL AND regionZh != ''").all();
  if (orphans.length > 0) {
    const maxOrder = db.prepare("SELECT COALESCE(MAX(sortOrder), -1) as m FROM regions").get().m;
    let order = maxOrder + 1;
    for (const o of orphans) {
      const existing = db.prepare("SELECT id FROM regions WHERE nameZh = ?").get(o.regionZh);
      let regionId;
      if (existing) {
        regionId = existing.id;
      } else {
        const info = db.prepare("INSERT INTO regions (nameZh, nameEn, description, sortOrder) VALUES (?,?,?,?)").run(o.regionZh, o.regionEn || '', o.regionDesc || '', order++);
        regionId = info.lastInsertRowid;
      }
      db.prepare("UPDATE properties SET regionId = ? WHERE regionZh = ? AND regionId IS NULL").run(regionId, o.regionZh);
    }
    console.log(`  Migrated ${orphans.length} region(s) from existing properties`);
  }
}

// ==================== SITE SETTINGS DEFAULTS ====================
{
  const insertSetting = db.prepare('INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)');
  const defaults = [
    ['hero.image', JSON.stringify({ url: '/images/hero.jpg' })],
    ['hero.title', JSON.stringify({
      'zh-TW': '大阪旅行日民宿',
      'ja': '大阪トラベルデイズ民宿',
      'en': 'Osaka TravelDays Guesthouse'
    })],
    ['hero.subtitle', JSON.stringify({
      'zh-TW': 'OSAKA TRAVELDAYS',
      'ja': 'OSAKA TRAVELDAYS',
      'en': 'OSAKA TRAVELDAYS'
    })],
    ['hero.desc', JSON.stringify({
      'zh-TW': '精選大阪各區優質民宿・包棟住宿・公寓式酒店\n體驗最道地的日本生活',
      'ja': '大阪各エリアの厳選民泊・丸ごと貸切・サービスアパートメント\n本場の日本生活を体験',
      'en': 'Curated Osaka guesthouses, entire-home rentals & serviced apartments\nExperience authentic Japanese living'
    })],
    ['hero.cta', JSON.stringify({
      'zh-TW': '瀏覽房源',
      'ja': '物件を見る',
      'en': 'View Properties'
    })],
    ['faq.items', JSON.stringify([
      {
        q: { 'zh-TW': '如何預訂大阪旅行日民宿？', 'ja': '大阪旅行日民宿の予約方法は？', 'en': 'How do I book?' },
        a: {
          'zh-TW': '透過 Airbnb 預訂，或透過 LINE（@fgk8695x）/ Email（support@traveldays.jp）聯繫我們進行直接預訂。最少需訂 2 晚，支援信用卡、PayPal、Apple Pay / Google Pay 等付款方式。',
          'ja': 'Airbnbでご予約いただくか、LINE（@fgk8695x）/ Email（support@traveldays.jp）でご連絡ください。最低2泊から。クレジットカード・PayPal・Apple Pay / Google Pay対応。',
          'en': 'Book via Airbnb, or contact us via LINE (@fgk8695x) / Email (support@traveldays.jp) for direct booking. Minimum 2 nights. Accepts credit card, PayPal, Apple Pay / Google Pay.'
        }
      },
      {
        q: { 'zh-TW': '入住和退房時間是幾點？', 'ja': 'チェックイン・チェックアウト時間は？', 'en': 'What are the check-in and check-out times?' },
        a: {
          'zh-TW': '入住時間為下午 3 點（15:00）以後，退房時間為上午 10 點（10:00）之前。我們採用自助式密碼鎖入住，入住前會將密碼傳送給您，讓您隨時輕鬆入住。',
          'ja': 'チェックインは15:00以降、チェックアウトは10:00まで。暗証番号式セルフチェックインで、入室前にパスワードをお送りします。',
          'en': 'Check-in from 15:00, check-out by 10:00. We use self check-in with a code lock — your access code will be sent before arrival.'
        }
      },
      {
        q: { 'zh-TW': '民宿提供哪些設施和服務？', 'ja': 'どんな設備・サービスがありますか？', 'en': 'What amenities and services are included?' },
        a: {
          'zh-TW': '所有房源均配備免費 WiFi、廚房設備、洗衣機、空調、吹風機、毛巾及沐浴用品等基本生活設施。部分房源另提供停車場、浴缸、私人庭院等。詳細設施請參考各房源頁面。',
          'ja': '全物件に無料WiFi・キッチン・洗濯機・エアコン・ドライヤー・タオル・アメニティを完備。一部物件は駐車場・バスタブ・専用庭あり。詳細は各物件ページへ。',
          'en': 'All properties include free WiFi, kitchen, washer, AC, hair dryer, towels and toiletries. Some properties also offer parking, bathtub, and private garden. See each listing for details.'
        }
      },
      {
        q: { 'zh-TW': '大阪旅行日民宿有哪些地區的房源？', 'ja': 'どのエリアに物件がありますか？', 'en': 'Which areas do you have properties in?' },
        a: {
          'zh-TW': '我們的房源遍布大阪熱門地區，包括<strong>大正區</strong>（小沖繩風情）、<strong>心齋橋/日本橋/難波</strong>（購物美食中心）、<strong>住之江區</strong>（寧靜住宅區）、<strong>西九條/九條區/福島區</strong>（USJ交通樞紐）。所有房源均鄰近車站，方便前往各大景點。',
          'ja': '大阪の人気エリア（大正区、心斎橋・難波・日本橋、住之江区、西九条・九条・福島区）に物件があります。',
          'en': 'Our properties are located in popular Osaka areas including Taisho Ward, Shinsaibashi/Namba/Nipponbashi, Suminoe Ward, and Nishi-Kujo/Kujo/Fukushima areas.'
        }
      },
      {
        q: { 'zh-TW': '可以取消預訂或改期嗎？', 'ja': 'キャンセル・日程変更はできますか？', 'en': 'Can I cancel or reschedule?' },
        a: {
          'zh-TW': '入住 14 天前可免費取消，之後將依距離入住日的時間收取相應費用。如需改期，請盡早透過 LINE 或 Email 聯繫我們協助處理。詳細取消政策請參考 Airbnb 預訂頁面。',
          'ja': '14日前まで無料キャンセル、以降は時期により費用が発生します。日程変更はLINEまたはEmailでお早めにご連絡ください。詳細はAirbnbページをご確認ください。',
          'en': 'Free cancellation up to 14 days before check-in. Fees apply after that based on how close to the check-in date. Contact us via LINE or Email for rescheduling. See the Airbnb listing for the full cancellation policy.'
        }
      },
      {
        q: { 'zh-TW': '退房後可以寄放行李嗎？', 'ja': 'チェックアウト後、荷物を預けられますか？', 'en': 'Can I store luggage after check-out?' },
        a: {
          'zh-TW': '只能放到下午一點。',
          'ja': '午後1時まで荷物をお預かりできます。',
          'en': 'Luggage can only be stored until 1 PM.'
        }
      }
    ])],
    ['footer.email', JSON.stringify('support@traveldays.jp')],
    ['footer.line', JSON.stringify('@fgk8695x')],
    ['footer.company', JSON.stringify({
      'zh-TW': 'DAIDODO合同会社',
      'ja': 'DAIDODO合同会社',
      'en': 'DAIDODO LLC'
    })],
    ['footer.address', JSON.stringify({
      'zh-TW': '大阪市中央区上本町西3−3−２',
      'ja': '大阪市中央区上本町西3−3−２',
      'en': '3-3-2 Uehommachi Nishi, Chuo-ku, Osaka'
    })],
    ['charter.body.zh-TW', JSON.stringify(
      '<table style="margin:0 auto;max-width:1000px;width:100%" border="0" cellpadding="0" cellspacing="0">' +
      [1, 2, 3, 4, 5, 6].map((n) => {
        const jpg = `/onepage/images/oneday_description_0${n}.jpg`;
        return '<tr><td><picture>' +
          `<source srcset="${jpg}.webp" type="image/webp">` +
          `<img src="${jpg}" style="width:100%;height:auto;display:block" alt="" loading="lazy">` +
          '</picture></td></tr>';
      }).join('') +
      '</table>'
    )],
    ['charter.body.ja', JSON.stringify('')],
    ['charter.body.en', JSON.stringify('')],
    ['charter.hero.image', JSON.stringify({ url: '/images/hero.jpg' })]
  ];
  for (const [key, value] of defaults) {
    insertSetting.run(key, value);
  }
}

// ==================== IMAGE UPLOAD ====================
const COMPRESSIBLE_EXT = /\.(jpg|jpeg|png|webp)$/i;
const COMPRESS_MAX_WIDTH = 1920;
const COMPRESS_QUALITY = 80;
const uploadDir = path.join(__dirname, 'images', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const safeName = Date.now() + '-' + Math.random().toString(36).substring(2, 9) + ext;
    cb(null, safeName);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /\.(jpg|jpeg|png|gif|webp)$/i;
    cb(null, allowed.test(path.extname(file.originalname)));
  }
});

// ==================== iCAL ====================
function durationToDays(s) {
  const m = String(s).trim().match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return null;
  const [, w, d, h, mn, sec] = m;
  const totalSec = (parseInt(w || 0, 10) * 7 + parseInt(d || 0, 10)) * 86400
                 +  parseInt(h || 0, 10) * 3600
                 +  parseInt(mn || 0, 10) * 60
                 +  parseInt(sec || 0, 10);
  if (!Number.isFinite(totalSec) || totalSec <= 0) return null;
  return Math.ceil(totalSec / 86400);
}

function parseIcal(icsText) {
  const blocked = new Set();
  // RFC 5545 line unfolding: a CRLF (or LF) followed by a space/tab is a
  // continuation of the previous line. Must run before any field matching,
  // otherwise folded DTSTART/DTEND values are silently missed.
  icsText = icsText.replace(/\r?\n[ \t]/g, '');
  const events = icsText.split('BEGIN:VEVENT').slice(1);
  for (const ev of events) {
    if (/\nSTATUS:CANCELLED\b/i.test(ev)) continue;
    const s = ev.match(/DTSTART[^:\n]*:(\d{8})/);
    if (!s) continue;
    const e = ev.match(/DTEND[^:\n]*:(\d{8})/);
    let endStr = e ? e[1] : null;
    if (!endStr) {
      const dur = ev.match(/\nDURATION:([^\r\n]+)/);
      if (dur) {
        const days = durationToDays(dur[1]);
        if (days != null && days > 0) {
          const dt = new Date(s[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
          dt.setDate(dt.getDate() + days);
          endStr = dt.toISOString().slice(0, 10).replace(/-/g, '');
        }
      }
    }
    if (!endStr) {
      const uid = (ev.match(/\nUID:([^\r\n]+)/) || [])[1] || '?';
      console.warn('[iCal] Skipped VEVENT with no DTEND/DURATION (uid=' + uid.trim() + ')');
      continue;
    }
    const d = new Date(s[1].replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
    const end = new Date(endStr.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
    while (d < end) {
      blocked.add(d.toISOString().split('T')[0]);
      d.setDate(d.getDate() + 1);
    }
  }
  return Array.from(blocked);
}


// ==================== SSR RENDERER ====================

const HOUSE_ICON_SVG = '<svg class="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20"><path d="M10.707 2.293a1 1 0 00-1.414 0l-7 7a1 1 0 001.414 1.414L4 10.414V17a1 1 0 001 1h2a1 1 0 001-1v-2a1 1 0 011-1h2a1 1 0 011 1v2a1 1 0 001 1h2a1 1 0 001-1v-6.586l.293.293a1 1 0 001.414-1.414l-7-7z"/></svg>';
const APARTMENT_ICON_SVG = '<svg class="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20"><path d="M10.394 2.08a1 1 0 00-.788 0l-7 3a1 1 0 000 1.84L5.25 8.051a.999.999 0 01.356-.257l4-1.714a1 1 0 11.788 1.838L7.667 9.088l1.94.831a1 1 0 00.787 0l7-3a1 1 0 000-1.838l-7-3zM3.31 9.397L5 10.12v4.102a8.969 8.969 0 00-1.05-.174 1 1 0 01-.89-.89 11.115 11.115 0 01.25-3.762zM9.3 16.573A9.026 9.026 0 007 14.935v-3.957l1.818.78a3 3 0 002.364 0l5.508-2.361a11.026 11.026 0 01.25 3.762 1 1 0 01-.89.89 8.968 8.968 0 00-5.35 2.524 1 1 0 01-1.4 0zM6 18a1 1 0 001-1v-2.065a8.935 8.935 0 00-2-.712V17a1 1 0 001 1z"/></svg>';
const CATEGORY_TAG_LABELS = {
  'zh-TW': { highValue: '高性價比', businessTravel: '出差推薦', themed: '主題特色', familyFriendly: '家庭推薦', brandExperience: '品牌體驗' },
  'ja':    { highValue: 'コスパ抜群', businessTravel: 'ビジネス向け', themed: 'テーマ特化', familyFriendly: 'ファミリー向け', brandExperience: 'ブランド体験' },
  'en':    { highValue: 'Best Value', businessTravel: 'Business Travel', themed: 'Themed', familyFriendly: 'Family-Friendly', brandExperience: 'Brand Experience' }
};

/**
 * Extract the display value for `lang` from a multilingual field.
 * Handles: plain string (backward compat), JSON object, or JSON string.
 */
function localizeField(val, lang) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') return lang in val ? val[lang] : (val['zh-TW'] ?? '');
  if (typeof val === 'string' && val.startsWith('{')) {
    try { const o = JSON.parse(val); return lang in o ? o[lang] : (o['zh-TW'] ?? ''); } catch (e) {}
  }
  return val;
}

function ssrRenderCard(property, delay, lang) {
  lang = lang || 'zh-TW';
  const name          = localizeField(property.name, lang);
  const shortDesc     = localizeField(property.shortDesc, lang);
  const badge         = localizeField(property.badge, lang);
  const secondaryBadge = localizeField(property.secondaryBadge, lang);
  const address       = localizeField(property.address, lang);
  const transportInfo = localizeField(property.transportInfo, lang);
  const coverImg = property.images && property.images.find(img => img.isCover);
  const coverUrl = coverImg ? coverImg.url || '' : '';
  const badgeIcon = (badge === '公寓式民宿' || property.type === '公寓式民宿') ? APARTMENT_ICON_SVG : HOUSE_ICON_SVG;
  const delayAttr = delay > 0 ? ` style="animation-delay: ${delay}s;"` : '';
  const coverImgTag = `<img src="${escHtml(coverUrl)}" alt="${escHtml(name)}" loading="lazy" class="w-full h-full object-cover card-image">`;
  const CARD_SIZES = '(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 400px';

  return `<div class="property-card animate-fadeInUp"${delayAttr}>` +
    `<div class="relative aspect-[4/3] overflow-hidden">` +
      webpPicture(coverImg, coverImgTag, CARD_SIZES) +
      `<div class="image-overlay"></div>` +
      `<div class="absolute top-4 left-4"><span class="badge">${badgeIcon} ${escHtml(badge)}</span></div>` +
      (secondaryBadge ? `<div class="absolute bottom-4 right-4 bg-white/95 backdrop-blur-sm rounded-lg px-3 py-1.5"><span class="text-amber-800 font-bold text-sm">${escHtml(secondaryBadge)}</span></div>` : '') +
    `</div>` +
    `<div class="p-6 flex flex-col flex-1">` +
      `<h3 class="font-bold text-xl text-amber-900 mb-1">${escHtml(name)}</h3>` +
      `<p class="text-amber-500 text-sm mb-2">${escHtml(shortDesc)}</p>` +
      (function(){
        const tags = Array.isArray(property.categoryTags) ? property.categoryTags : [];
        if (!tags.length) return '';
        const labels = CATEGORY_TAG_LABELS[lang] || CATEGORY_TAG_LABELS['zh-TW'];
        const pills = tags.map(k => `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800 border border-amber-200">${escHtml(labels[k] || k)}</span>`).join('');
        return `<div class="flex flex-wrap gap-1.5 mb-3">${pills}</div>`;
      })() +
      (function(){
        let parts = '';
        if (property.hasStairs)   parts += `<span title="樓梯" class="inline-flex items-center gap-1 text-xs text-amber-700"><img src="/images/icons/stairs.png" alt="" class="w-4 h-4 object-contain"><span>樓梯</span></span>`;
        if (property.hasElevator) parts += `<span title="電梯" class="inline-flex items-center gap-1 text-xs text-amber-700"><img src="/images/icons/elevator.png" alt="" class="w-4 h-4 object-contain"><span>電梯</span></span>`;
        if (property.hasGarage)   parts += `<span title="車庫" class="inline-flex items-center gap-1 text-xs text-amber-700"><img src="/images/icons/garage.png" alt="" class="w-4 h-4 object-contain"><span>車庫</span></span>`;
        return parts ? `<div class="flex flex-wrap gap-3 mb-3">${parts}</div>` : '';
      })() +
      `<div class="space-y-1 mb-5">` +
        `<div class="info-item"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"/></svg><span>${escHtml(address)}</span></div>` +
        `<div class="info-item"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg><span>${escHtml(transportInfo)}</span></div>` +
      `</div>` +
      `<a href="rooms/${escHtml(property.id)}.html" class="btn-primary w-full mt-auto"><span>查看詳情</span><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 5l7 7m0 0l-7 7m7-7H3"/></svg></a>` +
    `</div>` +
  `</div>`;
}

function ssrRenderRegion(region, properties, isOdd, lang) {
  lang = lang || 'zh-TW';
  const bgClass = isOdd ? 'bg-gradient-to-b from-amber-50/50 to-white' : 'bg-white';
  const count = properties.length;
  let gridClass;
  if (count === 1) gridClass = 'flex justify-center';
  else if (count === 2) gridClass = 'grid grid-cols-1 md:grid-cols-2 gap-8 max-w-3xl mx-auto';
  else if (count <= 4) gridClass = `grid grid-cols-1 md:grid-cols-${count} gap-8 max-w-6xl mx-auto`;
  else gridClass = 'flex flex-wrap justify-center gap-8 max-w-6xl mx-auto';

  let cardsHtml = '';
  for (let i = 0; i < count; i++) {
    const delay = i * 0.1;
    const p = properties[i];
    const catAttr = escHtml((Array.isArray(p.categoryTags) ? p.categoryTags : []).join(','));
    const pidAttr = escHtml(p.id);
    if (count === 1) cardsHtml += `<div class="property-slot w-full max-w-sm" data-pid="${pidAttr}" data-category-tags="${catAttr}">${ssrRenderCard(p, delay, lang)}</div>`;
    else if (count >= 5) cardsHtml += `<div class="property-slot w-full md:w-[calc(33.333%-1.4rem)]" data-pid="${pidAttr}" data-category-tags="${catAttr}">${ssrRenderCard(p, delay, lang)}</div>`;
    else cardsHtml += `<div class="property-slot contents" data-pid="${pidAttr}" data-category-tags="${catAttr}">${ssrRenderCard(p, delay, lang)}</div>`;
  }

  return `<div class="py-16 lg:py-20 ${bgClass}" data-region-id="${escHtml(String(region.id))}">` +
    `<div class="container mx-auto px-4 lg:px-8">` +
      `<div class="text-center mb-14">` +
        `<span class="text-amber-500 text-sm tracking-widest uppercase mb-3 block">${escHtml(region.nameEn)}</span>` +
        `<h2 class="text-2xl md:text-3xl lg:text-4xl font-serif text-amber-900 section-title">${escHtml(region.nameZh)}</h2>` +
        (region.description ? `<p class="text-amber-600 mt-4 max-w-lg mx-auto">${escHtml(localizeField(region.description, lang))}</p>` : '') +
      `</div>` +
      `<div class="${gridClass}">${cardsHtml}</div>` +
    `</div>` +
  `</div>`;
}

function ssrRenderAllRegions(regions) {
  const activeRegions = regions.filter(r => r.properties && r.properties.length > 0);
  let html = '';
  activeRegions.forEach((region, idx) => {
    html += ssrRenderRegion(region, region.properties, idx % 2 === 0, 'zh-TW');
  });
  return html;
}

let ssrCache = null; // string | null — invalidated on property/region changes
let ssrCacheMtime = 0; // mtime of index.html when cache was built

function invalidateSSRCache() {
  ssrCache = null;
  ssrCacheMtime = 0;
  roomStatusCache.clear(); // /api/monthly/availability + /api/room-status/:id
}

// ==================== HELPERS ====================

/** Safely parse a JSON string, returning fallback (default []) on failure. */
function safeParseJSON(str, fallback = []) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch(e) { return fallback; }
}

/**
 * Fetch all regions with their nested properties and images in 3 queries total.
 * Replaces the N+1 loop pattern used in /api/regions and the SSR GET / route.
 */
function getRegionsWithProperties() {
  const regions = db.prepare('SELECT * FROM regions ORDER BY sortOrder ASC').all();
  if (regions.length === 0) return regions;

  // 1 query: all properties that belong to any of these regions
  const regionIds = regions.map(r => r.id);
  const placeholders = regionIds.map(() => '?').join(',');
  const allProps = db.prepare(
    `SELECT * FROM properties WHERE regionId IN (${placeholders}) ORDER BY createdAt ASC`
  ).all(...regionIds);

  if (allProps.length > 0) {
    // 1 query: all images for those properties
    const propIds = allProps.map(p => p.id);
    const imgPlaceholders = propIds.map(() => '?').join(',');
    const allImages = db.prepare(
      `SELECT id, propertyId, url, isLocal, filename, sortOrder, isCover
         FROM property_images
        WHERE propertyId IN (${imgPlaceholders})
        ORDER BY sortOrder`
    ).all(...propIds);

    // Group images by propertyId
    const imagesByPropId = {};
    for (const img of allImages) {
      if (!imagesByPropId[img.propertyId]) imagesByPropId[img.propertyId] = [];
      if (img.url && !img.url.startsWith('http') && !img.url.startsWith('/')) {
        img.url = '/' + img.url;
      }
      // Apply local-image cache-busting (same as getPropertyWithImages)
      if (img.isLocal && img.url) {
        try {
          const filePath = path.join(__dirname, img.url.replace(/^\//, ''));
          const mtime = Math.floor(fs.statSync(filePath).mtimeMs / 1000);
          img.url = img.url + '?' + mtime;
        } catch (e) {}
      }
      attachWebpUrl(img);
      imagesByPropId[img.propertyId].push(img);
    }

    // Attach images + parse JSON fields to each property
    for (const p of allProps) {
      p.images       = imagesByPropId[p.id] || [];
      p.quickInfo    = safeParseJSON(p.quickInfo);
      p.amenities    = safeParseJSON(p.amenities);
      p.spaceIntro   = safeParseJSON(p.spaceIntro);
      p.categoryTags = safeParseJSON(p.categoryTags);
      p.monthlyFeatures = safeParseJSON(p.monthlyFeatures);
    }
  }

  // Group properties by regionId and attach to regions
  const propsByRegion = {};
  for (const p of allProps) {
    if (!propsByRegion[p.regionId]) propsByRegion[p.regionId] = [];
    propsByRegion[p.regionId].push(p);
  }
  for (const region of regions) {
    region.properties = propsByRegion[region.id] || [];
  }

  return regions;
}

// For a local image, attach `webpUrl` (full-size) and `webpSrcset` (responsive
// widths) pointing at the WebP siblings on disk. `img.url` may already carry a
// ?mtime cache-buster, which buildWebpInfo preserves so the WebP invalidates in
// step with the original.
function attachWebpUrl(img) {
  if (!img.isLocal || !img.url) {
    img.webpUrl = null;
    img.webpSrcset = null;
    return img;
  }
  const info = buildWebpInfo(img.url, __dirname);
  img.webpUrl = info.webpUrl;
  img.webpSrcset = info.webpSrcset;
  return img;
}

// Public URL for a property_images row: leading '/', ?mtime cache-buster for
// local files (nginx caches images for a year), plus WebP variants.
function normalizeImage(img) {
  if (img.url && !img.url.startsWith('http') && !img.url.startsWith('/')) {
    img.url = '/' + img.url;
  }
  if (img.isLocal && img.url) {
    try {
      const filePath = path.join(__dirname, img.url.replace(/^\//, ''));
      const mtime = Math.floor(fs.statSync(filePath).mtimeMs / 1000);
      img.url = img.url + '?' + mtime;
    } catch (e) {}
  }
  attachWebpUrl(img);
  return img;
}

function getPropertyWithImages(prop) {
  if (!prop) return null;
  prop.images = db.prepare('SELECT id, propertyId, url, isLocal, filename, sortOrder, isCover FROM property_images WHERE propertyId = ? ORDER BY sortOrder').all(prop.id)
    .map(normalizeImage);
  prop.quickInfo    = safeParseJSON(prop.quickInfo);
  prop.amenities    = safeParseJSON(prop.amenities);
  prop.spaceIntro   = safeParseJSON(prop.spaceIntro);
  prop.categoryTags = safeParseJSON(prop.categoryTags);
  prop.monthlyFeatures = safeParseJSON(prop.monthlyFeatures);
  return prop;
}

function escHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Wrap an <img> tag in a <picture> with a WebP <source> when the image has
// WebP siblings. `img` is a property_images row decorated by attachWebpUrl
// (webpUrl / webpSrcset). Falls back to the bare <img> when no WebP exists.
function webpPicture(img, imgTag, sizes) {
  if (!img || !img.webpUrl) return imgTag;
  const srcset = img.webpSrcset || img.webpUrl;
  const sizesAttr = (img.webpSrcset && sizes) ? ` sizes="${escHtml(sizes)}"` : '';
  return `<picture><source srcset="${escHtml(srcset)}" type="image/webp"${sizesAttr}>${imgTag}</picture>`;
}

function stripHtmlForMeta(str) {
  if (!str) return '';
  return str.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
}

// Serialize an object for embedding inside an HTML <script> block. Escaping <,
// >, & to \uXXXX prevents any value (e.g. a property name containing
// "</script>") from breaking out of the script element or being parsed as HTML.
// The result is still valid JSON and parses back to the identical value.
function htmlSafeJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

// ==================== SSR: ROOM PAGES ====================
const roomTemplate = fs.readFileSync(path.join(__dirname, 'room-template.html'), 'utf-8');

// Replace the text content of an element located by its id attribute.
function setTagText(html, id, text) {
  const re = new RegExp(`(<[a-zA-Z0-9]+ id="${id}"[^>]*>)[\\s\\S]*?(</[a-zA-Z0-9]+>)`);
  return html.replace(re, (_, open, close) => open + text + close);
}

// Replace one attribute's value on an element located by its id attribute.
function setTagAttr(html, id, attr, value) {
  const re = new RegExp(`(<[a-zA-Z0-9]+ id="${id}"[^>]*\\s${attr}=")[^"]*(")`);
  return html.replace(re, (_, pre, post) => pre + escHtml(value) + post);
}

function pickLangSSR(row, field, lang) {
  const LANG_KEY = { 'zh-TW': 'zh', 'ja': 'ja', 'en': 'en' };
  const v = row[field + '_' + LANG_KEY[lang]];
  if (v && String(v).trim()) return v;
  const pk = LANG_KEY[row.primaryLang || 'zh-TW'];
  return row[field + '_' + pk] || '';
}

// ==================== SSR: BLOG POST PAGES ====================
const blogPostTemplate = fs.readFileSync(path.join(__dirname, 'blog-post.html'), 'utf-8');

app.get('/rooms/:id.html', (req, res) => {
  const propertyId = req.params.id;
  const prop = db.prepare('SELECT * FROM properties WHERE id = ?').get(propertyId);

  if (!prop) {
    res.status(404).send(`<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <!-- Google tag (gtag.js) -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=G-JPPCC617C9"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());

    gtag('config', 'G-JPPCC617C9');
  </script>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>找不到此房源 | 大阪旅行日民宿</title>
  <meta name="robots" content="noindex">
  <script src="https://cdn.tailwindcss.com"></script>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@400;600;700&family=Noto+Serif+TC:wght@400;700&display=swap" rel="stylesheet">
</head>
<body style="font-family:'Noto Sans TC',sans-serif;background:#FFFBF7;color:#2D1810;">
  <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center;padding:2rem;">
    <div>
      <p style="font-size:5rem;margin-bottom:1rem;">🏠</p>
      <h1 style="font-family:'Noto Serif TC',serif;font-size:2rem;color:#8B4513;margin-bottom:0.5rem;">找不到此房源</h1>
      <p style="color:#6B5344;margin-bottom:2rem;">您要找的頁面不存在，可能已移除或網址有誤。</p>
      <a href="/" style="display:inline-block;padding:14px 28px;background:linear-gradient(135deg,#8B4513,#A0522D);color:white;border-radius:12px;text-decoration:none;font-weight:600;">返回首頁瀏覽房源</a>
    </div>
  </div>
</body>
</html>`);
    return;
  }

  const p = getPropertyWithImages(prop);
  const coverImg = p.images && p.images.find(img => img.isCover);
  const coverImage = coverImg ? coverImg.url : '';
  const fullCoverUrl = coverImage ? (coverImage.startsWith('http') ? coverImage : `${SITE_URL}/${coverImage}`) : '';
  const pageUrl = `${SITE_URL}/rooms/${propertyId}.html`;

  // Build meta description (always zh-TW for SEO)
  const _nameZh = localizeField(p.name, 'zh-TW');
  const _transportInfoZh = localizeField(p.transportInfo, 'zh-TW');
  const _introductionZh = localizeField(p.introduction, 'zh-TW');
  const descParts = [];
  if (_nameZh) descParts.push(_nameZh);
  if (p.regionZh) descParts.push(`位於大阪${p.regionZh}`);
  if (_transportInfoZh) descParts.push(_transportInfoZh);
  if (p.capacity) descParts.push(p.capacity);
  const introSnippet = _introductionZh ? stripHtmlForMeta(_introductionZh).substring(0, 100) : '';
  if (introSnippet) descParts.push(introSnippet);
  const metaDescription = descParts.join('。').substring(0, 160);

  // Build amenities text for structured data
  const amenityList = (p.amenities || []).join(', ');

  // JSON-LD structured data (always zh-TW for SEO)
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "LodgingBusiness",
    "name": _nameZh,
    "description": metaDescription,
    "url": pageUrl,
    "image": fullCoverUrl,
    "address": {
      "@type": "PostalAddress",
      "streetAddress": localizeField(p.address, 'zh-TW') || '',
      "addressLocality": "大阪市",
      "addressRegion": "大阪府",
      "addressCountry": "JP"
    },
    // No "geo" node until GMB registration yields official coordinates — a
    // GeoCoordinates without latitude/longitude is invalid and Google flags it,
    // which is worse than omitting it. Matches the homepage LodgingBusiness.
    "checkinTime": p.checkIn || "15:00",
    "checkoutTime": p.checkOut || "10:00",
    "amenityFeature": (p.amenities || []).map(a => ({
      "@type": "LocationFeatureSpecification",
      "name": a,
      "value": true
    })),
    "potentialAction": p.airbnbUrl ? {
      "@type": "ReserveAction",
      "target": {
        "@type": "EntryPoint",
        "urlTemplate": p.airbnbUrl
      },
      "result": {
        "@type": "LodgingReservation",
        "name": `預訂 ${_nameZh}`
      }
    } : undefined
  };

  // BreadcrumbList
  const breadcrumbLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    "itemListElement": [
      { "@type": "ListItem", "position": 1, "name": "首頁", "item": SITE_URL },
      { "@type": "ListItem", "position": 2, "name": p.regionZh || "房源", "item": `${SITE_URL}/#properties` },
      { "@type": "ListItem", "position": 3, "name": _nameZh, "item": pageUrl }
    ]
  };

  // Build SSR content (visible to crawlers even without JS; always zh-TW)
  const _addressZh = localizeField(p.address, 'zh-TW');
  const ssrContent = `
    <noscript>
      <article class="container mx-auto px-4 py-20 max-w-4xl">
        <h1 class="text-3xl font-bold text-amber-900 mb-4">${escHtml(_nameZh)}</h1>
        ${p.regionZh ? `<p class="text-amber-600 mb-2">地區：${escHtml(p.regionZh)}</p>` : ''}
        ${_transportInfoZh ? `<p class="text-amber-700 mb-4">${escHtml(_transportInfoZh)}</p>` : ''}
        ${p.capacity ? `<p class="mb-2">容納人數：${escHtml(p.capacity)}</p>` : ''}
        ${_addressZh ? `<p class="mb-2">地址：${escHtml(_addressZh)}</p>` : ''}
        ${coverImage ? `<img src="${escHtml(coverImage)}" alt="${escHtml(_nameZh)} - 大阪民宿" style="max-width:100%;height:auto;">` : ''}
        ${_introductionZh ? `<div class="mt-6"><h2 class="text-xl font-bold mb-2">房源介紹</h2><p>${escHtml(_introductionZh)}</p></div>` : ''}
        ${amenityList ? `<div class="mt-4"><h2 class="text-xl font-bold mb-2">設備服務</h2><p>${escHtml(amenityList)}</p></div>` : ''}
        ${p.airbnbUrl ? `<div class="mt-6"><a href="${escHtml(p.airbnbUrl)}" rel="noopener" class="btn-primary">立即預訂</a></div>` : ''}
      </article>
    </noscript>`;

  // Inject into template
  const seoHead = `
  <title>${escHtml(_nameZh)} | 大阪旅行日民宿 OSAKA TRAVELDAYS</title>
  <meta name="description" content="${escHtml(metaDescription)}">
  <link rel="canonical" href="${pageUrl}">

  <!-- Open Graph -->
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escHtml(_nameZh)} | 大阪旅行日民宿">
  <meta property="og:description" content="${escHtml(metaDescription)}">
  ${fullCoverUrl ? `<meta property="og:image" content="${escHtml(fullCoverUrl)}">` : ''}
  <meta property="og:url" content="${pageUrl}">
  <meta property="og:site_name" content="大阪旅行日民宿 OSAKA TRAVELDAYS">
  <meta property="og:locale" content="zh_TW">

  <!-- Twitter Card -->
  <meta name="twitter:card" content="${fullCoverUrl ? 'summary_large_image' : 'summary'}">
  <meta name="twitter:title" content="${escHtml(_nameZh)} | 大阪旅行日民宿">
  <meta name="twitter:description" content="${escHtml(metaDescription)}">
  ${fullCoverUrl ? `<meta name="twitter:image" content="${escHtml(fullCoverUrl)}">` : ''}

  <!-- Structured Data -->
  <script type="application/ld+json">${htmlSafeJson(jsonLd)}</script>
  <script type="application/ld+json">${htmlSafeJson(breadcrumbLd)}</script>`;

  // Replace in template
  let html = roomTemplate;
  // Replace the title tag
  html = html.replace(/<title>[^<]*<\/title>/, seoHead);
  // Inject SSR content after the loading div
  html = html.replace('</main>', ssrContent + '\n  </main>');
  // Monthly-stay mode (?monthly=1, linked from /monthly): only when this room is
  // in the admin's monthly.items list. Swaps the booking box for the admin-set
  // monthly price + LINE/WhatsApp contact — no Airbnb anywhere in this flow.
  const monthlyItem = req.query.monthly
    ? getMonthlyItems().find(it => it.propertyId === propertyId) || null
    : null;
  // Inject mobile booking bar (SSR — no JS dependency)
  {
    const trackUrl = p.airbnbUrl ? p.airbnbUrl + (p.airbnbUrl.includes('?') ? '&' : '?') + 'utm_source=osaka-traveldays&utm_medium=website&utm_campaign=room-page' : '';
    const iconAirbnb = `<span class="booking-icon" style="background:#FF5A5F"><svg style="width:18px;height:18px" fill="#fff" viewBox="0 0 24 24"><path d="M12 2C7 2 3 6 3 11c0 3 1.5 5.5 3.5 7C8 19.5 10 22 12 22s4-2.5 5.5-4c2-1.5 3.5-4 3.5-7 0-5-4-9-9-9zm0 13.5c-2 0-3.5-1.5-3.5-3.5S10 8.5 12 8.5s3.5 1.5 3.5 3.5-1.5 3.5-3.5 3.5z"/></svg></span>`;
    const iconLine = `<span class="booking-icon" style="background:#06C755"><svg style="width:18px;height:18px" fill="#fff" viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 5.68 2 10.2c0 4.05 3.56 7.44 8.37 8.08.33.07.77.22.89.5.1.26.07.66.03.93l-.14.88c-.04.26-.21 1.02.89.56 1.1-.46 5.93-3.5 8.1-5.98C21.66 13.6 22 11.97 22 10.2 22 5.68 17.52 2 12 2z"/></svg></span>`;
    const iconWa = `<span class="booking-icon" style="background:#25D366"><svg style="width:18px;height:18px" fill="#fff" viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12c0 1.84.5 3.57 1.38 5.06L2 22l5.06-1.37C8.47 21.5 10.17 22 12 22c5.52 0 10-4.48 10-10S17.52 2 12 2z"/></svg></span>`;
    const chevron = `<svg class="booking-arrow" style="width:14px;height:14px" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/></svg>`;
    const iconDates = `<span class="booking-icon" style="background:#16a34a"><svg style="width:18px;height:18px" fill="none" stroke="#fff" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7V3m8 4V3M3 11h18M5 5h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z"/></svg></span>`;
    // Opens this room's 房間狀態 calendar. Monthly pages always offer it, like their
    // sidebar; nightly pages only with iCal, or every day would look free
    const datesBtnFor = (i18nKey, label, gtag) =>
      `<button type="button" class="booking-btn" onclick="openRoomStatus()" data-gtag-label="${gtag}">${iconDates}<span class="booking-label" data-i18n-room="${i18nKey}">${label}</span>${chevron}</button>`;
    const datesBtn = monthlyItem
      ? datesBtnFor('rsOpen', '房間狀態', 'room_status_monthly_mobile')
      : p.ical_url ? datesBtnFor('bookingDatesTitle', '選擇日期', 'room_status_booking_menu') : '';
    const airbnbBtn = p.airbnbUrl
      ? `<a href="${escHtml(trackUrl)}" target="_blank" rel="noopener" class="booking-btn airbnb-cta">${iconAirbnb}<span class="booking-label">線上預約</span>${chevron}</a>`
      : '';
    const lineBtn = `<a href="https://lin.ee/YDEZNOL" target="_blank" rel="noopener" class="booking-btn" data-gtag-label="line_booking">${iconLine}<span class="booking-label">LINE專人客服訂房</span>${chevron}</a>`;
    const waBtn = `<a href="https://wa.me/+819054076414" target="_blank" rel="noopener" class="booking-btn" data-gtag-label="whatsapp_booking">${iconWa}<span class="booking-label">電話·WhatsApp預約</span>${chevron}</a>`;
    // Monthly mode: the sidebar's 租屋需求登記 button is hidden on phones, so the bar offers it too
    // (room-template's setLanguage keeps its label and area in step with the page language)
    const iconForm = `<span class="booking-icon" style="background:#16a34a"><svg style="width:18px;height:18px" fill="none" stroke="#fff" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/></svg></span>`;
    const registerBtn = `<a href="/monthly?register=1&amp;area=${encodeURIComponent(p.regionZh || '')}" id="mobileRegisterBtn" class="booking-btn" data-gtag-label="rental_request_room_mobile">${iconForm}<span class="booking-label" id="mobileRegisterLabel">租屋需求登記</span>${chevron}</a>`;
    const mobileBarHtml = `<div id="mobileBookingBar" class="mobile-booking-bar booking-wrapper" style="flex-direction:column;align-items:stretch;padding:0;background:transparent;border-top:none;box-shadow:none;">` +
      `<div class="booking-popup" style="bottom:100%;top:auto;margin:0 0 8px 0;">${datesBtn}${monthlyItem ? registerBtn : airbnbBtn}${lineBtn}${waBtn}</div>` +
      `<button type="button" class="booking-primary" onclick="toggleBookingPopup(this)" style="border-radius:0;${monthlyItem ? 'background:linear-gradient(135deg,#16a34a,#15803d);border-color:#15803d;' : ''}">` +
      `<span id="mobileBookingBarText">${monthlyItem ? '月租洽詢 ¥' + monthlyItem.price.toLocaleString('en-US') + ' / 月' : '立即預訂'}</span>` +
      `<svg style="width:16px;height:16px" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 15l7-7 7 7"/></svg>` +
      `</button></div>`;
    html = html.replace('<!-- MOBILE_BOOKING_BAR_PLACEHOLDER -->', mobileBarHtml);
  }
  // Inject full multilingual property data for client-side language switching
  const propDataScript = `<script>window.__PROPERTY_DATA = ${htmlSafeJson(p)};</script>`;
  // __MONTHLY must exist before the template's main script runs, so it goes in <head>
  // Monthly mode also swaps the page background to the /monthly light-green theme
  // (in <head> so it never flashes the beige default)
  const monthlyStyle = monthlyItem
    ? '<style>:root{--color-bg:#f7fdf9}section.from-amber-50{background-image:linear-gradient(to bottom,#dcfce7,#f7fdf9)!important}section.bg-amber-50\\/50{background-color:#f0fdf4!important}</style>\n'
    : '';
  html = html.replace('</head>', `<script>window.__MONTHLY = ${htmlSafeJson(monthlyItem)};</script>\n${monthlyStyle}</head>`);
  html = html.replace('</body>', propDataScript + '\n</body>');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Surrogate-Control', 'no-store');
  res.setHeader('X-Accel-Expires', '0');
  res.send(html);
});

// ==================== SEO: SITEMAP & ROBOTS ====================
// (Must be BEFORE static middleware so Express doesn't 404 on these)

// AI / LLM crawlers we explicitly welcome (GEO - generative engine optimisation).
// Being cited by ChatGPT / Perplexity / Claude when someone asks "大阪包棟民宿推薦"
// is free distribution, so we opt in rather than rely on the catch-all group.
// NOTE: robots.txt has no rule inheritance - a named User-agent group ignores the
// `*` group entirely, so every group below must repeat the Disallow lines.
const AI_CRAWLERS = [
  'GPTBot',          // OpenAI - model training
  'OAI-SearchBot',   // OpenAI - ChatGPT Search index
  'ChatGPT-User',    // OpenAI - live fetch on user request
  'ClaudeBot',       // Anthropic - crawler
  'Claude-Web',      // Anthropic - live fetch
  'anthropic-ai',    // Anthropic - legacy token
  'PerplexityBot',   // Perplexity - index
  'Perplexity-User', // Perplexity - live fetch
  'Google-Extended', // Google - Gemini / AI Overviews grounding
  'Applebot-Extended',
  'Bingbot',
  'CCBot',           // Common Crawl - feeds many open models
  'Meta-ExternalAgent',
  'Bytespider'
];

app.get('/robots.txt', (req, res) => {
  const siteUrl = SITE_URL;
  const disallow = 'Disallow: /admin.html\nDisallow: /api/';
  const groups = ['User-agent: *\nAllow: /\n' + disallow];
  for (const bot of AI_CRAWLERS) {
    groups.push(`User-agent: ${bot}\nAllow: /\n${disallow}`);
  }
  res.type('text/plain');
  res.send(`${groups.join('\n\n')}

Sitemap: ${siteUrl}/sitemap.xml
LLM-Content: ${siteUrl}/llms.txt
`);
});

// llms.txt (https://llmstxt.org) - a plain-text digest for AI assistants.
// Sitemaps tell a crawler *where* pages are; this tells a model *what we are* in
// a form it can lift facts from without parsing our Tailwind-heavy HTML. Built
// from the DB so it never drifts from the live site the way a static file would.
app.get('/llms.txt', (req, res) => {
  const siteUrl = SITE_URL;
  const L = (v) => localizeField(v, 'zh-TW') || '';
  const setting = (key, fallback) => {
    try {
      const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(key);
      return row ? (L(JSON.parse(row.value)) || fallback) : fallback;
    } catch { return fallback; }
  };

  const properties = db.prepare(
    'SELECT id, name, regionZh, capacity, transportInfo, nearestStation FROM properties ORDER BY regionZh, id'
  ).all();
  const posts = db.prepare(
    "SELECT slug, title_zh, excerpt_zh FROM blog_posts WHERE status = 'published' ORDER BY publishedAt DESC"
  ).all();

  const lines = [];
  lines.push('# 大阪旅行日民宿 OSAKA TRAVELDAYS');
  lines.push('');
  lines.push('> 大阪各區精選包棟民宿與公寓式住宿，由 ' + setting('footer.company', 'DAIDODO合同会社') +
             ' 營運。主打大正區、心齋橋、難波、西九條等鄰近車站地段，適合家庭旅遊與團體整棟入住，' +
             '提供中文客服。另有關西包車與機場接送服務。');
  lines.push('');

  lines.push('## 基本資訊');
  lines.push('');
  lines.push('- 營運公司：' + setting('footer.company', 'DAIDODO合同会社'));
  lines.push('- 公司地址：' + setting('footer.address', '大阪市中央区上本町西3−3−２'));
  lines.push('- LINE：' + setting('footer.line', '@fgk8695x'));
  lines.push('- Email：' + setting('footer.email', 'support@traveldays.jp'));
  lines.push('- 入住時間：15:00　退房時間：10:00');
  lines.push('- 行李寄放：退房後僅可寄放至當日下午 1 點');
  lines.push('- 訂房方式：透過 Airbnb，或以 LINE / Email 直接聯繫（最少 2 晚）');
  lines.push('- 服務語言：繁體中文、日本語、English');
  lines.push('');

  lines.push('## 主要頁面');
  lines.push('');
  lines.push(`- [首頁 — 房源總覽](${siteUrl}/)：依地區瀏覽全部房源`);
  lines.push(`- [包車服務](${siteUrl}/charter)：關西一日遊貸切包車、關空機場接送，7 人座休旅車配中文司導`);
  lines.push(`- [部落格](${siteUrl}/blog)：大阪住宿、交通與景點指南`);
  lines.push(`- [房東合作](${siteUrl}/become-host.html)：房源託管、清潔與經營一站式服務`);
  lines.push(`- [隱私政策](${siteUrl}/privacy.html)`);
  lines.push(`- [使用條款](${siteUrl}/terms.html)`);
  lines.push('');

  lines.push(`## 房源（共 ${properties.length} 間）`);
  lines.push('');
  for (const p of properties) {
    const desc = [p.regionZh, L(p.transportInfo), p.capacity].filter(Boolean).join('・');
    lines.push(`- [${L(p.name)}](${siteUrl}/rooms/${encodeURIComponent(p.id)}.html)：${desc}`);
  }
  lines.push('');

  if (posts.length) {
    lines.push('## 部落格文章');
    lines.push('');
    for (const b of posts) {
      const desc = b.excerpt_zh ? stripHtmlForMeta(b.excerpt_zh).substring(0, 120) : '';
      lines.push(`- [${b.title_zh || b.slug}](${siteUrl}/blog/${encodeURIComponent(b.slug)})` + (desc ? `：${desc}` : ''));
    }
    lines.push('');
  }

  res.type('text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.send(lines.join('\n'));
});

app.get('/sitemap.xml', (req, res) => {
  const siteUrl = SITE_URL;
  const properties = db.prepare('SELECT id, updatedAt FROM properties ORDER BY updatedAt DESC').all();
  const posts = db.prepare(
    "SELECT slug, title_zh, title_ja, title_en, COALESCE(publishedAt, updatedAt) AS lastmod " +
    "FROM blog_posts WHERE status = 'published' ORDER BY publishedAt DESC"
  ).all();
  const today = new Date().toISOString().split('T')[0];

  // Helper: emit a <url> with hreflang alternates
  const xhtmlNs = ' xmlns:xhtml="http://www.w3.org/1999/xhtml"';
  function emitUrl(loc, lastmod, changefreq, priority, alternates) {
    let s = `  <url>\n    <loc>${loc}</loc>\n`;
    if (lastmod) s += `    <lastmod>${lastmod}</lastmod>\n`;
    if (changefreq) s += `    <changefreq>${changefreq}</changefreq>\n`;
    if (priority) s += `    <priority>${priority}</priority>\n`;
    if (alternates) {
      for (const [hreflang, href] of alternates) {
        s += `    <xhtml:link rel="alternate" hreflang="${hreflang}" href="${href}"/>\n`;
      }
    }
    s += `  </url>\n`;
    return s;
  }
  // Build hreflang alternates for a base URL: /, /charter, /blog, /blog/:slug etc.
  function langAlternates(pathPart) {
    const base = siteUrl + pathPart;
    return [
      ['zh-TW',     base + (pathPart.includes('?') ? '&' : '?') + 'lang=zh-TW'],
      ['ja',        base + (pathPart.includes('?') ? '&' : '?') + 'lang=ja'],
      ['en',        base + (pathPart.includes('?') ? '&' : '?') + 'lang=en'],
      ['x-default', base]
    ];
  }

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${xhtmlNs}>\n`;

  // Homepage + main pages
  xml += emitUrl(`${siteUrl}/`,                    today, 'weekly', '1.0', langAlternates('/'));
  xml += emitUrl(`${siteUrl}/charter`,             today, 'monthly','0.8', langAlternates('/charter'));
  xml += emitUrl(`${siteUrl}/become-host.html`,    today, 'monthly','0.6', langAlternates('/become-host.html'));
  xml += emitUrl(`${siteUrl}/blog`,                today, 'daily',  '0.9', langAlternates('/blog'));
  xml += emitUrl(`${siteUrl}/privacy.html`,        today, 'yearly', '0.2', langAlternates('/privacy.html'));
  xml += emitUrl(`${siteUrl}/terms.html`,          today, 'yearly', '0.2', langAlternates('/terms.html'));

  // Blog posts (only languages where the post has a title)
  for (const p of posts) {
    const lastmod = p.lastmod ? String(p.lastmod).split(' ')[0] : today;
    const loc = `${siteUrl}/blog/${encodeURIComponent(p.slug)}`;
    const alternates = [];
    if (p.title_zh) alternates.push(['zh-TW', `${loc}?lang=zh-TW`]);
    if (p.title_ja) alternates.push(['ja',    `${loc}?lang=ja`]);
    if (p.title_en) alternates.push(['en',    `${loc}?lang=en`]);
    alternates.push(['x-default', loc]);
    xml += emitUrl(loc, lastmod, 'monthly', '0.7', alternates);
  }

  // Property pages
  for (const p of properties) {
    const lastmod = p.updatedAt ? p.updatedAt.split(' ')[0] : today;
    xml += emitUrl(`${siteUrl}/rooms/${encodeURIComponent(p.id)}.html`, lastmod, 'weekly', '0.8');
  }

  xml += '</urlset>';

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  // Short TTL so new blog posts / properties appear in the sitemap quickly
  // instead of being stuck behind Varnish's long default cache.
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.send(xml);
});

// ==================== HOMEPAGE SSR ====================

app.get('/', (req, res) => {
  try {
    // Invalidate cache if index.html has been modified since last build
    const indexPath = path.join(__dirname, 'index.html');
    const currentMtime = fs.statSync(indexPath).mtimeMs;
    if (ssrCache && currentMtime !== ssrCacheMtime) {
      ssrCache = null;
    }

    if (!ssrCache) {
      const regions = getRegionsWithProperties();

      const propertiesHtml = ssrRenderAllRegions(regions);
      const totalProps = regions.reduce((n, r) => n + (r.properties ? r.properties.length : 0), 0);
      const activeRegionCount = regions.filter(r => r.properties && r.properties.length > 0).length;

      const regionsSummary = regions
        .filter(r => r.properties && r.properties.length > 0)
        .map(r => ({ id: r.id, nameZh: r.nameZh, nameEn: r.nameEn }));

      let pageHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

      pageHtml = pageHtml.replace(
        '<!-- SSR_PROPERTIES_PLACEHOLDER -->',
        propertiesHtml
      );

      pageHtml = pageHtml.replace(
        /(<p id="statProperties"[^>]*>)\d+(<\/p>)/,
        `$1${totalProps}$2`
      );
      pageHtml = pageHtml.replace(
        /(<p id="statRegions"[^>]*>)\d+(<\/p>)/,
        `$1${activeRegionCount}$2`
      );

      const hydrationScript = `<script>window.__SSR_REGIONS=${JSON.stringify(regionsSummary)};<\/script>`;
      pageHtml = pageHtml.replace('</body>', hydrationScript + '\n</body>');

      ssrCache = pageHtml;
      ssrCacheMtime = currentMtime;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('X-Accel-Expires', '0');
    res.send(ssrCache);
  } catch (err) {
    console.error('SSR error:', err.message);
    res.sendFile(path.join(__dirname, 'index.html'), (sendErr) => {
      if (sendErr && !res.headersSent) {
        console.error('SSR fallback sendFile failed:', sendErr.message);
        res.status(500).type('text/plain').send('Internal Server Error');
      }
    });
  }
});

// ==================== STATIC FILES ====================

// Cache headers for static assets
app.use('/images', express.static(path.join(__dirname, 'images'), {
  maxAge: '7d',
  immutable: true
}));

app.use(express.static(__dirname, {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// Retired standalone charter landing page -> consolidated into /charter.
// Kept as a 301 so any externally shared link (LINE/social) still lands somewhere
// and passes its link equity on instead of 404ing.
app.get('/traveldays-osaka-charter-booking.html', (req, res) => {
  res.redirect(301, '/charter');
});

// Pretty URL for charter service page
// Use private, no-store so Varnish/CDN bypasses caching (admin-editable content)
app.get('/charter', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(path.join(__dirname, 'charter.html'));
});

// Monthly-stay listing page (admin-editable, bypass cache)
app.get('/monthly', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(path.join(__dirname, 'monthly.html'));
});

// Blog list page (admin-editable, bypass cache)
app.get('/blog', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.sendFile(path.join(__dirname, 'blog.html'));
});

// SSR: single blog post — the client-rendered version left title/description/
// canonical blank and the article body empty until JS ran, so every post looked
// identical (and empty) to a crawler's first pass. Inject real per-post <head>
// tags + JSON-LD + a <noscript> body fallback server-side, same pattern as the
// room pages above. Client JS still re-renders on load for language switching.
app.get('/blog/:slug', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');

  const row = db.prepare(
    `SELECT p.*, c.slug AS categorySlug,
            c.name_zh AS categoryName_zh, c.name_ja AS categoryName_ja, c.name_en AS categoryName_en
       FROM blog_posts p
       LEFT JOIN blog_categories c ON p.categoryId = c.id
      WHERE p.slug = ? AND p.status = 'published'`
  ).get(req.params.slug);

  if (!row) {
    res.status(404).send(`<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>找不到此篇文章 | 大阪旅行日民宿</title>
  <meta name="robots" content="noindex">
  <script src="https://cdn.tailwindcss.com"></script>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@400;600;700&family=Noto+Serif+TC:wght@400;700&display=swap" rel="stylesheet">
</head>
<body style="font-family:'Noto Sans TC',sans-serif;background:#FFFBF7;color:#2D1810;">
  <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center;padding:2rem;">
    <div>
      <h1 style="font-family:'Noto Serif TC',serif;font-size:2rem;color:#8B4513;margin-bottom:0.5rem;">找不到此篇文章</h1>
      <p style="color:#6B5344;margin-bottom:2rem;">此網址可能已失效或文章已被移除。</p>
      <a href="/blog" style="display:inline-block;padding:14px 28px;background:linear-gradient(135deg,#8B4513,#A0522D);color:white;border-radius:12px;text-decoration:none;font-weight:600;">返回部落格</a>
    </div>
  </div>
</body>
</html>`);
    return;
  }

  const lang = 'zh-TW';
  const title = pickLangSSR(row, 'title', lang) || row.slug;
  const body = pickLangSSR(row, 'body', lang) || '';
  const excerpt = pickLangSSR(row, 'excerpt', lang) || '';
  const metaDesc = (row.metaDesc_zh && row.metaDesc_zh.trim())
                 || excerpt
                 || stripHtmlForMeta(body.replace(/<[^>]*>/g, ' ')).substring(0, 160)
                 || '';
  const catName = row.categoryName_zh || '';
  const date = row.publishedAt ? row.publishedAt.split(' ')[0] : '';
  const url = `${SITE_URL}/blog/${encodeURIComponent(row.slug)}`;
  const cover = row.coverImage || '';
  const ogImage = cover && cover.startsWith('/') ? SITE_URL + cover : (cover || (SITE_URL + '/images/hero.jpg'));

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: title,
    description: metaDesc,
    image: [ogImage],
    author: { "@type": "Organization", name: "DAIDODO合同会社" },
    publisher: {
      "@type": "Organization",
      name: "大阪旅行日民宿 OSAKA TRAVELDAYS",
      logo: { "@type": "ImageObject", url: `${SITE_URL}/images/logo.png` }
    },
    datePublished: row.publishedAt ? row.publishedAt.replace(' ', 'T') : undefined,
    dateModified: row.updatedAt ? row.updatedAt.replace(' ', 'T') : undefined,
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
    articleSection: catName || undefined,
    inLanguage: lang
  };

  const breadcrumbLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "首頁", item: SITE_URL },
      { "@type": "ListItem", position: 2, name: "部落格", item: `${SITE_URL}/blog` },
      { "@type": "ListItem", position: 3, name: title, item: url }
    ]
  };

  let html = blogPostTemplate;
  html = setTagText(html, 'pageTitle', escHtml(title + ' | 大阪旅行日民宿'));
  html = setTagAttr(html, 'metaDescription', 'content', metaDesc);
  html = setTagAttr(html, 'canonicalLink', 'href', url);
  html = setTagAttr(html, 'hreflangZh', 'href', row.title_zh ? `${url}?lang=zh-TW` : url);
  html = setTagAttr(html, 'hreflangJa', 'href', row.title_ja ? `${url}?lang=ja` : url);
  html = setTagAttr(html, 'hreflangEn', 'href', row.title_en ? `${url}?lang=en` : url);
  html = setTagAttr(html, 'hreflangDef', 'href', url);
  html = setTagAttr(html, 'ogTitle', 'content', title);
  html = setTagAttr(html, 'ogDescription', 'content', metaDesc);
  html = setTagAttr(html, 'ogUrl', 'content', url);
  html = setTagAttr(html, 'ogImage', 'content', ogImage);
  html = setTagAttr(html, 'twTitle', 'content', title);
  html = setTagAttr(html, 'twDescription', 'content', metaDesc);
  html = setTagAttr(html, 'twImage', 'content', ogImage);
  html = setTagText(html, 'ldjson', htmlSafeJson(jsonLd));
  html = html.replace('</head>', `<script type="application/ld+json">${htmlSafeJson(breadcrumbLd)}</script>\n</head>`);

  // SSR fallback content — visible to crawlers/parsers that don't execute JS.
  // The stored body HTML is already sanitized at the write boundary (see
  // sanitize-html usage on the blog POST/PUT routes), same trust boundary the
  // client-side innerHTML assignment relies on.
  const ssrContent = `
    <noscript>
      <article class="container mx-auto px-4 py-20 max-w-3xl">
        <h1 class="text-3xl font-bold text-amber-900 mb-4">${escHtml(title)}</h1>
        ${catName ? `<p class="text-amber-600 mb-2">${escHtml(catName)}</p>` : ''}
        ${date ? `<p class="text-amber-700 mb-4">${escHtml(date)}</p>` : ''}
        ${cover ? `<img src="${escHtml(cover)}" alt="${escHtml(title)}" style="max-width:100%;height:auto;">` : ''}
        <div class="mt-6">${body}</div>
      </article>
    </noscript>`;
  html = html.replace('</main>', ssrContent + '\n  </main>');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// ==================== API ROUTES ====================

// ---- LOGIN ----
app.post('/api/login', (req, res) => {
  if (safeEqual(req.body && req.body.password, ADMIN_PASSWORD)) {
    res.json({ token: ADMIN_TOKEN });
  } else {
    res.status(401).json({ error: '密碼錯誤' });
  }
});

// ---- REGIONS ----

// List all regions with nested properties
app.get('/api/regions', (req, res) => {
  res.json(getRegionsWithProperties());
});

// Create or update region
app.post('/api/regions', requireAuth, (req, res) => {
  const { id, nameZh, nameEn, description } = req.body;
  if (!nameZh) return res.status(400).json({ error: 'nameZh is required' });

  if (id) {
    db.prepare('UPDATE regions SET nameZh=?, nameEn=?, description=? WHERE id=?').run(nameZh, nameEn || '', description || '', id);
    const updated = db.prepare('SELECT * FROM regions WHERE id = ?').get(id);
    invalidateSSRCache();
    return res.json(updated);
  } else {
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sortOrder), -1) as m FROM regions').get().m;
    const info = db.prepare('INSERT INTO regions (nameZh, nameEn, description, sortOrder) VALUES (?,?,?,?)').run(nameZh, nameEn || '', description || '', maxOrder + 1);
    const created = db.prepare('SELECT * FROM regions WHERE id = ?').get(info.lastInsertRowid);
    invalidateSSRCache();
    return res.json(created);
  }
});

// Move region up or down
app.put('/api/regions/:id/move', requireAuth, (req, res) => {
  const { direction } = req.body;
  if (!['up', 'down'].includes(direction)) return res.status(400).json({ error: 'direction must be "up" or "down"' });
  const regionId = parseInt(req.params.id);
  const allRegions = db.prepare('SELECT id, sortOrder FROM regions ORDER BY sortOrder ASC').all();
  const idx = allRegions.findIndex(r => r.id === regionId);
  if (idx === -1) return res.status(404).json({ error: 'Region not found' });

  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= allRegions.length) return res.json({ success: true }); // no-op

  const swapRegion = allRegions[swapIdx];
  const currentRegion = allRegions[idx];

  db.transaction(() => {
    db.prepare('UPDATE regions SET sortOrder = ? WHERE id = ?').run(swapRegion.sortOrder, currentRegion.id);
    db.prepare('UPDATE regions SET sortOrder = ? WHERE id = ?').run(currentRegion.sortOrder, swapRegion.id);
  })();

  invalidateSSRCache();
  res.json({ success: true });
});

// Delete region
app.delete('/api/regions/:id', requireAuth, (req, res) => {
  const regionId = parseInt(req.params.id);
  const count = db.prepare('SELECT COUNT(*) as c FROM properties WHERE regionId = ?').get(regionId).c;
  if (count > 0) return res.status(400).json({ error: `此區域還有 ${count} 個房源，請先移除房源再刪除區域` });

  db.prepare('DELETE FROM regions WHERE id = ?').run(regionId);
  invalidateSSRCache();
  res.json({ success: true });
});

// ---- PROPERTIES ----

// List all properties
app.get('/api/properties', (req, res) => {
  const props = db.prepare('SELECT * FROM properties ORDER BY updatedAt DESC').all();
  if (props.length > 0) {
    const ids = props.map(p => p.id);
    const placeholders = ids.map(() => '?').join(',');
    const allImages = db.prepare(
      `SELECT id, propertyId, url, isLocal, filename, sortOrder, isCover FROM property_images WHERE propertyId IN (${placeholders}) ORDER BY sortOrder`
    ).all(...ids);
    const imagesByPropId = {};
    for (const img of allImages) {
      if (!imagesByPropId[img.propertyId]) imagesByPropId[img.propertyId] = [];
      if (img.url && !img.url.startsWith('http') && !img.url.startsWith('/')) {
        img.url = '/' + img.url;
      }
      if (img.isLocal && img.url) {
        try {
          const filePath = path.join(__dirname, img.url.replace(/^\//, ''));
          const mtime = Math.floor(fs.statSync(filePath).mtimeMs / 1000);
          img.url = img.url + '?' + mtime;
        } catch (e) {}
      }
      attachWebpUrl(img);
      imagesByPropId[img.propertyId].push(img);
    }
    for (const p of props) {
      p.images     = imagesByPropId[p.id] || [];
      p.quickInfo  = safeParseJSON(p.quickInfo);
      p.amenities  = safeParseJSON(p.amenities);
      p.spaceIntro = safeParseJSON(p.spaceIntro);
    }
  }
  res.json(props);
});

// Get single property
app.get('/api/properties/:id', (req, res) => {
  const prop = db.prepare('SELECT * FROM properties WHERE id = ?').get(req.params.id);
  if (!prop) return res.status(404).json({ error: 'Not found' });
  res.json(getPropertyWithImages(prop));
});

// Get availability (blocked dates) from Airbnb iCal
const ICAL_TTL_MS = 30000; // 30 seconds

// Single-flight de-duplication: collapse concurrent iCal fetches for the same
// property into ONE network request. Without this, every request that arrives
// while the cache is expired fires its own fetch and races on INSERT OR REPLACE
// (last-write-wins could overwrite fresh data with a slower/older response, and
// it needlessly hammers the upstream iCal feed). The background refresher routes
// through here too, so it can't race a user request either.
const inflightIcal = new Map(); // property_id -> Promise<blockedDates>
const getIcalCacheRow = db.prepare('SELECT blocked_dates, fetched_at FROM ical_cache WHERE property_id = ?');
function fetchAndCacheIcal(id, icalUrl, timeoutMs) {
  const existing = inflightIcal.get(id);
  if (existing) return existing;
  const p = (async () => {
    const response = await fetch(icalUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error('iCal fetch failed: ' + response.status);
    const text = await response.text();
    const blockedDates = parseIcal(text);
    db.prepare('INSERT OR REPLACE INTO ical_cache (property_id, blocked_dates, fetched_at) VALUES (?,?,?)').run(id, JSON.stringify(blockedDates), Date.now());
    invalidateRoomStatus(id); // keep the 房間狀態 modal in step with the room page's own calendar
    return blockedDates;
  })();
  inflightIcal.set(id, p);
  p.finally(() => { if (inflightIcal.get(id) === p) inflightIcal.delete(id); });
  return p;
}

app.get('/api/properties/:id/availability', async (req, res) => {
  try {
    const prop = db.prepare('SELECT ical_url FROM properties WHERE id = ?').get(req.params.id);
    if (!prop) return res.status(404).json({ error: 'Not found' });
    if (!prop.ical_url) return res.json({ blockedDates: [] });

    const forceFresh = req.query.fresh === '1';
    const cached = getIcalCacheRow.get(req.params.id);
    if (!forceFresh && cached && Date.now() - cached.fetched_at < ICAL_TTL_MS) {
      return res.json({ blockedDates: JSON.parse(cached.blocked_dates) });
    }

    const blockedDates = await fetchAndCacheIcal(req.params.id, prop.ical_url, 8000);
    res.json({ blockedDates });
  } catch (err) {
    console.error('iCal fetch error:', err.message);
    try {
      const stale = getIcalCacheRow.get(req.params.id);
      if (stale) return res.json({ blockedDates: JSON.parse(stale.blocked_dates) });
    } catch (_) {}
    res.status(502).json({ error: 'iCal fetch failed', blockedDates: [] });
  }
});

// Refresh a single property's iCal cache (fire-and-forget safe)
async function refreshIcalForProperty(id, icalUrl) {
  if (!icalUrl) return;
  try {
    await fetchAndCacheIcal(id, icalUrl, 10000);
  } catch (e) { /* swallow */ }
}

// Batch refresh all properties' iCal caches
async function refreshAllIcals() {
  const rows = db.prepare("SELECT id, ical_url FROM properties WHERE ical_url != ''").all();
  await Promise.all(rows.map(r => refreshIcalForProperty(r.id, r.ical_url)));
  console.log('[iCal] Refreshed', rows.length, 'property caches');
}

// Cross-property availability search
app.get('/api/availability/search', (req, res) => {
  const { checkin, checkout } = req.query;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(checkin || '') || !dateRe.test(checkout || '')) {
    return res.status(400).json({ error: 'checkin and checkout must be YYYY-MM-DD' });
  }
  const start = new Date(checkin), end = new Date(checkout);
  if (!(start < end)) return res.status(400).json({ error: 'checkout must be after checkin' });

  // Build the date range [checkin, checkout)
  const range = [];
  const cur = new Date(start);
  while (cur < end) { range.push(cur.toISOString().slice(0, 10)); cur.setDate(cur.getDate() + 1); }

  const props = db.prepare("SELECT id, ical_url FROM properties").all();
  const cacheRows = db.prepare('SELECT property_id, blocked_dates FROM ical_cache').all();
  const blockedByProp = new Map();
  for (const r of cacheRows) {
    try { blockedByProp.set(r.property_id, new Set(JSON.parse(r.blocked_dates))); } catch (_) {}
  }

  const availableIds = [];
  for (const p of props) {
    // No iCal URL → assume always available (manual booking)
    if (!p.ical_url) { availableIds.push(p.id); continue; }
    const blocked = blockedByProp.get(p.id);
    if (!blocked) { availableIds.push(p.id); continue; } // no cache yet → optimistic
    const hasBlocked = range.some(d => blocked.has(d));
    if (!hasBlocked) availableIds.push(p.id);
  }
  res.json({ availableIds, total: props.length });
});

// Per-date availability count aggregated across all properties
const availCalendarCache = new Map(); // days → { data, expiresAt }
const AVAIL_CACHE_TTL_MS = 5 * 60 * 1000;

function localYmd(d) {
  // Use local time (server TZ) to match blocked_dates which are parsed from iCal DTSTART (date-only, TZ-naive)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

app.get('/api/availability/calendar', (req, res) => {
  const days = Math.min(180, Math.max(1, parseInt(req.query.days || '90', 10)));
  const cached = availCalendarCache.get(days);
  if (cached && Date.now() < cached.expiresAt) {
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(cached.data);
  }
  const totalRow = db.prepare("SELECT COUNT(*) AS c FROM properties WHERE ical_url != ''").get();
  const total = totalRow ? totalRow.c : 0;
  const rows = db.prepare('SELECT property_id, blocked_dates FROM ical_cache').all();
  const blockedCount = {};
  for (const r of rows) {
    const dates = safeParseJSON(r.blocked_dates, []);
    for (const d of dates) blockedCount[d] = (blockedCount[d] || 0) + 1;
  }
  const result = {};
  const base = new Date(); base.setHours(0, 0, 0, 0);
  for (let i = 0; i < days; i++) {
    const d = new Date(base); d.setDate(d.getDate() + i);
    const key = localYmd(d);
    const blocked = blockedCount[key] || 0;
    result[key] = { available: Math.max(0, total - blocked), total };
  }
  availCalendarCache.set(days, { data: result, expiresAt: Date.now() + AVAIL_CACHE_TTL_MS });
  res.set('Cache-Control', 'public, max-age=300');
  res.json(result);
});

// Normalize Google Maps URL to embed format
async function normalizeMapUrl(url) {
  if (!url) return '';
  if (url.includes('/maps/embed')) return url;

  let resolvedUrl = url;
  // Short link → follow redirect to get real URL
  if (url.includes('maps.app.goo.gl') || url.includes('goo.gl/maps')) {
    try {
      const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      const location = r.headers.get('location');
      if (location) resolvedUrl = location;
    } catch (e) { console.warn('normalizeMapUrl redirect failed:', e.message); }
  }

  // Extract @lat,lng from URL
  const m = resolvedUrl.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m) {
    return `https://www.google.com/maps/embed?pb=!1m14!1m12!1m3!1d3000!2d${m[2]}!3d${m[1]}!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!5e0!3m2!1szh-TW!2sjp`;
  }

  return url;
}

// Create or update property
app.post('/api/properties', requireAuth, async (req, res) => {
 try {
  const p = req.body;
  const ml = (v) => v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : (v || '');
  if (!p.id || !p.name) return res.status(400).json({ error: 'ID and name are required' });

  // Validate name is not blank after trimming
  const nameZh = typeof p.name === 'object' ? (p.name['zh-TW'] || '').trim() : (p.name || '').trim();
  if (!nameZh) return res.status(400).json({ error: '房源名稱不可為空' });

  // Check duplicate zh-TW name (exclude self)
  const existingByName = db.prepare("SELECT id, name FROM properties WHERE id != ?").all(p.id);
  const dupName = existingByName.find(row => {
    try { const n = JSON.parse(row.name); return (n['zh-TW'] || '').trim() === nameZh; }
    catch { return row.name === nameZh; }
  });
  if (dupName) return res.status(409).json({ error: '房源名稱「' + nameZh + '」已存在' });

  // Validate URL fields
  const urlRegex = /^https?:\/\//;
  for (const [field, label] of [['airbnbUrl','Airbnb URL'],['videoUrl','影片 URL'],['icalUrl','iCal URL']]) {
    if (p[field] && !urlRegex.test(p[field])) return res.status(400).json({ error: label + '：無效的 URL 格式' });
  }

  // Validate regionId before touching the DB
  let regionZh = '', regionEn = '', regionDesc = '';
  if (p.regionId) {
    const region = db.prepare('SELECT nameZh, nameEn, description FROM regions WHERE id = ?').get(p.regionId);
    if (!region) return res.status(400).json({ error: '指定的區域不存在' });
    regionZh = region.nameZh; regionEn = region.nameEn; regionDesc = region.description;
  }

  const existing = db.prepare('SELECT id FROM properties WHERE id = ?').get(p.id);

  const mapEmbedUrl = await normalizeMapUrl(p.mapEmbedUrl);

  // Shared column→value mapping (add new columns here only)
  const cols = {
    name: ml(p.name), type: p.type || '包棟民宿', regionId: p.regionId || null,
    regionZh, regionEn, regionDesc,
    badge: ml(p.badge), secondaryBadge: ml(p.secondaryBadge), shortDesc: ml(p.shortDesc),
    address: ml(p.address), transportInfo: ml(p.transportInfo), introduction: ml(p.introduction),
    videoUrl: p.videoUrl || '', mapEmbedUrl,
    airbnbUrl: p.airbnbUrl || '', capacity: p.capacity || '', size: p.size || '',
    checkIn: p.checkIn || '下午3點以後', checkOut: p.checkOut || '上午10點之前',
    transportDetail: ml(p.transportDetail),
    quickInfo: JSON.stringify(p.quickInfo || []), amenities: JSON.stringify(p.amenities || []),
    spaceIntro: JSON.stringify(p.spaceIntro || []), nearestStation: ml(p.nearestStation),
    nearbyAttractions: ml(p.nearbyAttractions), parkingInfo: ml(p.parkingInfo),
    hasStairs: p.hasStairs ? 1 : 0, hasElevator: p.hasElevator ? 1 : 0, hasGarage: p.hasGarage ? 1 : 0,
    categoryTags: JSON.stringify(Array.isArray(p.categoryTags) ? p.categoryTags : []),
    monthlyFeatures: JSON.stringify(Array.isArray(p.monthlyFeatures) ? p.monthlyFeatures.filter(k => typeof k === 'string') : []),
    ical_url: p.icalUrl || ''
  };
  const colNames = Object.keys(cols);
  const colValues = Object.values(cols);

  const transaction = db.transaction(() => {
    if (existing) {
      db.prepare(`UPDATE properties SET ${colNames.map(c => c + '=?').join(', ')}, updatedAt=datetime('now','localtime') WHERE id=?`)
        .run(...colValues, p.id);
    } else {
      db.prepare(`INSERT INTO properties (id, ${colNames.join(', ')}) VALUES (${Array(colNames.length + 1).fill('?').join(',')})`)
        .run(p.id, ...colValues);
    }

    // Sync images
    db.prepare('DELETE FROM property_images WHERE propertyId = ?').run(p.id);
    const insertImg = db.prepare('INSERT INTO property_images (propertyId, url, isLocal, filename, sortOrder, isCover) VALUES (?,?,?,?,?,?)');
    (p.images || []).forEach((img, i) => {
      insertImg.run(p.id, img.url, img.isLocal ? 1 : 0, img.filename || '', i, img.isCover ? 1 : 0);
    });
  });

  transaction();
  const saved = db.prepare('SELECT * FROM properties WHERE id = ?').get(p.id);
  invalidateSSRCache();
  res.json(getPropertyWithImages(saved));
 } catch (err) {
  console.error('[POST /api/properties]', err);
  res.status(500).json({ error: '儲存失敗：' + (err.message || 'unknown error') });
 }
});

// Rename property ID (for when user changes slug)
app.put('/api/properties/:oldId/rename', requireAuth, (req, res) => {
  const { oldId } = req.params;
  const { newId } = req.body;
  if (!newId || !/^[a-zA-Z0-9_-]{1,50}$/.test(newId)) return res.status(400).json({ error: 'newId must be 1–50 alphanumeric/dash/underscore characters' });

  const existing = db.prepare('SELECT id FROM properties WHERE id = ?').get(newId);
  if (existing && oldId !== newId) return res.status(409).json({ error: 'ID already exists' });

  const transaction = db.transaction(() => {
    db.prepare('UPDATE property_images SET propertyId = ? WHERE propertyId = ?').run(newId, oldId);
    db.prepare('UPDATE properties SET id = ? WHERE id = ?').run(newId, oldId);
    db.prepare('UPDATE ical_cache SET property_id = ? WHERE property_id = ?').run(newId, oldId);
  });

  transaction();
  invalidateSSRCache();
  res.json({ success: true });
});

// Delete property → moves it to the recycle bin (property_trash). Image files
// stay on disk until the trash entry is permanently deleted.
app.delete('/api/properties/:id', requireAuth, (req, res) => {
  const id = req.params.id;
  const prop = db.prepare('SELECT * FROM properties WHERE id = ?').get(id);
  if (!prop) return res.status(404).json({ error: 'Not found' });
  const images = db.prepare('SELECT url, isLocal, filename, sortOrder, isCover FROM property_images WHERE propertyId = ? ORDER BY sortOrder').all(id);

  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO property_trash (id, data, images, deletedAt) VALUES (?, ?, ?, datetime('now','localtime'))")
      .run(id, JSON.stringify(prop), JSON.stringify(images));
    db.prepare('DELETE FROM property_images WHERE propertyId = ?').run(id);
    db.prepare('DELETE FROM properties WHERE id = ?').run(id);
  })();

  invalidateSSRCache();
  res.json({ success: true });
});

// ---- Recycle bin ----
app.get('/api/trash', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT id, data, images, deletedAt FROM property_trash ORDER BY deletedAt DESC').all();
  res.json(rows.map(r => {
    let data = {}, images = [];
    try { data = JSON.parse(r.data); } catch (e) {}
    try { images = JSON.parse(r.images); } catch (e) {}
    const cover = images.find(i => i.isCover) || images[0];
    return { id: r.id, name: data.name || r.id, regionId: data.regionId, deletedAt: r.deletedAt, imageCount: images.length, cover: cover ? cover.url : '' };
  }));
});

app.post('/api/trash/:id/restore', requireAuth, (req, res) => {
  const id = req.params.id;
  const row = db.prepare('SELECT * FROM property_trash WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: '回收桶中找不到此房源' });
  if (db.prepare('SELECT 1 FROM properties WHERE id = ?').get(id)) {
    return res.status(409).json({ error: '已有相同 ID 的房源，無法復原' });
  }
  const data = JSON.parse(row.data);
  const images = JSON.parse(row.images || '[]');
  const cols = new Set(db.prepare('PRAGMA table_info(properties)').all().map(c => c.name));
  const keys = Object.keys(data).filter(k => cols.has(k));

  db.transaction(() => {
    db.prepare(`INSERT INTO properties (${keys.join(', ')}) VALUES (${keys.map(k => '@' + k).join(', ')})`)
      .run(Object.fromEntries(keys.map(k => [k, data[k]])));
    const ins = db.prepare('INSERT INTO property_images (propertyId, url, isLocal, filename, sortOrder, isCover) VALUES (?, ?, ?, ?, ?, ?)');
    images.forEach(img => ins.run(id, img.url, img.isLocal || 0, img.filename || '', img.sortOrder || 0, img.isCover || 0));
    db.prepare('DELETE FROM property_trash WHERE id = ?').run(id);
  })();

  invalidateSSRCache();
  res.json({ success: true });
});

// Permanently delete: drop the trash entry, then remove local image files that
// no live property or other trash entry still references.
app.delete('/api/trash/:id', requireAuth, (req, res) => {
  const id = req.params.id;
  const row = db.prepare('SELECT images FROM property_trash WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: '回收桶中找不到此房源' });
  db.prepare('DELETE FROM property_trash WHERE id = ?').run(id);

  const base = u => String(u || '').split('?')[0].replace(/^\/+/, '');
  const inUse = new Set(db.prepare('SELECT url FROM property_images').all().map(r => base(r.url)));
  for (const t of db.prepare('SELECT images FROM property_trash').all()) {
    try { JSON.parse(t.images).forEach(i => inUse.add(base(i.url))); } catch (e) {}
  }
  const imagesRoot = path.resolve(__dirname, 'images') + path.sep;
  let images = [];
  try { images = JSON.parse(row.images); } catch (e) {}
  for (const img of images) {
    if (!img.isLocal) continue;
    const rel = base(img.url);
    if (!rel || inUse.has(rel)) continue;
    const filePath = path.resolve(__dirname, rel);
    if (!filePath.startsWith(imagesRoot)) continue;
    for (const f of [filePath, ...webpVariantPaths(filePath)]) {
      if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }
    }
  }
  res.json({ success: true });
});

// Upload images
app.post('/api/upload', requireAuth, (req, res) => {
  upload.array('images', 20)(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const messages = {
        LIMIT_FILE_SIZE: '檔案大小超過 20MB 限制',
        LIMIT_FILE_COUNT: '一次最多上傳 20 張',
        LIMIT_UNEXPECTED_FILE: '欄位名稱不正確'
      };
      return res.status(400).json({ error: messages[err.code] || err.message });
    }
    if (err) {
      return res.status(500).json({ error: '上傳發生錯誤：' + err.message });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: '未收到有效的圖片檔案（僅支援 jpg/png/gif/webp/svg）' });
    }

    Promise.all(req.files.map(async (f) => {
      if (!COMPRESSIBLE_EXT.test(f.originalname)) return f;
      const filePath = path.join(uploadDir, f.filename);
      const ext = path.extname(f.originalname).toLowerCase();
      try {
        // .rotate() bakes the EXIF Orientation into the pixels: phone photos store
        // portrait shots sideways plus a "display rotated" tag, and sharp drops
        // that tag on output — without this they'd show up rotated on the site.
        const img = sharp(filePath).rotate();
        const meta = await img.metadata();
        const rotated = meta.orientation > 1;
        const displayWidth = meta.orientation >= 5 ? meta.height : meta.width;
        // Skip the resize/recompress for already-small, upright images, but
        // still emit a WebP sibling below for next-gen delivery.
        if (rotated || !(displayWidth <= COMPRESS_MAX_WIDTH && f.size < 500 * 1024)) {
          let pipeline = img.resize({ width: COMPRESS_MAX_WIDTH, withoutEnlargement: true });
          if (ext === '.png') pipeline = pipeline.png({ quality: COMPRESS_QUALITY });
          else if (ext === '.webp') pipeline = pipeline.webp({ quality: COMPRESS_QUALITY });
          else pipeline = pipeline.jpeg({ quality: COMPRESS_QUALITY, mozjpeg: true });
          const tmpPath = filePath + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
          await pipeline.toFile(tmpPath);
          fs.renameSync(tmpPath, filePath);
        }
      } catch (e) { console.warn('[upload] compression skipped:', f.originalname, e.message); }
      // Also emit WebP siblings (<file>.webp + responsive widths) for next-gen
      // <picture> delivery. Best-effort: failures must not affect the response.
      if (ext !== '.webp') {
        try { await generateWebpVariants(filePath); }
        catch (e) { console.warn('[upload] webp skipped:', f.originalname, e.message); }
      }
      return f;
    })).then(files => {
      res.json(files.map(f => ({
        url: 'images/uploads/' + f.filename,
        isLocal: 1,
        filename: f.originalname
      })));
    }).catch(e => {
      res.status(500).json({ error: '圖片壓縮失敗：' + e.message });
    });
  });
});

// Delete uploaded image file
app.delete('/api/upload/:filename', requireAuth, (req, res) => {
  const filename = path.basename(req.params.filename); // strip any directory components
  const filePath = path.join(uploadDir, filename);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(uploadDir) + path.sep)) {
    return res.status(400).json({ error: 'Invalid filename' });
  }
  if (fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch (e) { /* ignore */ }
  }
  // Remove all WebP siblings generated on upload, if present.
  for (const wp of webpVariantPaths(filePath)) {
    if (fs.existsSync(wp)) {
      try { fs.unlinkSync(wp); } catch (e) { /* ignore */ }
    }
  }
  res.json({ success: true });
});

// Export all data as JSON
app.get('/api/export', requireAuth, (req, res) => {
  const props = db.prepare('SELECT * FROM properties ORDER BY updatedAt DESC').all();
  props.forEach(p => {
    p.images = db.prepare('SELECT url, isLocal, filename, sortOrder, isCover FROM property_images WHERE propertyId = ? ORDER BY sortOrder').all(p.id);
    p.quickInfo  = safeParseJSON(p.quickInfo);
    p.amenities  = safeParseJSON(p.amenities);
    p.spaceIntro = safeParseJSON(p.spaceIntro);
    p.monthlyFeatures = safeParseJSON(p.monthlyFeatures);
  });
  res.setHeader('Content-Disposition', 'attachment; filename=osaka-properties.json');
  res.json(props);
});

// Import data from JSON
app.post('/api/import', requireAuth, async (req, res) => {
 try {
  const data = req.body;
  if (!Array.isArray(data)) return res.status(400).json({ error: 'Array expected' });

  // Normalize map URLs before entering synchronous transaction
  for (const p of data) {
    p.mapEmbedUrl = await normalizeMapUrl(p.mapEmbedUrl);
  }

  const importCols = ['id','name','type','regionId','regionZh','regionEn','regionDesc','badge','secondaryBadge',
    'shortDesc','address','transportInfo','introduction','videoUrl','mapEmbedUrl','airbnbUrl',
    'capacity','size','checkIn','checkOut','transportDetail','quickInfo','amenities','spaceIntro',
    'nearestStation','nearbyAttractions','parkingInfo','ical_url','createdAt','updatedAt'];
  const insertProp = db.prepare(`INSERT OR REPLACE INTO properties (${importCols.join(',')}) VALUES (${importCols.map(() => '?').join(',')})`);

  const delImgs = db.prepare('DELETE FROM property_images WHERE propertyId = ?');
  const insertImg = db.prepare('INSERT INTO property_images (propertyId, url, isLocal, filename, sortOrder, isCover) VALUES (?,?,?,?,?,?)');

  const importAll = db.transaction((items) => {
    for (const p of items) {
      const now = new Date().toISOString();
      insertProp.run(p.id, p.name, p.type || '', p.regionId || null, p.regionZh || '', p.regionEn || '',
        p.regionDesc || '', p.badge || '', p.secondaryBadge || '', p.shortDesc || '',
        p.address || '', p.transportInfo || '', p.introduction || '', p.videoUrl || '',
        p.mapEmbedUrl, p.airbnbUrl || '', p.capacity || '', p.size || '',
        p.checkIn || '', p.checkOut || '', p.transportDetail || '',
        JSON.stringify(p.quickInfo || []),
        JSON.stringify(p.amenities || []), JSON.stringify(p.spaceIntro || []),
        p.nearestStation || '', p.nearbyAttractions || '', p.parkingInfo || '',
        p.icalUrl || p.ical_url || '',
        p.createdAt || now, p.updatedAt || now);

      delImgs.run(p.id);
      (p.images || []).forEach((img, i) => {
        insertImg.run(p.id, img.url, img.isLocal ? 1 : 0, img.filename || '', i, img.isCover ? 1 : 0);
      });
    }
  });

  importAll(data);
  invalidateSSRCache();
  res.json({ success: true, count: data.length });
 } catch (err) {
  console.error('[POST /api/import]', err);
  res.status(500).json({ error: '匯入失敗：' + (err.message || 'unknown error') });
 }
});

// ---- SITE SETTINGS ----
const ALLOWED_SETTINGS_KEYS = new Set([
  'hero.image', 'hero.title', 'hero.subtitle', 'hero.desc', 'hero.cta',
  'faq.items', 'footer.email', 'footer.line', 'footer.company', 'footer.address',
  'footer.partners', 'menu.product',
  'charter.body.zh-TW', 'charter.body.ja', 'charter.body.en',
  'charter.hero.image', 'monthly.items'
]);

// Get all settings (public)
app.get('/api/settings', (req, res) => {
  const rows = db.prepare('SELECT key, value FROM site_settings').all();
  const result = {};
  for (const row of rows) {
    try {
      result[row.key] = JSON.parse(row.value);
    } catch (e) {
      result[row.key] = row.value;
    }
  }
  res.json(result);
});

// Update a setting (auth required)
app.post('/api/settings', requireAuth, (req, res) => {
  const { key, value } = req.body;
  if (!key || typeof key !== 'string' || key.trim() === '') {
    return res.status(400).json({ error: 'key must be a non-empty string' });
  }
  if (!ALLOWED_SETTINGS_KEYS.has(key.trim())) {
    return res.status(400).json({ error: 'Unknown settings key' });
  }
  if (value === undefined) {
    return res.status(400).json({ error: 'value is required' });
  }
  // charter.body.* is rich HTML rendered via innerHTML on the public /charter
  // page — sanitize at the write boundary (same allowlist as blog/room bodies)
  // so a compromised or rogue admin can't store a stored-XSS payload.
  let storedValue = value;
  if (key.trim().startsWith('charter.body.')) {
    storedValue = cleanBody(typeof value === 'string' ? value : '');
  }
  // monthly.items: [{ propertyId, price, note }] — keep only well-formed rows
  // pointing at existing properties; note is plain text (escaped on render).
  if (key.trim() === 'monthly.items') {
    if (!Array.isArray(value)) return res.status(400).json({ error: 'monthly.items must be an array' });
    const exists = db.prepare('SELECT 1 FROM properties WHERE id = ?');
    const seen = new Set();
    storedValue = value
      .filter(it => it && typeof it.propertyId === 'string' && exists.get(it.propertyId) && !seen.has(it.propertyId) && seen.add(it.propertyId))
      .map(it => ({
        propertyId: it.propertyId,
        price: Math.max(0, Math.round(Number(it.price) || 0)),
        note: String(it.note || '').replace(/\r\n?/g, '\n').slice(0, 5000) // multi-line; admin MONTHLY_NOTE_MAX
      }));
  }
  db.prepare(`INSERT INTO site_settings (key, value, updatedAt) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`)
    .run(key.trim(), JSON.stringify(storedValue));
  invalidateSSRCache();
  res.json({ success: true });
});

// ==================== RENTAL REQUESTS (租屋需求登記, /monthly form) ====================
// Stored for the admin list and sent to the company via Google Apps Script. Option keys are whitelisted
// against js/rental-request-options.js, the same file the form and admin read.
const RENTAL_OPTS = require('./js/rental-request-options.js');
const rentalKeys = name => new Set(RENTAL_OPTS[name].map(o => o[0]));
const RENTAL_SINGLE = ['lookingFor', 'budget', 'layout', 'moveIn', 'people', 'contactVia'];

db.exec(`
  CREATE TABLE IF NOT EXISTS rental_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    email TEXT NOT NULL,
    lang TEXT DEFAULT 'zh-TW',
    status TEXT DEFAULT 'new',
    createdAt TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// No `trust proxy` is set, so req.ip is nginx (127.0.0.1) for everyone — key this
// limiter on the client address nginx forwards instead.
const rentalRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: req => rateLimit.ipKeyGenerator(String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim()),
  message: { error: '送出次數過多，請稍後再試' }
});

// Notify the company by POSTing each request to a Google Apps Script web app
// (docs/rental-request-apps-script.gs), which emails max@traveldays.jp from the
// company's own Google account and logs a row to a Google Sheet. This server has
// no SMTP (Cloudways bounces local sendmail). Best-effort: the DB row is the
// source of truth, so a failure is only logged. Both values live in .env — the
// URL must not go in site_settings because /api/settings is public.
const RENTAL_REQUEST_WEBHOOK_URL = process.env.RENTAL_REQUEST_WEBHOOK_URL || '';
const RENTAL_REQUEST_WEBHOOK_SECRET = process.env.RENTAL_REQUEST_WEBHOOK_SECRET || '';
async function notifyRentalRequest(id, data, email, lang) {
  const label = (name, key) => { const o = RENTAL_OPTS[name].find(x => x[0] === key); return o ? o[1] : key; };
  const fields = [
    ['您要找什麼', label('lookingFor', data.lookingFor)],
    ['希望居住的地區', data.area],
    ['每月租金預算', label('budget', data.budget)],
    ['希望的房屋格局', label('layout', data.layout)],
    ['預計入住時間', label('moveIn', data.moveIn)],
    ['預計入住人數', label('people', data.people)],
    ['希望具備的設備', data.features.map(f => label('features', f)).join('、') || '（未選）'],
    ['其他希望條件', data.other || '（無）'],
    ['希望聯絡方式', label('contactVia', data.contactVia) + (data.contactId ? '（' + data.contactId + '）' : '')],
    ['Email', email],
    ['填寫語言', lang]
  ];
  const payload = {
    secret: RENTAL_REQUEST_WEBHOOK_SECRET,
    subject: `【租屋需求登記】#${id} ${data.area}`,
    body: fields.map(([k, v]) => `${k}：${v}`).join('\n') + `\n\n後台查看：${SITE_URL}/admin.html（租屋需求 #${id}）`,
    replyTo: email,
    header: ['送出時間', '編號'].concat(fields.map(f => f[0])),
    row: [new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }), id].concat(fields.map(f => f[1]))
  };
  await postToMailWebhook(payload, `[rental-request] #${id}`);
}

// Shared input helpers for the public forms (租屋需求登記, 房間檔期詢問)
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clip = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const pickLang = l => (['zh-TW', 'ja', 'en'].includes(l) ? l : 'zh-TW');

// POST one payload ({secret, subject, body, replyTo, header?, row?}) to the Apps
// Script mail webhook. Best-effort: failures are only logged. Without header/row
// the script just sends the email and writes no spreadsheet row.
async function postToMailWebhook(payload, logTag) {
  if (!RENTAL_REQUEST_WEBHOOK_URL) {
    console.log(`${logTag} saved; RENTAL_REQUEST_WEBHOOK_URL not set, no email sent`);
    return;
  }
  try {
    // Apps Script answers with a 302 to googleusercontent.com; fetch follows it
    const res = await fetch(RENTAL_REQUEST_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000)
    });
    const text = await res.text();
    if (!res.ok || !/"ok"\s*:\s*true/.test(text)) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
  } catch (err) {
    console.error(`${logTag} webhook failed:`, err.message);
  }
}

app.post('/api/rental-requests', rentalRequestLimiter, (req, res) => {
  const b = req.body || {};
  // Honeypot: real visitors never see this field — pretend success, store nothing
  if (b.website) return res.json({ success: true });

  const str = clip;
  const data = {};
  for (const name of RENTAL_SINGLE) {
    const v = str(b[name], 40);
    if (!rentalKeys(name).has(v)) return res.status(400).json({ error: 'invalid ' + name });
    data[name] = v;
  }
  const featureKeys = rentalKeys('features');
  data.features = Array.isArray(b.features) ? [...new Set(b.features.map(f => String(f)))].filter(f => featureKeys.has(f)) : [];
  data.area = str(b.area, 100);
  data.other = str(b.other, 1000);
  data.contactId = str(b.contactId, 100);
  const email = str(b.email, 200);
  if (!data.area) return res.status(400).json({ error: 'area is required' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid email' });
  if (data.contactVia !== 'email' && !data.contactId) return res.status(400).json({ error: 'contactId is required' });
  const lang = pickLang(b.lang);

  const info = db.prepare('INSERT INTO rental_requests (data, email, lang) VALUES (?, ?, ?)').run(JSON.stringify(data), email, lang);
  notifyRentalRequest(info.lastInsertRowid, data, email, lang);
  res.json({ success: true });
});

// Admin inbox routes (list / mark done / delete) for a table shaped like
// rental_requests: id, data (JSON), email, lang, status, createdAt.
function registerInboxRoutes(apiPath, table) {
  app.get(`/api/${apiPath}`, requireAuth, (req, res) => {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY id DESC`).all();
    res.json(rows.map(r => ({ ...r, data: safeParseJSON(r.data, {}) })));
  });
  app.put(`/api/${apiPath}/:id`, requireAuth, (req, res) => {
    const status = req.body && req.body.status;
    if (!['new', 'done'].includes(status)) return res.status(400).json({ error: 'status must be new or done' });
    const info = db.prepare(`UPDATE ${table} SET status = ? WHERE id = ?`).run(status, req.params.id);
    if (!info.changes) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  });
  app.delete(`/api/${apiPath}/:id`, requireAuth, (req, res) => {
    const info = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(req.params.id);
    if (!info.changes) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  });
}
registerInboxRoutes('rental-requests', 'rental_requests');

// ==================== ROOM STATUS (/monthly 房間狀態) ====================
// Public calendar of the admin's monthly.items rooms (booked nights from the
// iCal cache) plus the date-specific inquiry the visitor can send by email.
db.exec(`
  CREATE TABLE IF NOT EXISTS room_inquiries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    email TEXT NOT NULL,
    lang TEXT DEFAULT 'zh-TW',
    status TEXT DEFAULT 'new',
    createdAt TEXT DEFAULT (datetime('now','localtime'))
  );
`);

const ROOM_STATUS_DAYS = 185; // this month + 5 more
function getMonthlyItems() {
  try {
    const row = db.prepare("SELECT value FROM site_settings WHERE key = 'monthly.items'").get();
    const items = row ? JSON.parse(row.value) : [];
    return Array.isArray(items) ? items : [];
  } catch (e) { return []; }
}

// One room's calendar for the 房間狀態 modal. price is the admin monthly price,
// or null when the room is not in monthly.items (nightly room pages).
const getCoverImage = db.prepare('SELECT url, isLocal FROM property_images WHERE propertyId = ? ORDER BY isCover DESC, sortOrder LIMIT 1');
function roomStatusEntry(p, monthlyItem) {
  if (!p) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const from = localYmd(today);
  const end = new Date(today); end.setDate(end.getDate() + ROOM_STATUS_DAYS);
  const to = localYmd(end);
  const cache = p.ical_url ? getIcalCacheRow.get(p.id) : null;
  const coverRow = getCoverImage.get(p.id);
  const cover = coverRow && normalizeImage(coverRow);
  return {
    id: p.id,
    name: safeParseJSON(p.name, p.name),
    cover: cover ? cover.url : '',
    price: monthlyItem ? monthlyItem.price : null,
    blocked: cache ? safeParseJSON(cache.blocked_dates, []).filter(d => d >= from && d <= to).sort() : [],
    noCalendar: !cache,
    fetchedAt: cache ? cache.fetched_at : null
  };
}

const getRoomStatusProp = db.prepare('SELECT id, name, ical_url FROM properties WHERE id = ?');
const roomStatusCache = new Map(); // 'monthly' | 'room:<id>' -> { data, expiresAt }
function invalidateRoomStatus(id) { roomStatusCache.delete('room:' + id); roomStatusCache.delete('monthly'); }
const monthlyItemFor = id => getMonthlyItems().find(it => it.propertyId === id);
function sendRoomStatus(res, key, build, browserCache = 'public, max-age=300') {
  let hit = roomStatusCache.get(key);
  if (!hit || Date.now() >= hit.expiresAt) {
    const data = build();
    if (!data) return res.status(404).json({ error: 'Not found' });
    hit = { data, expiresAt: Date.now() + AVAIL_CACHE_TTL_MS };
    roomStatusCache.set(key, hit);
  }
  res.set('Cache-Control', browserCache);
  res.json(hit.data);
}

// All monthly rooms (/monthly hero 房間狀態)
app.get('/api/monthly/availability', (req, res) => sendRoomStatus(res, 'monthly', () => ({
  rooms: getMonthlyItems().map(it => roomStatusEntry(getRoomStatusProp.get(it.propertyId), it)).filter(Boolean)
})));

// A single room (room pages, monthly or nightly). Not cached in the browser:
// it must agree with the page's own calendar, which refreshes iCal every 30s.
app.get('/api/room-status/:id', (req, res) => {
  const id = String(req.params.id).slice(0, 100);
  sendRoomStatus(res, 'room:' + id, () => {
    const entry = roomStatusEntry(getRoomStatusProp.get(id), monthlyItemFor(id));
    return entry && { rooms: [entry] };
  }, 'no-cache');
});

app.post('/api/room-inquiries', rentalRequestLimiter, (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ success: true }); // honeypot
  const str = clip;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;

  const propertyId = str(b.propertyId, 100);
  const item = monthlyItemFor(propertyId); // only for the reference price
  const prop = getRoomStatusProp.get(propertyId);
  if (!prop) return res.status(400).json({ error: 'invalid room' });

  const checkin = str(b.checkin, 10), checkout = str(b.checkout, 10);
  if (!dateRe.test(checkin) || !dateRe.test(checkout) || !(checkin < checkout)) return res.status(400).json({ error: 'invalid dates' });
  const today = localYmd(new Date());
  if (checkin < today) return res.status(400).json({ error: 'checkin is in the past' });
  // Nights [checkin, checkout) must all be free in the iCal cache
  const nights = [];
  const cur = new Date(checkin + 'T00:00:00'), last = new Date(checkout + 'T00:00:00');
  while (cur < last && nights.length <= 400) { nights.push(localYmd(cur)); cur.setDate(cur.getDate() + 1); }
  if (nights.length > 400) return res.status(400).json({ error: 'stay too long' });
  const cache = prop.ical_url ? getIcalCacheRow.get(prop.id) : null;
  if (cache) {
    const blocked = new Set(safeParseJSON(cache.blocked_dates, []));
    if (nights.some(d => blocked.has(d))) return res.status(409).json({ error: 'dates not available' });
  }

  const guests = Math.round(Number(b.guests));
  if (!(guests >= 1 && guests <= 20)) return res.status(400).json({ error: 'invalid guests' });
  const name = str(b.name, 100);
  const email = str(b.email, 200);
  if (!name) return res.status(400).json({ error: 'name is required' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid email' });
  const lang = pickLang(b.lang);
  const data = {
    propertyId, roomName: localizeField(prop.name, 'zh-TW'), checkin, checkout, nights: nights.length, guests,
    name, contact: str(b.contact, 100), note: str(b.note, 1000), price: item ? item.price : null
  };

  const info = db.prepare('INSERT INTO room_inquiries (data, email, lang) VALUES (?, ?, ?)').run(JSON.stringify(data), email, lang);
  const id = info.lastInsertRowid;
  const fields = [
    ['房間', `${data.roomName}（${propertyId}）`],
    ['入住', checkin],
    ['退房', checkout],
    ['晚數', `${data.nights} 晚`],
    ['人數', `${guests} 人`],
    ['參考月租', data.price ? `¥${Number(data.price).toLocaleString('en-US')} / 月` : '（非月租房源）'],
    ['姓名', name],
    ['Email', email],
    ['其他聯絡方式', data.contact || '（無）'],
    ['備註', data.note || '（無）'],
    ['填寫語言', lang]
  ];
  postToMailWebhook({
    secret: RENTAL_REQUEST_WEBHOOK_SECRET,
    subject: `【房間檔期詢問】#${id} ${data.roomName} ${checkin}→${checkout}`,
    body: fields.map(([k, v]) => `${k}：${v}`).join('\n') + `\n\n後台查看：${SITE_URL}/admin.html（租屋需求 → 房間檔期詢問 #${id}）`,
    replyTo: email
  }, `[room-inquiry] #${id}`);
  res.json({ success: true });
});
registerInboxRoutes('room-inquiries', 'room_inquiries');

// ==================== BLOG ====================

// `style` is allowed on several tags, but sanitize-html does NOT parse CSS
// values by default — so `background:url(javascript:...)`, `position:fixed`
// clickjacking overlays, `expression()` and `-moz-binding:url()` would slip
// through. Restrict every style declaration to a safe property + value via
// allowedStyles (postcss-backed); anything not matching is dropped. The value
// regexes deliberately exclude url()/parens so no resource/script can be
// referenced. Covers the layout properties actually used in existing content
// (display/height/margin/max-width/width) plus the common safe editor set.
const CSS_LEN = /^(auto|0|\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw))(\s+(auto|0|\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw))){0,3}$/;
const CSS_COLOR = [
  /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i,
  /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/,
  /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(0|1|0?\.\d+)\s*\)$/,
  /^[a-z]+$/i
];
const SANITIZE_OPTS = {
  allowedTags: [
    'h2','h3','h4','h5','h6','p','blockquote','ul','ol','li','strong','em','u','s',
    'a','img','picture','source','iframe','figure','figcaption','br','hr','span','div','code','pre','table','thead','tbody','tr','td','th'
  ],
  allowedAttributes: {
    a:      ['href','target','rel','title'],
    img:    ['src','alt','title','width','height','loading','decoding','class','style','srcset','sizes'],
    source: ['srcset','type','media','sizes'],
    iframe: ['src','width','height','frameborder','allow','allowfullscreen','title','class','style'],
    span:   ['style','class'],
    div:    ['style','class'],
    p:      ['style','class'],
    figure: ['class','style'],
    table:  ['class','style','border','cellpadding','cellspacing'],
    td:     ['style','colspan','rowspan'],
    th:     ['style','colspan','rowspan'],
    '*':    ['data-*']
  },
  allowedStyles: {
    '*': {
      'width': [CSS_LEN], 'height': [CSS_LEN], 'max-width': [CSS_LEN],
      'min-width': [CSS_LEN], 'max-height': [CSS_LEN],
      'margin': [CSS_LEN], 'margin-top': [CSS_LEN], 'margin-bottom': [CSS_LEN],
      'margin-left': [CSS_LEN], 'margin-right': [CSS_LEN], 'padding': [CSS_LEN],
      'display': [/^(block|inline-block|inline|none|flex)$/],
      'text-align': [/^(left|right|center|justify)$/],
      'float': [/^(left|right|none)$/],
      'color': CSS_COLOR, 'background-color': CSS_COLOR,
      'font-weight': [/^(normal|bold|[1-9]00)$/],
      'font-style': [/^(normal|italic)$/],
      'text-decoration': [/^(none|underline|line-through)$/]
    }
  },
  allowedSchemes: ['http','https','mailto','tel'],
  allowedSchemesByTag: { img: ['http','https','data'] },
  allowedIframeHostnames: ['www.youtube.com','youtube.com','www.youtube-nocookie.com','player.vimeo.com'],
  transformTags: {
    a: (tagName, attribs) => {
      const out = { tagName, attribs: { ...attribs } };
      if (out.attribs.target === '_blank') out.attribs.rel = 'noopener noreferrer';
      return out;
    }
  }
};
function cleanBody(html) {
  if (typeof html !== 'string') return '';
  return sanitizeHtml(html, SANITIZE_OPTS);
}

// ---- BLOG: PUBLIC ----

// List categories
app.get('/api/blog/categories', (req, res) => {
  res.json(db.prepare('SELECT id, slug, name_zh, name_ja, name_en, sortOrder FROM blog_categories ORDER BY sortOrder ASC, id ASC').all());
});

// List published posts (paginated)
app.get('/api/blog/posts', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 12));
  const offset = (page - 1) * limit;
  const categoryFilter = req.query.category ? String(req.query.category) : '';

  let where = "WHERE p.status = 'published'";
  const params = [];
  if (categoryFilter) {
    where += ' AND c.slug = ?';
    params.push(categoryFilter);
  }
  const totalRow = db.prepare(
    `SELECT COUNT(*) AS c FROM blog_posts p
     LEFT JOIN blog_categories c ON p.categoryId = c.id ${where}`
  ).get(...params);

  const rows = db.prepare(
    `SELECT p.id, p.slug, p.primaryLang, p.coverImage, p.publishedAt,
            p.title_zh, p.title_ja, p.title_en,
            p.excerpt_zh, p.excerpt_ja, p.excerpt_en,
            c.id AS categoryId, c.slug AS categorySlug,
            c.name_zh AS categoryName_zh, c.name_ja AS categoryName_ja, c.name_en AS categoryName_en
       FROM blog_posts p
       LEFT JOIN blog_categories c ON p.categoryId = c.id
       ${where}
       ORDER BY p.publishedAt DESC, p.id DESC
       LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);

  res.json({ total: totalRow.c, page, limit, posts: rows });
});

// Get single published post by slug
app.get('/api/blog/posts/:slug', (req, res) => {
  const row = db.prepare(
    `SELECT p.*, c.slug AS categorySlug,
            c.name_zh AS categoryName_zh, c.name_ja AS categoryName_ja, c.name_en AS categoryName_en
       FROM blog_posts p
       LEFT JOIN blog_categories c ON p.categoryId = c.id
      WHERE p.slug = ? AND p.status = 'published'`
  ).get(req.params.slug);
  if (!row) return res.status(404).json({ error: 'Not found' });

  // Adjacent posts (prev = newer, next = older by publishedAt)
  const prev = db.prepare(
    "SELECT slug, title_zh, title_ja, title_en FROM blog_posts WHERE status='published' AND publishedAt > ? ORDER BY publishedAt ASC LIMIT 1"
  ).get(row.publishedAt);
  const next = db.prepare(
    "SELECT slug, title_zh, title_ja, title_en FROM blog_posts WHERE status='published' AND publishedAt < ? ORDER BY publishedAt DESC LIMIT 1"
  ).get(row.publishedAt);

  res.json({ post: row, prev: prev || null, next: next || null });
});

// ---- BLOG: ADMIN ----

// List all posts (including drafts) for admin
app.get('/api/blog/admin/posts', requireAuth, (req, res) => {
  const rows = db.prepare(
    `SELECT p.id, p.slug, p.primaryLang, p.status, p.publishedAt, p.updatedAt, p.coverImage,
            p.title_zh, p.title_ja, p.title_en,
            c.slug AS categorySlug, c.name_zh AS categoryName_zh
       FROM blog_posts p
       LEFT JOIN blog_categories c ON p.categoryId = c.id
       ORDER BY p.updatedAt DESC`
  ).all();
  res.json(rows);
});

// Get single post (any status) for admin edit
app.get('/api/blog/admin/posts/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM blog_posts WHERE id = ?').get(parseInt(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

const POST_FIELDS = [
  'slug','categoryId','primaryLang',
  'title_zh','body_zh','excerpt_zh','metaDesc_zh',
  'title_ja','body_ja','excerpt_ja','metaDesc_ja',
  'title_en','body_en','excerpt_en','metaDesc_en',
  'coverImage','status'
];
function normalizePost(body) {
  const p = {};
  for (const k of POST_FIELDS) p[k] = body[k] ?? null;
  // Sanitize body fields (other text fields are escaped on render in the HTML pages)
  p.body_zh = cleanBody(p.body_zh || '');
  p.body_ja = cleanBody(p.body_ja || '');
  p.body_en = cleanBody(p.body_en || '');
  if (!p.primaryLang || !['zh-TW','ja','en'].includes(p.primaryLang)) p.primaryLang = 'zh-TW';
  if (!p.status || !['draft','published'].includes(p.status)) p.status = 'draft';
  if (p.categoryId) p.categoryId = parseInt(p.categoryId) || null;
  // Ensure primary-language title exists
  const primaryTitle = p['title_' + p.primaryLang.replace('zh-TW','zh')];
  if (!primaryTitle || !primaryTitle.trim()) {
    return { error: '主語言的標題為必填' };
  }
  if (!p.slug || !/^[a-z0-9-]+$/.test(p.slug)) {
    return { error: 'slug 必須為小寫英數與連字號（a-z 0-9 -）' };
  }
  return { post: p };
}

// Create post
app.post('/api/blog/posts', requireAuth, (req, res) => {
  const norm = normalizePost(req.body);
  if (norm.error) return res.status(400).json({ error: norm.error });
  const p = norm.post;
  const dup = db.prepare('SELECT id FROM blog_posts WHERE slug = ?').get(p.slug);
  if (dup) return res.status(409).json({ error: '此 slug 已存在' });

  const publishedAt = p.status === 'published' ? new Date().toISOString().replace('T',' ').split('.')[0] : null;
  try {
    const info = db.prepare(`INSERT INTO blog_posts (
      slug, categoryId, primaryLang,
      title_zh, body_zh, excerpt_zh, metaDesc_zh,
      title_ja, body_ja, excerpt_ja, metaDesc_ja,
      title_en, body_en, excerpt_en, metaDesc_en,
      coverImage, status, publishedAt
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      p.slug, p.categoryId, p.primaryLang,
      p.title_zh, p.body_zh, p.excerpt_zh, p.metaDesc_zh,
      p.title_ja, p.body_ja, p.excerpt_ja, p.metaDesc_ja,
      p.title_en, p.body_en, p.excerpt_en, p.metaDesc_en,
      p.coverImage, p.status, publishedAt
    );
    res.json({ id: info.lastInsertRowid, slug: p.slug, status: p.status, publishedAt });
  } catch (e) {
    res.status(500).json({ error: '建立失敗：' + e.message });
  }
});

// Update post
app.put('/api/blog/posts/:id', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  const existing = db.prepare('SELECT id, status, publishedAt FROM blog_posts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const norm = normalizePost(req.body);
  if (norm.error) return res.status(400).json({ error: norm.error });
  const p = norm.post;
  const dup = db.prepare('SELECT id FROM blog_posts WHERE slug = ? AND id != ?').get(p.slug, id);
  if (dup) return res.status(409).json({ error: '此 slug 已存在' });

  // Set publishedAt on first publish; preserve existing on re-edit
  let publishedAt = existing.publishedAt;
  if (p.status === 'published' && !publishedAt) {
    publishedAt = new Date().toISOString().replace('T',' ').split('.')[0];
  }

  try {
    db.prepare(`UPDATE blog_posts SET
      slug=?, categoryId=?, primaryLang=?,
      title_zh=?, body_zh=?, excerpt_zh=?, metaDesc_zh=?,
      title_ja=?, body_ja=?, excerpt_ja=?, metaDesc_ja=?,
      title_en=?, body_en=?, excerpt_en=?, metaDesc_en=?,
      coverImage=?, status=?, publishedAt=?, updatedAt=CURRENT_TIMESTAMP
      WHERE id=?`).run(
      p.slug, p.categoryId, p.primaryLang,
      p.title_zh, p.body_zh, p.excerpt_zh, p.metaDesc_zh,
      p.title_ja, p.body_ja, p.excerpt_ja, p.metaDesc_ja,
      p.title_en, p.body_en, p.excerpt_en, p.metaDesc_en,
      p.coverImage, p.status, publishedAt, id
    );
    res.json({ id, slug: p.slug, status: p.status, publishedAt });
  } catch (e) {
    res.status(500).json({ error: '更新失敗：' + e.message });
  }
});

// Delete post
app.delete('/api/blog/posts/:id', requireAuth, (req, res) => {
  const id = parseInt(req.params.id);
  db.prepare('DELETE FROM blog_posts WHERE id = ?').run(id);
  res.json({ success: true });
});

// Create / update / delete categories
app.post('/api/blog/categories', requireAuth, (req, res) => {
  const { id, slug, name_zh, name_ja, name_en, sortOrder } = req.body;
  if (!slug || !/^[a-z0-9-]+$/.test(slug)) return res.status(400).json({ error: 'slug 必須為小寫英數與連字號' });
  if (!name_zh || !name_zh.trim()) return res.status(400).json({ error: '中文分類名稱為必填' });
  const order = parseInt(sortOrder) || 0;
  try {
    if (id) {
      db.prepare('UPDATE blog_categories SET slug=?, name_zh=?, name_ja=?, name_en=?, sortOrder=? WHERE id=?')
        .run(slug, name_zh, name_ja || null, name_en || null, order, parseInt(id));
      res.json({ id: parseInt(id) });
    } else {
      const info = db.prepare('INSERT INTO blog_categories (slug, name_zh, name_ja, name_en, sortOrder) VALUES (?,?,?,?,?)')
        .run(slug, name_zh, name_ja || null, name_en || null, order);
      res.json({ id: info.lastInsertRowid });
    }
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: '此 slug 已存在' });
    res.status(500).json({ error: '儲存分類失敗：' + e.message });
  }
});
app.delete('/api/blog/categories/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM blog_categories WHERE id = ?').run(parseInt(req.params.id));
  res.json({ success: true });
});

// ==================== START ====================
app.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════╗');
  console.log('  ║   大阪旅行日民宿 - 後台管理系統     ║');
  console.log('  ╠══════════════════════════════════════╣');
  console.log(`  ║   http://localhost:${PORT}/admin.html    ║`);
  console.log(`  ║   http://localhost:${PORT}/             ║`);
  console.log('  ╠══════════════════════════════════════╣');
  console.log('  ║   SEO: sitemap.xml ✓ robots.txt ✓   ║');
  console.log('  ║   SSR: Room pages pre-rendered ✓     ║');
  console.log('  ╚══════════════════════════════════════╝');
  console.log('');

  // Warm up iCal caches for cross-property search; refresh every 30 min
  refreshAllIcals().catch(e => console.error('[iCal] Initial refresh failed:', e.message));
  setInterval(() => {
    refreshAllIcals().catch(e => console.error('[iCal] Periodic refresh failed:', e.message));
  }, 30 * 60 * 1000);
});
