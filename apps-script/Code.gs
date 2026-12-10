/**
 * PHOTOBOOTH — Backend Google Apps Script (gratis)
 * ------------------------------------------------------------------
 * Tablet mengirim foto → disimpan ke Google Drive kamu (1 folder per acara)
 * → dicatat di Google Sheet "Photobooth — Database" (1 baris per foto)
 * → file di-share "siapa saja yang punya link" → halaman tamu (QR) mengambil foto.
 *
 * PASANG (sekali saja, ±5 menit):
 *  1. Buka https://script.google.com → New project → hapus isi editor → tempel file ini.
 *  2. Ganti TOKEN di bawah dengan teks acak (samakan dengan Admin › Drive & QR › Token).
 *  3. Klik Deploy › New deployment › ikon ⚙ › Web app
 *       Execute as: Me        Who has access: Anyone
 *  4. Authorize access → pilih akun → Advanced → Go to … (unsafe) → Allow.
 *  5. Salin "Web app URL" (berakhiran /exec) → tempel di Admin › Drive & QR › URL Web App.
 *
 * UPDATE KODE: Deploy › Manage deployments › ✎ (edit) › Version: New version › Deploy.
 *              (URL tetap sama — tidak perlu ganti QR / pengaturan tablet.)
 *
 * KEAMANAN: ganti TOKEN hanya di editor Apps Script. JANGAN commit token asli ke GitHub.
 *
 * LIVE PHOTO WALL (v1.2.0): situs undangan (mis. zidan-silvi) memakai TOKEN yang sama untuk
 *   - membaca daftar foto satu acara dari database (hasil photobooth + foto kiriman tamu),
 *   - menyimpan foto kiriman tamu ke subfolder "Foto tamu" di folder acara,
 *   - mengatur kolom "Status layar" (tampil / menunggu / disembunyikan).
 *   Status layar juga bisa diubah langsung di Google Sheet: ketik "disembunyikan" untuk menyembunyikan foto dari layar.
 */
const CONFIG = {
  TOKEN: 'GANTI-DENGAN-TOKEN-RAHASIA',
  ROOT_FOLDER_NAME: 'Photobooth',   // folder induk di My Drive (dibuat otomatis)
  ROOT_FOLDER_ID: '',               // opsional: ID folder tertentu (dari URL folder Drive)
  SHEET_ID: '',                     // opsional: ID Google Sheet database (kosong = dibuat otomatis di folder induk)
  PUBLIC_EVENT_FOLDER: false,       // true = folder acara bisa dibuka siapa saja yang punya link (QR galeri)
  MAX_BYTES: 25 * 1024 * 1024,      // batas ukuran 1 foto
  TIME_ZONE: 'Asia/Jakarta',        // zona waktu kolom "Waktu" di database
};

const VERSION = '1.2.0';
const DB_HEADER = ['Waktu', 'Kode', 'Acara', 'Folder', 'Bingkai', 'Nama file', 'Link Drive', 'Ukuran (KB)', 'Sumber', 'Pengirim', 'Pesan', 'Status layar'];
const COL = { time: 0, code: 1, event: 2, folder: 3, frame: 4, name: 5, link: 6, kb: 7, source: 8, from: 9, msg: 10, status: 11 };
const GUEST_SUBFOLDER = 'Foto tamu';
const WALL_MAX = 1500;            // foto terbaru per acara yang dikirim ke photo wall
const ID_RE = /^[0-9A-Z]{8,16}$/;
const CACHE_TTL = 21600; // 6 jam (maksimum CacheService)

