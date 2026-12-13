// ---- Load settings from a .env file next to server.js (KEY=VALUE per line) ----
try {
  require('fs').readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !m[0].trim().startsWith('#') && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  });
} catch (e) { /* no .env file: that is fine */ }

const express = require('express');
const multer = require('multer');
const { Database } = require('node-sqlite3-wasm'); // pure WebAssembly SQLite: no compiling, works on any Node/OS
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

// ---- Configuration ----
const SCHOOL = process.env.SCHOOL_NAME || 'Our School';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me';
const CLASSES = ['Primary One', 'Primary Two', 'Primary Three', 'Primary Four', 'Primary Five', 'Primary Six', 'Primary Seven'];
const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
if (PROD && ADMIN_PASSWORD === 'change-me') { console.error('STOP: set ADMIN_PASSWORD before running in production.'); process.exit(1); }
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, ''); // e.g. https://admissions.myschool.ug
const COUNTRY_CODE = (process.env.COUNTRY_CODE || '256').replace(/\D/g, ''); // for turning 0772... into +256772...
const DATA_DIR = process.env.DATA_DIR || '.';
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---- Database ----
try { fs.rmSync(path.join(DATA_DIR, 'school.db.lock'), { recursive: true, force: true }); } catch (e) { /* stale lock from an unclean shutdown; this app runs as one process */ }
const sqlite = new Database(path.join(DATA_DIR, 'school.db'));
const db = {
  exec: sql => sqlite.exec(sql),
  prepare: sql => ({
    run: (...a) => { const r = sqlite.run(sql, a); return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }; },
    get: (...a) => sqlite.get(sql, a) || undefined,
    all: (...a) => sqlite.all(sql, a),
  }),
};
db.exec(`
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_name TEXT NOT NULL, class TEXT NOT NULL, age INTEGER NOT NULL, gender TEXT NOT NULL,
  parent_email TEXT NOT NULL, past_results TEXT NOT NULL, past_school_name TEXT NOT NULL, past_school_contact TEXT NOT NULL,
  talents TEXT, parent_names TEXT NOT NULL, parent_occupations TEXT NOT NULL, photo TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, username TEXT, action TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS slots (id INTEGER PRIMARY KEY AUTOINCREMENT, starts_at TEXT NOT NULL, place TEXT, capacity INTEGER NOT NULL DEFAULT 1);
`);
const addCol = (name, def) => { if (!db.prepare('PRAGMA table_info(applications)').all().some(c => c.name === name)) db.exec(`ALTER TABLE applications ADD COLUMN ${name} ${def}`); };
addCol('results_files', "TEXT NOT NULL DEFAULT '[]'");
addCol('parent_phone', "TEXT NOT NULL DEFAULT ''");
addCol('payment_ref', "TEXT NOT NULL DEFAULT ''");
addCol('paid', 'INTEGER NOT NULL DEFAULT 0');
addCol('interview_slot_id', 'INTEGER');
addCol('interview_score', "TEXT NOT NULL DEFAULT ''");
addCol('interview_notes', "TEXT NOT NULL DEFAULT ''");

const getSetting = (k, d = '') => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : d; };
const setSetting = (k, v) => db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run(k, String(v));
[['open', '1'], ['fee_amount', '0'], ['fee_instructions', ''], ['letter_reporting', ''], ['letter_fees', ''], ['letter_extra', ''], ['letter_signatory', '']]
  .forEach(([k, v]) => db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)').run(k, v));
CLASSES.forEach(c => db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)').run('limit_' + c, '40'));
const classLimit = c => +getSetting('limit_' + c, '40');
const classAdmitted = c => db.prepare("SELECT COUNT(*) n FROM applications WHERE class=? AND status='admitted'").get(c).n;
const audit = (user, action, detail = '') => db.prepare('INSERT INTO audit (username,action,detail) VALUES (?,?,?)').run(user, action, String(detail).slice(0, 300));

// ---- Passwords and users ----
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPw = (pw, stored) => {
  const [salt, hash] = String(stored).split(':'); if (!salt || !hash) return false;
  const a = Buffer.from(hash, 'hex'), b = crypto.scryptSync(String(pw), salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
if (!db.prepare('SELECT COUNT(*) n FROM users').get().n)
  db.prepare("INSERT INTO users (username,name,password,role) VALUES ('admin','Head of admissions',?,'admin')").run(hashPw(ADMIN_PASSWORD));

// ---- Simple brute-force protection (in memory) ----
const fails = new Map();
const tooMany = (key, max) => { const f = fails.get(key); return !!f && f.until > Date.now() && f.n >= max; };
const noteFail = key => { const f = fails.get(key) || { n: 0, until: 0 }; if (f.until < Date.now()) f.n = 0; f.n++; f.until = Date.now() + 15 * 60 * 1000; fails.set(key, f); };

// ---- Email ----
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const isGmail = /@(gmail|googlemail)\.com$/i.test(SMTP_USER);
const SMTP_HOST = (process.env.SMTP_HOST || (isGmail ? 'smtp.gmail.com' : '')).trim();
const SMTP_PORT = +process.env.SMTP_PORT || (isGmail ? 465 : 587);
const SMTP_SECURE = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : SMTP_PORT === 465;
const SMTP_PASS = isGmail || /gmail/i.test(SMTP_HOST) ? (process.env.SMTP_PASS || '').replace(/\s+/g, '') : (process.env.SMTP_PASS || '');
const MAIL_CONFIGURED = !!SMTP_HOST && (!SMTP_USER || !!SMTP_PASS);
const MAIL_FROM = process.env.MAIL_FROM || `${SCHOOL} <${SMTP_USER || 'no-reply@school.local'}>`;
const mailer = MAIL_CONFIGURED ? nodemailer.createTransport({
  host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_SECURE, auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000,
}) : null;
function friendlyMailError(e) {
  if (e.code === 'EAUTH' || /535|Username and Password not accepted|Invalid login/i.test(e.message))
    return 'The mail server rejected the login. For Gmail, use a 16-character App Password (not your normal password) and make sure 2-Step Verification is on.';
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ENOTFOUND', 'ECONNREFUSED', 'EDNS'].includes(e.code))
    return 'Could not reach the mail server. Check the internet connection and the SMTP host and port.';
  return e.message;
}
async function sendMail(to, subject, text, attachments) {
  if (!mailer) { console.log(`[EMAIL NOT SENT - email is not set up] To: ${to} | ${subject}`); return { ok: false, error: 'Email is not set up on the server yet (add SMTP_USER and SMTP_PASS to the .env file).' }; }
  try { await mailer.sendMail({ from: MAIL_FROM, to, subject, text, attachments }); console.log(`[email sent] To: ${to} | ${subject}`); return { ok: true }; }
  catch (e) { console.error('[email FAILED]', to, e.code || '', e.message); return { ok: false, error: friendlyMailError(e) }; }
}

// ---- SMS (Africa's Talking). Set AT_USERNAME and AT_API_KEY in .env ----
const AT_USERNAME = (process.env.AT_USERNAME || '').trim(), AT_API_KEY = (process.env.AT_API_KEY || '').trim();
const AT_SENDER = (process.env.AT_SENDER_ID || '').trim();
const AT_URL = process.env.AT_URL || (process.env.AT_SANDBOX === 'true' ? 'https://api.sandbox.africastalking.com/version1/messaging' : 'https://api.africastalking.com/version1/messaging');
const SMS_CONFIGURED = !!(AT_USERNAME && AT_API_KEY);
function normalizePhone(p) {
  let s = String(p || '').replace(/[\s()-]/g, '');
  if (s.startsWith('+')) s = s.slice(1); else if (s.startsWith('00')) s = s.slice(2); else if (s.startsWith('0')) s = COUNTRY_CODE + s.slice(1);
  else if (!s.startsWith(COUNTRY_CODE)) s = COUNTRY_CODE + s;
  return /^\d{9,15}$/.test(s) ? '+' + s : null;
}
async function sendSMS(to, message) {
  if (!SMS_CONFIGURED) return { ok: false, error: 'SMS is not set up (add AT_USERNAME and AT_API_KEY to the .env file).' };
  const phone = normalizePhone(to); if (!phone) return { ok: false, error: 'No valid phone number on this application.' };
  try {
    const body = new URLSearchParams({ username: AT_USERNAME, to: phone, message });
    if (AT_SENDER) body.set('from', AT_SENDER);
    const r = await fetch(AT_URL, { method: 'POST', headers: { apiKey: AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    const rec = j.SMSMessageData && j.SMSMessageData.Recipients && j.SMSMessageData.Recipients[0];
    if (r.ok && rec && (rec.status === 'Success' || rec.statusCode === 101)) { console.log(`[sms sent] ${phone}`); return { ok: true }; }
    console.error('[sms FAILED]', phone, r.status, rec ? rec.status : '');
    return { ok: false, error: rec && rec.status ? 'SMS provider said: ' + rec.status : 'The SMS provider rejected the request (check AT_USERNAME and AT_API_KEY).' };
  } catch (e) { console.error('[sms FAILED]', e.message); return { ok: false, error: 'Could not reach the SMS provider.' }; }
}
const trackLink = () => PUBLIC_URL ? `${PUBLIC_URL}/track.html` : '';

// ---- Admission letter (PDF) ----
const logoPath = () => ['png', 'jpg'].map(e => path.join(DATA_DIR, 'logo.' + e)).find(p => fs.existsSync(p));
function letterPdf(a) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 60 }), chunks = [];
    doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const navy = '#12254a', W = doc.page.width - 120;
    const lp = logoPath(); let top = 60;
    if (lp) { try { doc.image(lp, 60, 55, { fit: [70, 70] }); } catch (e) { /* bad logo: skip */ } }
    doc.fillColor(navy).font('Helvetica-Bold').fontSize(22).text(SCHOOL, lp ? 145 : 60, 62, { width: W - (lp ? 85 : 0), align: lp ? 'left' : 'center' });
    doc.font('Helvetica').fontSize(11).fillColor('#5a6781').text('Admissions Office', lp ? 145 : 60, doc.y + 2, { width: W - (lp ? 85 : 0), align: lp ? 'left' : 'center' });
    top = Math.max(doc.y, lp ? 130 : 0) + 14;
    doc.moveTo(60, top).lineTo(60 + W, top).lineWidth(2).strokeColor('#c8961e').stroke();
    doc.fillColor('#1b2437').font('Helvetica').fontSize(11);
    doc.text('Date: ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }), 60, top + 16);
    doc.text(`Reference: ADM-${String(a.id).padStart(4, '0')}`);
    const photo = path.join(UPLOAD_DIR, a.photo);
    if (fs.existsSync(photo)) { try { doc.image(photo, 60 + W - 80, top + 14, { fit: [80, 100] }); } catch (e) { /* webp or unreadable: skip */ } }
    doc.moveDown(2).text(`Dear ${a.parent_names},`, 60);
    doc.moveDown(1).font('Helvetica-Bold').fontSize(15).fillColor(navy).text('OFFER OF ADMISSION', 60, doc.y, { width: W });
    doc.moveDown(.7).font('Helvetica').fontSize(11.5).fillColor('#1b2437')
      .text(`We are pleased to inform you that ${a.student_name} has been offered a place in ${a.class} at ${SCHOOL}.`, { width: W, lineGap: 3 });
    const rows = [['Student', a.student_name], ['Class', a.class]];
    const rep = getSetting('letter_reporting'); if (rep) rows.push(['Reporting date', rep]);
    doc.moveDown(1);
    rows.forEach(([k, v]) => { doc.font('Helvetica-Bold').text(k + ':  ', 60, doc.y, { continued: true }).font('Helvetica').text(v); });
    const fees = getSetting('letter_fees'); if (fees) { doc.moveDown(1).font('Helvetica-Bold').text('Fees and requirements').font('Helvetica').text(fees, { width: W, lineGap: 3 }); }
    const extra = getSetting('letter_extra'); if (extra) { doc.moveDown(1).text(extra, { width: W, lineGap: 3 }); }
    doc.moveDown(1).text('Please keep this letter and bring it with you when you report to the school. We look forward to welcoming your child.', { width: W, lineGap: 3 });
    doc.moveDown(3).text('Yours sincerely,').moveDown(2.2);
    doc.font('Helvetica-Bold').text(getSetting('letter_signatory') || 'The Headteacher').font('Helvetica').text(SCHOOL);
    doc.end();
  });
}

// ---- Uploads ----
const IMAGE = /^image\/(jpeg|png|webp)$/;
const DOCUMENT = /^(application\/pdf|image\/(jpeg|png|webp))$/;
const MAX_RESULT_FILES = 5;
const upload = multer({
  storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + path.extname(file.originalname).toLowerCase()) }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 + MAX_RESULT_FILES },
  fileFilter: (req, file, cb) => {
    const isPhoto = file.fieldname === 'photo';
    if ((isPhoto ? IMAGE : DOCUMENT).test(file.mimetype)) return cb(null, true);
    cb(new Error(isPhoto ? 'The passport photo must be a JPG, PNG or WebP image.' : 'Results documents must be PDF, JPG, PNG or WebP files.'));
  },
});
const uploadFields = upload.fields([{ name: 'photo', maxCount: 1 }, { name: 'results', maxCount: MAX_RESULT_FILES }]);
const handleUploads = (req, res, next) => uploadFields(req, res, err => {
  if (!err) return next();
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be 5 MB or smaller.'
    : (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') ? `You can upload up to ${MAX_RESULT_FILES} results documents.` : err.message;
  res.status(400).json({ error: msg });
});
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 } }).single('logo');