/* ---------------- endpoint: dipanggil tablet (POST) ---------------- */
function doPost(e) {
  let body = null;
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return json_({ ok: false, error: 'bad_json' }); }
  if (!body || body.token !== CONFIG.TOKEN) return json_({ ok: false, error: 'unauthorized' });
  try {
    if (body.action === 'ping') return json_(ping_(body));
    if (body.action === 'upload') return json_(upload_(body));
    if (body.action === 'wall') return json_(wall_(body));
    if (body.action === 'wall-upload') return json_(wallUpload_(body));
    if (body.action === 'wall-set') return json_(wallSet_(body));
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* ---------------- endpoint: dipanggil halaman tamu (GET) ------------ */
function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    const action = p.action || (p.s ? 'get' : 'info');
    if (action === 'get') return json_(get_(p.s));
    if (action === 'img') return json_(img_(p.s));
    return json_({ ok: true, service: 'photobooth', version: VERSION });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* ------------------------------ aksi ------------------------------- */
function ping_(b) {
  const root = rootFolder_();
  const out = { ok: true, version: VERSION, features: ['wall'], rootUrl: root.getUrl(), sheetUrl: dbSheet_().getParent().getUrl() };
  if (b.folder) {
    const f = eventFolder_(b.folder);
    out.eventUrl = f.getUrl();
    out.eventPublic = CONFIG.PUBLIC_EVENT_FOLDER;
  }
  return out;
}

function upload_(b) {
  const id = String(b.id || '').toUpperCase();
  if (!ID_RE.test(id)) throw new Error('id_invalid');
  if (!b.data) throw new Error('no_data');
  const mime = b.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const ext = mime === 'image/jpeg' ? 'jpg' : 'png';

  // Idempoten: tablet bisa mengulang upload yang sama (mis. koneksi putus saat respon)
  const existing = findFile_(id);
  if (existing) return fileInfo_(existing, { duplicate: true });

  const bytes = Utilities.base64Decode(b.data);
  if (bytes.length > CONFIG.MAX_BYTES) throw new Error('too_large');

  const folder = eventFolder_(b.folder || 'Tanpa Nama');
  const st = /^\d{8}-\d{6}$/.test(String(b.stamp || '')) ? b.stamp : Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const name = id + '_' + st + '_' + safe_(b.frame || 'foto', 24) + '.' + ext; // ID di depan → bisa dicari cepat
  const file = folder.createFile(Utilities.newBlob(bytes, mime, name));
  file.setDescription(JSON.stringify({ id: id, event: String(b.eventTitle || '').slice(0, 80), frame: String(b.frame || '').slice(0, 40) }));

  let shared = true;
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
  catch (err) { shared = false; } // akun Workspace bisa melarang share publik
  CacheService.getScriptCache().put('f:' + id, file.getId(), CACHE_TTL);
  try { // database: 1 baris per foto (gagal log tidak menggagalkan upload)
    dbSheet_().appendRow([new Date(), id, cell_(b.eventTitle, 80), folder.getName(), cell_(b.frame, 40), name, file.getUrl(), Math.round(bytes.length / 1024), 'Photobooth', '', '', '']);
  } catch (err) { console.error('log database gagal', err); }
  return fileInfo_(file, { shared: shared });
}

function get_(s) {
  const id = cleanId_(s);
  if (!ID_RE.test(id)) return { ok: false, error: 'id_invalid' };
  const f = findFile_(id);
  if (!f) return { ok: true, status: 'pending' };
  return fileInfo_(f, {});
}

function img_(s) {
  const id = cleanId_(s);
  if (!ID_RE.test(id)) return { ok: false, error: 'id_invalid' };
  const f = findFile_(id);
  if (!f) return { ok: true, status: 'pending' };
  if (f.getSize() > CONFIG.MAX_BYTES) return { ok: false, error: 'too_large' };
  const blob = f.getBlob();
  return { ok: true, status: 'ready', name: f.getName(), mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

/* --------------------- live photo wall (situs undangan) --------------------- */
/** Daftar foto satu acara, terbaru lebih dulu. { folder, folders:true → ikut daftar semua folder acara } */
function wall_(b) {
  const folder = safe_(b.folder || '', 100);
  const sh = dbSheet_();
  const n = sh.getLastRow();
  const out = { ok: true, version: VERSION, folder: folder, photos: [] };
  const rows = n >= 2 ? sh.getRange(2, 1, n - 1, DB_HEADER.length).getValues() : [];
  const fol = {};
  for (let i = rows.length - 1; i >= 0; i--) {         // baris terbawah = paling baru
    const r = rows[i];
    const fname = String(r[COL.folder] || '');
    if (b.folders && fname) {
      const e = fol[fname] || (fol[fname] = { name: fname, count: 0, last: '' });
      e.count++; const t = iso_(r[COL.time]); if (t > e.last) e.last = t;
    }
    if (!folder || fname !== folder || out.photos.length >= WALL_MAX) continue;
    const m = /\/d\/([\w-]{10,})/.exec(String(r[COL.link] || ''));
    if (!m) continue;
    out.photos.push({
      code: String(r[COL.code] || ''), fileId: m[1], time: iso_(r[COL.time]),
      src: /^tamu$/i.test(String(r[COL.source] || '')) ? 'guest' : 'booth',
      frame: String(r[COL.frame] || ''), from: String(r[COL.from] || ''), msg: String(r[COL.msg] || ''),
      st: status_(r[COL.status]),
    });
  }
  if (b.folders) out.folders = Object.keys(fol).map(function (k) { return fol[k]; }).sort(function (a, c) { return a.last < c.last ? 1 : -1; }).slice(0, 50);
  return out;
}

/** Foto kiriman tamu (JPEG) → folder acara › "Foto tamu" + 1 baris database (Sumber = Tamu). Idempoten per ID. */
function wallUpload_(b) {
  const id = String(b.id || '').toUpperCase();
  if (!ID_RE.test(id)) throw new Error('id_invalid');
  if (!b.data) throw new Error('no_data');
  const st = b.pending ? 'menunggu' : 'tampil';
  const existing = findFile_(id);
  if (existing) {                                       // kiriman ulang (mis. sinyal putus saat menunggu respon)
    const row = findRow_(id);
    if (!row) appendGuestRow_(b, id, existing, eventFolder_(b.folder || 'Tanpa Nama').getName(), st, Math.round(existing.getSize() / 1024));
    return fileInfo_(existing, { duplicate: true, code: id, time: row ? iso_(row.time) : new Date().toISOString(), st: row ? status_(row.status) : status_(st) });
  }
  const bytes = Utilities.base64Decode(b.data);
  if (bytes.length > CONFIG.MAX_BYTES) throw new Error('too_large');
  const ev = eventFolder_(b.folder || 'Tanpa Nama');
  const folder = subFolder_(ev, GUEST_SUBFOLDER);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const from = cleanText_(b.from, 40);
  const name = id + '_' + stamp + '_tamu' + (from ? '_' + safe_(from, 24) : '') + '.jpg';
  const file = folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', name));
  file.setDescription(JSON.stringify({ id: id, event: String(b.eventTitle || '').slice(0, 80), from: from, msg: cleanText_(b.msg, 100), source: 'tamu' }));
  let shared = true;
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
  catch (err) { shared = false; }
  CacheService.getScriptCache().put('f:' + id, file.getId(), CACHE_TTL);
  const now = appendGuestRow_(b, id, file, ev.getName(), st, Math.round(bytes.length / 1024));
  return fileInfo_(file, { shared: shared, code: id, time: now.toISOString(), st: status_(st) });
}

function appendGuestRow_(b, id, file, folderName, st, kb) {
  const now = new Date();
  dbSheet_().appendRow([now, id, cell_(b.eventTitle, 80), folderName, 'Foto tamu', file.getName(), file.getUrl(), kb,
    'Tamu', cell_(cleanText_(b.from, 40), 40), cell_(cleanText_(b.msg, 100), 100), st]);
  return now;
}

/** Ubah "Status layar" beberapa foto: { codes:[…], st:'show'|'wait'|'hide' } */
function wallSet_(b) {
  const word = { show: 'tampil', wait: 'menunggu', hide: 'disembunyikan' }[b.st];
  if (!word) throw new Error('bad_status');
  const want = {};
  (Array.isArray(b.codes) ? b.codes : []).slice(0, 500).forEach(function (c) { const id = cleanId_(c); if (ID_RE.test(id)) want[id] = true; });
  if (!Object.keys(want).length) throw new Error('no_codes');
  const sh = dbSheet_();
  const n = sh.getLastRow();
  if (n < 2) return { ok: true, changed: 0 };
  const codes = sh.getRange(2, COL.code + 1, n - 1, 1).getValues();
  let changed = 0;
  for (let i = 0; i < codes.length; i++) {
    if (want[String(codes[i][0]).toUpperCase()]) { sh.getRange(i + 2, COL.status + 1).setValue(word); changed++; }
  }
  return { ok: true, changed: changed, st: b.st };
}

function findRow_(id) {
  const sh = dbSheet_();
  const n = sh.getLastRow();
  if (n < 2) return null;
  const rows = sh.getRange(2, 1, n - 1, DB_HEADER.length).getValues();
  for (let i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][COL.code]).toUpperCase() === id) return { time: rows[i][COL.time], status: rows[i][COL.status] };
  }
  return null;
}

function subFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

/** Kolom "Status layar": kosong/tampil → show · menunggu → wait · disembunyikan/sembunyi/ya → hide */
function status_(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s || s === 'tampil' || s === 'show') return 'show';
  if (s === 'menunggu' || s === 'wait') return 'wait';
  return 'hide';
}
function iso_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  const t = Date.parse(String(v || ''));
  return isNaN(t) ? '' : new Date(t).toISOString();
}
function cleanText_(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 80);
}
/** Teks untuk sel Sheet: diawali =, +, -, @ → diberi ' supaya tidak dibaca sebagai rumus. */
function cell_(s, max) {
  const t = cleanText_(s, max);
  return /^[=+\-@]/.test(t) ? "'" + t : t;
}

/* ----------------------------- helper ------------------------------ */
function findFile_(id) {
  const cache = CacheService.getScriptCache();
  const fid = cache.get('f:' + id);
  if (fid) {
    try { const f = DriveApp.getFileById(fid); if (!f.isTrashed()) return f; } catch (err) { /* lanjut cari */ }
  }
  const it = DriveApp.searchFiles("title contains '" + id + "' and trashed = false");
  while (it.hasNext()) {
    const f = it.next();
    if (f.getName().indexOf(id + '_') === 0) { cache.put('f:' + id, f.getId(), CACHE_TTL); return f; }
  }
  return null;
}

function fileInfo_(f, extra) {
  let meta = {};
  try { meta = JSON.parse(f.getDescription() || '{}'); } catch (err) { meta = {}; }
  const id = f.getId();
  return Object.assign({
    ok: true, status: 'ready', fileId: id, name: f.getName(), mime: f.getMimeType(), size: f.getSize(),
    eventTitle: meta.event || '',
    viewUrl: 'https://drive.google.com/file/d/' + id + '/view',
    downloadUrl: 'https://drive.google.com/uc?export=download&id=' + id,
  }, extra || {});
}

function rootFolder_() {
  if (CONFIG.ROOT_FOLDER_ID) return DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('rootId');
  if (id) {
    try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* buat ulang */ }
  }
  const it = DriveApp.getRootFolder().getFoldersByName(CONFIG.ROOT_FOLDER_NAME);
  const f = it.hasNext() ? it.next() : DriveApp.createFolder(CONFIG.ROOT_FOLDER_NAME);
  props.setProperty('rootId', f.getId());
  return f;
}

function eventFolder_(name) {
  const clean = safe_(name, 100) || 'Tanpa Nama';
  const props = PropertiesService.getScriptProperties();
  const key = 'folder:' + clean;
  const cached = props.getProperty(key);
  if (cached) {
    try { const f = DriveApp.getFolderById(cached); if (!f.isTrashed()) return f; } catch (err) { /* buat ulang */ }
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // cegah folder ganda saat upload bersamaan
  try {
    const again = props.getProperty(key);
    if (again && again !== cached) {
      try { return DriveApp.getFolderById(again); } catch (err) { /* lanjut */ }
    }
    const root = rootFolder_();
    const it = root.getFoldersByName(clean);
    const folder = it.hasNext() ? it.next() : root.createFolder(clean);
    if (CONFIG.PUBLIC_EVENT_FOLDER) {
      try { folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (err) { /* abaikan */ }
    }
    props.setProperty(key, folder.getId());
    return folder;
  } finally {
    lock.releaseLock();
  }
}

/** Google Sheet database (sheet "Foto"). Dibuat otomatis di folder induk bila SHEET_ID kosong. */
function dbSheet_() {
  const props = PropertiesService.getScriptProperties();
  let id = CONFIG.SHEET_ID || props.getProperty('sheetId');
  let ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (err) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('Photobooth — Database');
    try { ss.setSpreadsheetTimeZone(CONFIG.TIME_ZONE); } catch (err) { /* abaikan */ }
    DriveApp.getFileById(ss.getId()).moveTo(rootFolder_());
    props.setProperty('sheetId', ss.getId());
  }
  let sh = ss.getSheetByName('Foto');
  if (!sh) { sh = ss.getSheets()[0]; sh.setName('Foto'); }
  if (sh.getLastRow() === 0) { sh.appendRow(DB_HEADER); sh.setFrozenRows(1); sh.getRange(1, 1, 1, DB_HEADER.length).setFontWeight('bold'); props.setProperty('dbHeader', VERSION); }
  else if (props.getProperty('dbHeader') !== VERSION) {   // database lama (8 kolom): tambah judul kolom baru, isi lama tidak diubah
    const head = sh.getRange(1, 1, 1, DB_HEADER.length);
    const cur = head.getValues()[0];
    let fix = false;
    const next = DB_HEADER.map(function (h, i) { if (!String(cur[i] || '').trim()) { fix = true; return h; } return cur[i]; });
    if (fix) { head.setValues([next]); head.setFontWeight('bold'); }
    props.setProperty('dbHeader', VERSION);
  }
  return sh;
}

function cleanId_(s) { return String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, ''); }
function safe_(s, max) {
  return String(s || '').replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, max || 80);
}
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/** Opsional: jalankan sekali dari editor (pilih "setup" → Run) untuk memicu izin, membuat folder & database. */
function setup() {
  Logger.log('Folder Photobooth: ' + rootFolder_().getUrl());
  Logger.log('Database: ' + dbSheet_().getParent().getUrl());
}