// ---- Sessions ----
const sessions = new Map();
const auth = (req, res, next) => {
  const t = req.get('x-token') || req.query.t, s = sessions.get(t);
  if (!s || s.expires < Date.now()) { sessions.delete(t); return res.status(401).json({ error: 'Please sign in.' }); }
  req.user = s; next();
};
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); // Express 4 does not catch async errors
const adminOnly = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Only an administrator can do this.' });
const dropSessions = username => { for (const [t, s] of sessions) if (s.username === username) sessions.delete(t); };

const app = express();
app.set('trust proxy', true);
app.use((req, res, next) => { // security headers, and HTTPS only when hosted
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  if (PROD && req.path !== '/api/status') {
    if (req.protocol !== 'https') return res.redirect(301, 'https://' + req.get('host') + req.originalUrl);
    res.set('Strict-Transport-Security', 'max-age=15552000');
  }
  next();
});
const applyHits = new Map(); // at most 10 applications per IP per hour (stops spam)
const applyLimit = (req, res, next) => {
  const now = Date.now(), h = (applyHits.get(req.ip) || []).filter(t => now - t < 3600000);
  if (h.length >= 10) return res.status(429).json({ error: 'Too many applications from this connection. Please try again in an hour.' });
  h.push(now); applyHits.set(req.ip, h); next();
};
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', auth, express.static(path.resolve(UPLOAD_DIR)));

const feeInfo = () => ({ amount: +getSetting('fee_amount', '0') || 0, instructions: getSetting('fee_instructions') });
app.get('/api/status', (req, res) => {
  res.json({ school: SCHOOL, maxResultFiles: MAX_RESULT_FILES, open: getSetting('open') === '1', classes: CLASSES, fee: feeInfo() });
});

// ---- Parents: apply ----
app.post('/api/apply', applyLimit, handleUploads, (req, res) => {
  const photo = (req.files && req.files.photo || [])[0];
  const results = (req.files && req.files.results) || [];
  const fail = (code, error) => { [photo, ...results].filter(Boolean).forEach(f => fs.unlink(f.path, () => {})); res.status(code).json({ error }); };
  if (getSetting('open') !== '1') return fail(403, 'Admissions are currently closed.');
  const b = req.body, fee = feeInfo();
  const required = ['student_name', 'class', 'age', 'gender', 'parent_email', 'parent_phone', 'past_school_name', 'past_school_contact', 'parent_names', 'parent_occupations'];
  if (required.some(k => !b[k] || !String(b[k]).trim())) return fail(400, 'Please fill in every required field.');
  if (!photo) return fail(400, 'Please upload a passport photo (JPG, PNG or WebP, up to 2 MB).');
  if (photo.size > 2 * 1024 * 1024) return fail(400, 'The passport photo must be 2 MB or smaller.');
  if (!results.length) return fail(400, 'Please upload at least one document showing the previous results (PDF, JPG, PNG or WebP).');
  if (!CLASSES.includes(b.class)) return fail(400, 'Choose a valid class.');
  if (!/^\S+@\S+\.\S+$/.test(b.parent_email)) return fail(400, 'Enter a valid parent email address.');
  const phone = normalizePhone(b.parent_phone); if (!phone) return fail(400, 'Enter a valid parent phone number.');
  if (fee.amount > 0 && !String(b.payment_ref || '').trim()) return fail(400, 'Please enter the mobile money transaction ID for the application fee.');
  const age = parseInt(b.age, 10);
  if (!(age >= 2 && age <= 25)) return fail(400, 'Enter a valid age.');
  const resultsFiles = JSON.stringify(results.map(f => ({ file: f.filename, name: path.basename(f.originalname).slice(0, 120) })));
  const r = db.prepare(`INSERT INTO applications
    (student_name,class,age,gender,parent_email,parent_phone,payment_ref,past_results,results_files,past_school_name,past_school_contact,talents,parent_names,parent_occupations,photo)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    b.student_name.trim(), b.class, age, b.gender, b.parent_email.trim(), phone, String(b.payment_ref || '').trim().slice(0, 60), (b.past_results || '').trim(), resultsFiles,
    b.past_school_name.trim(), b.past_school_contact.trim(), (b.talents || '').trim(), b.parent_names.trim(), b.parent_occupations.trim(), photo.filename);
  const id = r.lastInsertRowid, link = trackLink();
  sendMail(b.parent_email, `Application received for ${b.student_name} - ${SCHOOL}`,
    `Dear ${b.parent_names},\n\nWe have received the application for ${b.student_name} (${b.class}). Our admissions office will review it and reply to this email address.\n\nReference number: ${id}\n${link ? `\nTrack your application, book an interview and download your letter here:\n${link}\n(Use the reference number and this email address.)\n` : ''}\n${SCHOOL}`);
  sendSMS(phone, `${SCHOOL}: application received for ${b.student_name}. Reference no. ${id}.${link ? ' Track it: ' + link : ''}`);
  res.json({ ok: true, reference: id });
});

// ---- Parents: track an application (reference number + email) ----
function findApp(req) {
  const key = 'track|' + req.ip;
  if (tooMany(key, 15)) return { code: 429, error: 'Too many tries. Please wait 15 minutes and try again.' };
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(parseInt(String(req.body.ref || '').replace(/\D/g, ''), 10) || 0);
  if (!a || a.parent_email.toLowerCase() !== String(req.body.email || '').trim().toLowerCase()) { noteFail(key); return { code: 404, error: 'We could not find an application with that reference number and email address.' }; }
  return { a };
}
const slotLabel = s => s ? { id: s.id, starts_at: s.starts_at, place: s.place } : null;
const slotsWithCounts = () => db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM applications WHERE interview_slot_id=s.id) booked FROM slots s ORDER BY starts_at`).all();
function trackPayload(a) {
  const fee = feeInfo(), slots = slotsWithCounts();
  const mine = slots.find(s => s.id === a.interview_slot_id);
  return {
    reference: a.id, student_name: a.student_name, class: a.class, status: a.status, applied: a.created_at,
    waitlist_position: a.status === 'waitlisted' ? db.prepare("SELECT COUNT(*) n FROM applications WHERE class=? AND status='waitlisted' AND id<=?").get(a.class, a.id).n : null,
    fee: fee.amount > 0 ? { amount: fee.amount, instructions: fee.instructions, payment_ref: a.payment_ref, paid: !!a.paid } : null,
    interview: slotLabel(mine),
    interview_slots: a.status === 'rejected' ? [] : slots.filter(s => s.booked < s.capacity || s.id === a.interview_slot_id).map(s => ({ id: s.id, starts_at: s.starts_at, place: s.place })),
    letter: a.status === 'admitted',
  };
}
app.post('/api/track', (req, res) => { const f = findApp(req); if (f.error) return res.status(f.code).json({ error: f.error }); res.json(trackPayload(f.a)); });
app.post('/api/track/book', (req, res) => {
  const f = findApp(req); if (f.error) return res.status(f.code).json({ error: f.error });
  const a = f.a, slot = db.prepare('SELECT * FROM slots WHERE id=?').get(parseInt(req.body.slot_id, 10) || 0);
  if (a.status === 'rejected') return res.status(400).json({ error: 'Interviews are not available for this application.' });
  if (!slot) return res.status(404).json({ error: 'That interview time is no longer available.' });
  const booked = db.prepare('SELECT COUNT(*) n FROM applications WHERE interview_slot_id=? AND id<>?').get(slot.id, a.id).n;
  if (booked >= slot.capacity) return res.status(409).json({ error: 'That interview time is full. Please choose another.' });
  db.prepare('UPDATE applications SET interview_slot_id=? WHERE id=?').run(slot.id, a.id);
  audit('parent', 'interview booked', `#${a.id} ${a.student_name} -> slot ${slot.id}`);
  res.json(trackPayload({ ...a, interview_slot_id: slot.id }));
});
app.post('/api/track/payment', (req, res) => {
  const f = findApp(req); if (f.error) return res.status(f.code).json({ error: f.error });
  const ref = String(req.body.payment_ref || '').trim().slice(0, 60); if (!ref) return res.status(400).json({ error: 'Enter the transaction ID.' });
  db.prepare('UPDATE applications SET payment_ref=? WHERE id=?').run(ref, f.a.id);
  res.json(trackPayload({ ...f.a, payment_ref: ref }));
});
app.post('/api/track/letter', wrap(async (req, res) => {
  const f = findApp(req); if (f.error) return res.status(f.code).json({ error: f.error });
  if (f.a.status !== 'admitted') return res.status(400).json({ error: 'The admission letter is available once the child is admitted.' });
  res.type('application/pdf').send(await letterPdf(f.a));
}));

// ---- Admin: sign in ----
app.post('/api/admin/login', (req, res) => {
  const username = String(req.body.username || 'admin').trim().toLowerCase(), key = 'login|' + req.ip + '|' + username;
  if (tooMany(key, 5)) return res.status(429).json({ error: 'Too many wrong attempts. Please wait 15 minutes and try again.' });
  const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(username);
  if (!u || !checkPw(req.body.password, u.password)) { noteFail(key); return res.status(401).json({ error: 'Wrong username or password.' }); }
  fails.delete(key);
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { username: u.username, name: u.name, role: u.role, expires: Date.now() + 12 * 3600 * 1000 });
  audit(u.username, 'signed in');
  res.json({ token, username: u.username, name: u.name, role: u.role });
});

// ---- Admin: overview ----
app.get('/api/admin/overview', auth, (req, res) => {
  const byClass = db.prepare(`SELECT class, COUNT(*) total, SUM(status='admitted') admitted, SUM(status='pending') pending,
    SUM(status='waitlisted') waitlisted, SUM(status='rejected') rejected FROM applications GROUP BY class`).all();
  const slots = slotsWithCounts();
  res.json({
    school: SCHOOL, me: { username: req.user.username, name: req.user.name, role: req.user.role },
    mailConfigured: MAIL_CONFIGURED, mailFrom: MAIL_CONFIGURED ? MAIL_FROM : '', smsConfigured: SMS_CONFIGURED, publicUrl: PUBLIC_URL,
    open: getSetting('open') === '1', classes: CLASSES, byClass,
    limits: Object.fromEntries(CLASSES.map(c => [c, classLimit(c)])),
    settings: { fee_amount: +getSetting('fee_amount', '0') || 0, fee_instructions: getSetting('fee_instructions'), letter_reporting: getSetting('letter_reporting'),
      letter_fees: getSetting('letter_fees'), letter_extra: getSetting('letter_extra'), letter_signatory: getSetting('letter_signatory'), has_logo: !!logoPath() },
    slots,
    applications: db.prepare('SELECT * FROM applications ORDER BY id DESC').all().map(a => ({ ...a, results_files: JSON.parse(a.results_files || '[]') })),
  });
});

// ---- Admin: settings (administrators only) ----
app.post('/api/admin/settings', auth, adminOnly, (req, res) => {
  const b = req.body;
  if (typeof b.open === 'boolean') setSetting('open', b.open ? 1 : 0);
  if (b.limits) {
    for (const c of CLASSES) if (b.limits[c] !== undefined) {
      const n = parseInt(b.limits[c], 10); if (!(n >= 0)) return res.status(400).json({ error: 'Each class limit must be zero or more.' });
      setSetting('limit_' + c, n);
    }
  }
  if (b.fee_amount !== undefined) { const n = parseInt(b.fee_amount, 10); if (!(n >= 0)) return res.status(400).json({ error: 'The fee must be zero or more.' }); setSetting('fee_amount', n); }
  ['fee_instructions', 'letter_reporting', 'letter_fees', 'letter_extra', 'letter_signatory'].forEach(k => { if (typeof b[k] === 'string') setSetting(k, b[k].trim().slice(0, 2000)); });
  audit(req.user.username, 'changed settings', Object.keys(b).join(', '));
  res.json({ ok: true });
});
app.post('/api/admin/logo', auth, adminOnly, (req, res) => logoUpload(req, res, err => {
  if (err) return res.status(400).json({ error: 'The logo must be 1 MB or smaller.' });
  const f = req.file; if (!f) return res.status(400).json({ error: 'Choose a logo file.' });
  const ext = f.mimetype === 'image/png' ? 'png' : f.mimetype === 'image/jpeg' ? 'jpg' : null;
  if (!ext) return res.status(400).json({ error: 'The logo must be a PNG or JPG image.' });
  ['png', 'jpg'].forEach(e => fs.rmSync(path.join(DATA_DIR, 'logo.' + e), { force: true }));
  fs.writeFileSync(path.join(DATA_DIR, 'logo.' + ext), f.buffer);
  audit(req.user.username, 'uploaded school logo'); res.json({ ok: true });
}));

// ---- Admin: decisions ----
app.post('/api/admin/applications/:id/decision', auth, wrap(async (req, res) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(req.params.id);
  if (!a) return res.status(404).json({ error: 'Application not found.' });
  const { status, message } = req.body;
  if (!['admitted', 'rejected', 'pending', 'waitlisted'].includes(status)) return res.status(400).json({ error: 'Invalid decision.' });
  if (status === 'admitted' && a.status !== 'admitted') {
    const n = classAdmitted(a.class), lim = classLimit(a.class);
    if (n >= lim) return res.status(409).json({ error: `${a.class} is full (${n} of ${lim} places taken). Put this child on the waiting list, or raise the limit under Settings.`, canWaitlist: true });
  }
  db.prepare('UPDATE applications SET status=? WHERE id=?').run(status, a.id);
  audit(req.user.username, status, `#${a.id} ${a.student_name} (${a.class})`);
  const out = { ok: true, to: a.parent_email, emailed: null, emailError: null, smsed: null, smsError: null };
  if (status !== 'pending') {
    const verdict = { admitted: `We are pleased to offer ${a.student_name} a place in ${a.class}.`,
      rejected: `After careful review, we are unable to offer ${a.student_name} a place in ${a.class} at this time.`,
      waitlisted: `${a.class} is full at the moment, so ${a.student_name} has been placed on our waiting list. We will contact you immediately if a place becomes available.` }[status];
    let attachments;
    if (status === 'admitted') attachments = [{ filename: `Admission-letter-${a.student_name.replace(/[^A-Za-z0-9]+/g, '-')}.pdf`, content: await letterPdf(a) }];
    const m = await sendMail(a.parent_email, `Admission decision for ${a.student_name} - ${SCHOOL}`,
      `Dear ${a.parent_names},\n\n${verdict}\n\n${status === 'admitted' ? 'Your admission letter is attached to this email.\n\n' : ''}${message ? message + '\n\n' : ''}${SCHOOL} Admissions Office`, attachments);
    out.emailed = m.ok; out.emailError = m.ok ? null : m.error;
    const sms = { admitted: `${SCHOOL}: ${a.student_name} has been ADMITTED to ${a.class}. Your admission letter was emailed to you.`,
      rejected: `${SCHOOL}: we are unable to offer ${a.student_name} a place in ${a.class}. Please check your email for details.`,
      waitlisted: `${SCHOOL}: ${a.student_name} is on the waiting list for ${a.class}. We will call you if a place opens.` }[status];
    if (SMS_CONFIGURED) { const s = await sendSMS(a.parent_phone, sms); out.smsed = s.ok; out.smsError = s.ok ? null : s.error; }
  }
  res.json(out);
}));
app.post('/api/admin/applications/:id/email', auth, wrap(async (req, res) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(req.params.id);
  if (!a || !req.body.message) return res.status(400).json({ error: 'Write a message first.' });
  const r = await sendMail(a.parent_email, `About ${a.student_name}'s application - ${SCHOOL}`, `Dear ${a.parent_names},\n\n${req.body.message}\n\n${SCHOOL} Admissions Office`);
  if (!r.ok) return res.status(502).json({ error: 'The email was NOT sent. ' + r.error });
  audit(req.user.username, 'emailed parent', `#${a.id}`); res.json({ ok: true, to: a.parent_email });
}));
app.post('/api/admin/test-email', auth, wrap(async (req, res) => {
  const to = String(req.body.to || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(to)) return res.status(400).json({ error: 'Enter a valid email address to send the test to.' });
  const r = await sendMail(to, `Test email from ${SCHOOL}`, `This is a test. If you can read this, the admissions portal can send email to parents.\n\n${SCHOOL}`);
  if (!r.ok) return res.status(502).json({ error: r.error }); res.json({ ok: true });
}));
app.post('/api/admin/test-sms', auth, wrap(async (req, res) => {
  const r = await sendSMS(req.body.to, `Test message from ${SCHOOL} admissions.`);
  if (!r.ok) return res.status(502).json({ error: r.error }); res.json({ ok: true });
}));
app.post('/api/admin/applications/:id/paid', auth, (req, res) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(req.params.id); if (!a) return res.status(404).json({ error: 'Application not found.' });
  db.prepare('UPDATE applications SET paid=? WHERE id=?').run(req.body.paid ? 1 : 0, a.id);
  audit(req.user.username, req.body.paid ? 'marked fee paid' : 'marked fee unpaid', `#${a.id} ${a.student_name} ref ${a.payment_ref}`); res.json({ ok: true });
});
app.post('/api/admin/applications/:id/interview', auth, (req, res) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(req.params.id); if (!a) return res.status(404).json({ error: 'Application not found.' });
  db.prepare('UPDATE applications SET interview_score=?, interview_notes=? WHERE id=?').run(String(req.body.score || '').trim().slice(0, 30), String(req.body.notes || '').trim().slice(0, 1000), a.id);
  audit(req.user.username, 'recorded interview result', `#${a.id} ${a.student_name}`); res.json({ ok: true });
});
app.get('/api/admin/applications/:id/letter.pdf', auth, wrap(async (req, res) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(req.params.id);
  if (!a || a.status !== 'admitted') return res.status(400).json({ error: 'The letter is only available for admitted students.' });
  res.type('application/pdf').send(await letterPdf(a));
}));

// ---- Admin: interview slots ----
app.post('/api/admin/slots', auth, (req, res) => {
  const when = String(req.body.starts_at || ''), cap = parseInt(req.body.capacity, 10) || 1;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(when)) return res.status(400).json({ error: 'Choose a date and time.' });
  if (!(cap >= 1 && cap <= 500)) return res.status(400).json({ error: 'Capacity must be 1 or more.' });
  db.prepare('INSERT INTO slots (starts_at,place,capacity) VALUES (?,?,?)').run(when, String(req.body.place || '').trim().slice(0, 120), cap);
  audit(req.user.username, 'added interview slot', when); res.json({ ok: true });
});
app.delete('/api/admin/slots/:id', auth, (req, res) => {
  const n = db.prepare('SELECT COUNT(*) n FROM applications WHERE interview_slot_id=?').get(req.params.id).n;
  if (n) return res.status(409).json({ error: `${n} applicant(s) have booked this time. Ask them to choose another before you remove it.` });
  db.prepare('DELETE FROM slots WHERE id=?').run(req.params.id); audit(req.user.username, 'removed interview slot', req.params.id); res.json({ ok: true });
});

// ---- Admin: export (opens in Excel) ----
app.get('/api/admin/export.csv', auth, (req, res) => {
  const q = [], p = [];
  if (CLASSES.includes(req.query.class)) { q.push('class=?'); p.push(req.query.class); }
  if (['pending', 'admitted', 'waitlisted', 'rejected'].includes(req.query.status)) { q.push('status=?'); p.push(req.query.status); }
  const rows = db.prepare(`SELECT * FROM applications ${q.length ? 'WHERE ' + q.join(' AND ') : ''} ORDER BY class, student_name`).all(...p);
  const slots = Object.fromEntries(db.prepare('SELECT * FROM slots').all().map(s => [s.id, s]));
  const cell = v => { v = String(v ?? '').replace(/\r?\n/g, ' '); if (/^[=+\-@]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const head = ['Ref', 'Student', 'Class', 'Age', 'Gender', 'Status', 'Parents', 'Parent email', 'Parent phone', 'Occupations', 'Previous school', 'School contact', 'Talents', 'Fee transaction ID', 'Fee paid', 'Interview', 'Interview score', 'Interview notes', 'Applied on'];
  const lines = [head.map(cell).join(',')].concat(rows.map(a => [a.id, a.student_name, a.class, a.age, a.gender, a.status, a.parent_names, a.parent_email, a.parent_phone, a.parent_occupations,
    a.past_school_name, a.past_school_contact, a.talents, a.payment_ref, a.paid ? 'Yes' : 'No', slots[a.interview_slot_id] ? slots[a.interview_slot_id].starts_at.replace('T', ' ') : '', a.interview_score, a.interview_notes, a.created_at].map(cell).join(',')));
  audit(req.user.username, 'exported applications', `${rows.length} rows`);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="applications-${new Date().toISOString().slice(0, 10)}.csv"` }).send('\ufeff' + lines.join('\r\n'));
});

// ---- Admin: team accounts and activity log (administrators only) ----
app.get('/api/admin/users', auth, adminOnly, (req, res) => res.json({ users: db.prepare('SELECT id,username,name,role,active FROM users ORDER BY id').all() }));
app.post('/api/admin/users', auth, adminOnly, (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase(), name = String(req.body.name || '').trim(), role = req.body.role === 'admin' ? 'admin' : 'staff';
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Username: 3 to 30 letters, numbers, dots or dashes.' });
  if (!name) return res.status(400).json({ error: 'Enter the person\'s name.' });
  if (String(req.body.password || '').length < 8) return res.status(400).json({ error: 'The password must be at least 8 characters.' });
  if (db.prepare('SELECT 1 x FROM users WHERE username=?').get(username)) return res.status(409).json({ error: 'That username is already taken.' });
  db.prepare('INSERT INTO users (username,name,password,role) VALUES (?,?,?,?)').run(username, name, hashPw(req.body.password), role);
  audit(req.user.username, 'added user', `${username} (${role})`); res.json({ ok: true });
});
app.post('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id); if (!u) return res.status(404).json({ error: 'User not found.' });
  const activeAdmins = db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin' AND active=1").get().n;
  const willLoseAdmin = u.role === 'admin' && u.active && ((req.body.active === false) || (req.body.role === 'staff'));
  if (willLoseAdmin && activeAdmins <= 1) return res.status(400).json({ error: 'There must be at least one active administrator.' });
  if (req.body.password !== undefined) {
    if (String(req.body.password).length < 8) return res.status(400).json({ error: 'The password must be at least 8 characters.' });
    db.prepare('UPDATE users SET password=? WHERE id=?').run(hashPw(req.body.password), u.id); dropSessions(u.username); audit(req.user.username, 'reset password', u.username);
  }
  if (req.body.role === 'admin' || req.body.role === 'staff') { db.prepare('UPDATE users SET role=? WHERE id=?').run(req.body.role, u.id); dropSessions(u.username); }
  if (typeof req.body.active === 'boolean') { db.prepare('UPDATE users SET active=? WHERE id=?').run(req.body.active ? 1 : 0, u.id); if (!req.body.active) dropSessions(u.username); audit(req.user.username, req.body.active ? 'reactivated user' : 'deactivated user', u.username); }
  res.json({ ok: true });
});
app.get('/api/admin/audit', auth, adminOnly, (req, res) => res.json({ log: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 200').all() }));

app.use((err, req, res, next) => { console.error('[error]', err.message); if (res.headersSent) return next(err); res.status(500).json({ error: 'Something went wrong on the server. Please try again.' }); });

app.listen(PORT, HOST, () => {
  console.log('Admission portal is running.');
  console.log(`  This computer:   http://localhost:${PORT}   (admin: http://localhost:${PORT}/admin.html)`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    Object.values(os.networkInterfaces()).flat().filter(n => n.family === 'IPv4' && !n.internal)
      .forEach(n => console.log(`  Other devices:   http://${n.address}:${PORT}   (same Wi-Fi/network; allow port ${PORT} in your firewall)`));
  }
  console.log(MAIL_CONFIGURED ? `  Email:           ON (sending as ${MAIL_FROM})` : '  Email:           OFF - parents will NOT receive emails until you set up the .env file (see env.example)');
  console.log(SMS_CONFIGURED ? '  SMS:             ON (Africa\'s Talking)' : '  SMS:             OFF (optional: add AT_USERNAME and AT_API_KEY to .env)');
  if (PROD && !PUBLIC_URL) console.warn('\nNOTE: PUBLIC_URL is not set. Parents will not get a tracking link in emails and texts.');
  if (ADMIN_PASSWORD === 'change-me') console.warn('\nWARNING: ADMIN_PASSWORD is still the default. Set your own before sharing the link.');
});

// Close the database cleanly when the host stops or restarts the app (keeps data safe)
['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, () => { try { sqlite.close(); } catch (e) { /* already closed */ } process.exit(0); }));
