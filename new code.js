import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import path from 'path';
import crypto from 'crypto';
import * as paychangu from './paychangu.js';
import { invoicePdf, quotationPdf, receiptPdf } from './docs.js';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROD = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
const DEV_SECRET = 'development-only-change-before-production';
let JWT_SECRET = process.env.JWT_SECRET || DEV_SECRET; // in production, init() generates and stores one if the variable is missing
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (PostgreSQL). Example: postgresql://user:pass@localhost:5432/infinity');
  process.exit(1);
}

// NUMERIC -> number, DATE -> 'YYYY-MM-DD' string (avoids timezone shifts)
pg.types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
pg.types.setTypeParser(1082, (v) => v);

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: PROD && process.env.DATABASE_SSL !== 'false' ? { rejectUnauthorized: false } : undefined,
});
const db = (text, params = []) => pool.query(text, params);

const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  crossOriginResourcePolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'unsafe-inline'"], // the UI uses inline onclick/onsubmit handlers
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: PROD ? [] : null,
    },
  },
}));
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error('CORS origin not allowed'));
  },
}));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false }));
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again in a few minutes.' } });
// PayChangu webhook needs the RAW body for signature verification, so it is mounted before express.json
app.post('/api/webhooks/paychangu', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
  if (!paychangu.validSignature(req.body, req.headers.signature)) return res.status(403).json({ error: 'Invalid signature' });
  let body = {};
  try { body = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: 'Bad payload' }); }
  const txRef = body.tx_ref || body.data?.tx_ref || body.reference;
  if (txRef) {
    const { rows: [p] } = await db("SELECT * FROM payments WHERE reference=$1 AND provider='paychangu'", [String(txRef)]);
    if (p) await settleOnline(p); // re-verifies with PayChangu before marking anything paid
  }
  res.json({ ok: true });
});
// Larger JSON bodies only where base64 attachments are accepted
app.use(['/api/quotations', '/api/messages'], express.json({ limit: '14mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- schema ---------- */
const schema = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, phone TEXT DEFAULT '', email TEXT DEFAULT '', role TEXT NOT NULL CHECK(role IN ('admin','customer')), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username));
CREATE TABLE IF NOT EXISTS quotations (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, description TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'Pending', amount NUMERIC, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS required_date DATE;
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS admin_note TEXT DEFAULT '';
CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES users(id), quotation_id TEXT, description TEXT NOT NULL, amount NUMERIC NOT NULL, status TEXT NOT NULL DEFAULT 'Unpaid', due_date DATE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id), customer_id TEXT NOT NULL REFERENCES users(id), method TEXT NOT NULL, amount NUMERIC NOT NULL, reference TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'Pending', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
ALTER TABLE payments ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES users(id), sender TEXT NOT NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE messages ALTER COLUMN is_read SET DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS notifications (id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, page TEXT DEFAULT 'dashboard', is_read BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS idx_quotes_customer ON quotations(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_messages_customer ON messages(customer_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);
ALTER TABLE users ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '', unit_price NUMERIC NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS product_id TEXT;
CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS idx_attachments_ref ON attachments(kind, ref_id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_url TEXT;
`;

// Collision-free ID counters (replaces COUNT(*)+1, which can duplicate under concurrency or after deletes)
const COUNTERS = {
  customer: { table: 'users', prefix: 'CUS', seq: 'seq_customers', width: 4, where: "role='customer'" },
  quotation: { table: 'quotations', prefix: 'QT', seq: 'seq_quotations', width: 6 },
  invoice: { table: 'invoices', prefix: 'INV', seq: 'seq_invoices', width: 6 },
  payment: { table: 'payments', prefix: 'PAY', seq: 'seq_payments', width: 6 },
  message: { table: 'messages', prefix: 'MSG', seq: 'seq_messages', width: 8 },
  attachment: { table: 'attachments', prefix: 'ATT', seq: 'seq_attachments', width: 6 },
  product: { table: 'products', prefix: 'PRD', seq: 'seq_products', width: 4 },
};
async function syncCounters() {
  for (const c of Object.values(COUNTERS)) {
    await db(`CREATE SEQUENCE IF NOT EXISTS ${c.seq}`);
    const { rows } = await db(
      `SELECT COALESCE(MAX(SUBSTRING(id FROM '[0-9]+$')::bigint),0) AS n FROM ${c.table} WHERE id ~ $1 ${c.where ? 'AND ' + c.where : ''}`,
      [`^${c.prefix}-[0-9]{1,9}$`],
    );
    if (rows[0].n > 0) await db('SELECT setval($1,$2,true)', [c.seq, rows[0].n]);
  }
}
async function nextId(kind, client = pool) {
  const c = COUNTERS[kind];
  const { rows } = await client.query('SELECT nextval($1) AS n', [c.seq]);
  return `${c.prefix}-${String(rows[0].n).padStart(c.width, '0')}`;
}

const SEED_SERVICES = ['Printing', 'Photocopying', 'Typing', 'Scanning', 'Lamination', 'Binding', 'Screen printing', 'Visa application', 'Business certificate registration', 'Wedding card design', 'Business card design', 'Poster design', 'Flyer design', 'Supply of T-shirts, golf shirts & caps', 'Portrait printing', 'Banner printing'];
async function init() {
  await db(schema);
  if (PROD && JWT_SECRET === DEV_SECRET) {
    // No JWT_SECRET variable set: create a random secret once and keep it in the database so logins survive restarts.
    const { rows: [row] } = await db("SELECT value FROM settings WHERE key='jwt_secret'");
    if (row && row.value.length >= 32) JWT_SECRET = row.value;
    else {
      JWT_SECRET = crypto.randomBytes(48).toString('base64url');
      await db("INSERT INTO settings(key,value) VALUES('jwt_secret',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JWT_SECRET]);
      console.log('JWT_SECRET was not set; generated and stored a secret in the database.');
    }
  }
  await syncCounters();
  if ((await db('SELECT COUNT(*)::int AS n FROM products')).rows[0].n === 0) {
    for (const name of SEED_SERVICES) await db('INSERT INTO products(id,name,unit_price) VALUES($1,$2,0)', [await nextId('product'), name]); // price 0 = "on request"
  }
  if (PROD) {
    // Older versions seeded demo accounts with the password "password". Never leave those usable in production.
    const envPw = process.env.ADMIN_PASSWORD || '';
    const { rows: demo } = await db("SELECT id,role,username,password_hash FROM users WHERE LOWER(username) IN ('admin','customer')");
    for (const u of demo) {
      if (!(await bcrypt.compare('password', u.password_hash))) continue;
      if (u.role === 'admin' && envPw.length >= 8 && u.username.toLowerCase() === (process.env.ADMIN_USERNAME || 'admin').toLowerCase()) {
        await db('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(envPw, 12), u.id]);
        console.log('Default admin password replaced with ADMIN_PASSWORD.');
      } else {
        await db('UPDATE users SET active=FALSE WHERE id=$1', [u.id]);
        console.log(`Disabled demo account "${u.username}" (it still had the default password).`);
      }
    }
  }
  const { rows } = await db("SELECT COUNT(*)::int AS n FROM users WHERE role='admin' AND active");
  if (rows[0].n > 0) return;
  if (PROD) {
    const pw = process.env.ADMIN_PASSWORD;
    if (!pw || pw.length < 8) {
      console.warn('WARNING: no admin account exists. Set ADMIN_USERNAME and ADMIN_PASSWORD (min 8 chars) and restart.');
      return;
    }
    await db('INSERT INTO users(id,name,username,password_hash,role) VALUES($1,$2,$3,$4,$5)',
      ['ADM-' + Date.now().toString(36).toUpperCase(), 'INFINITY Administrator', process.env.ADMIN_USERNAME || 'admin', await bcrypt.hash(pw, 12), 'admin']);
    console.log('Admin account created from ADMIN_USERNAME / ADMIN_PASSWORD.');
  } else {
    // Local development only
    await db('INSERT INTO users(id,name,username,password_hash,role) VALUES($1,$2,$3,$4,$5)',
      ['ADM-0001', 'INFINITY Administrator', 'admin', await bcrypt.hash('password', 10), 'admin']);
    await db('INSERT INTO users(id,name,username,password_hash,email,role) VALUES($1,$2,$3,$4,$5,$6)',
      [await nextId('customer'), 'Demo Customer', 'customer', await bcrypt.hash('password', 10), 'customer@infinity.local', 'customer']);
    console.log('Development mode: seeded admin/password and customer/password.');
  }
}

/* ---------- helpers ---------- */
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const methods = ['Mpamba', 'Airtel Money', 'National Bank of Malawi', 'Standard Bank'];
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

async function auth(req, res, next) {
  let payload;
  try { payload = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), JWT_SECRET); } catch { return bad(res, 'Unauthorized', 401); }
  try {
    const { rows: [u] } = await db('SELECT role,name,active FROM users WHERE id=$1', [payload.id]);
    if (!u || !u.active) return bad(res, 'Unauthorized', 401);
    req.user = { ...payload, role: u.role, name: u.name };
    next();
  } catch (e) { next(e); }
}
const role = (...roles) => (req, res, next) => (roles.includes(req.user.role) ? next() : bad(res, 'Forbidden', 403));
const isAdmin = (req) => req.user.role === 'admin';

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
async function notify(userIds, text, page = 'dashboard', client = pool) {
  for (const uid of userIds) await client.query('INSERT INTO notifications(user_id,text,page) VALUES($1,$2,$3)', [uid, text, page]);
}
const adminIds = async () => (await db("SELECT id FROM users WHERE role='admin'")).rows.map((r) => r.id);

const QSEL = `SELECT q.id,q.customer_id AS "customerId",u.name AS "customerName",q.title,q.description,q.quantity,q.required_date AS "requiredDate",q.notes,q.admin_note AS "adminNote",q.status,q.amount,q.product_id AS "productId",CASE WHEN pr.unit_price>0 THEN pr.unit_price*q.quantity END AS "suggestedAmount",q.created_at AS "createdAt" FROM quotations q JOIN users u ON u.id=q.customer_id LEFT JOIN products pr ON pr.id=q.product_id`;
const ISEL = `SELECT i.id,i.customer_id AS "customerId",u.name AS "customerName",i.quotation_id AS "quotationId",i.description,i.amount,i.status,i.due_date AS "dueDate",i.created_at AS "createdAt" FROM invoices i JOIN users u ON u.id=i.customer_id`;
const PSEL = `SELECT p.id,p.invoice_id AS "invoiceId",p.customer_id AS "customerId",u.name AS "customerName",p.method,p.amount,p.reference,p.status,p.provider,p.created_at AS "createdAt" FROM payments p JOIN users u ON u.id=p.customer_id`;


/* ---------- attachments ---------- */
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const MAX_FILE = 3 * 1024 * 1024;
const FILE_TYPES = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8,
  'image/png': (b) => b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/webp': (b) => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP',
  'application/pdf': (b) => b.slice(0, 4).toString() === '%PDF',
  'application/msword': (b) => b.slice(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': (b) => b.slice(0, 2).toString() === 'PK',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': (b) => b.slice(0, 2).toString() === 'PK',
};
const signedUrl = (prefix, key, claim) => `${prefix}?t=${jwt.sign({ [claim]: key }, JWT_SECRET, { expiresIn: '15m' })}`;
const fileUrl = (id) => signedUrl(`/files/${id}`, id, 'a');

async function saveFiles(client, files, kind, refId, userId) {
  if (files === undefined || files === null) return;
  if (!Array.isArray(files) || files.length > 3) throw new HttpError(400, 'You can attach up to 3 files');
  for (const f of files) {
    const mime = String(f?.type || '');
    if (!FILE_TYPES[mime]) throw new HttpError(400, 'Unsupported file type. Use JPG, PNG, WebP, PDF, Word or Excel files.');
    const buf = Buffer.from(String(f.data || ''), 'base64');
    if (!buf.length) throw new HttpError(400, 'Empty file');
    if (buf.length > MAX_FILE) throw new HttpError(400, 'Each file must be 3 MB or smaller');
    if (!FILE_TYPES[mime](buf)) throw new HttpError(400, 'File content does not match its type');
    const name = str(String(f.name || 'file').split(/[\\/]/).pop().replace(/[\x00-\x1f]/g, ''), 100) || 'file';
    await client.query('INSERT INTO attachments(id,kind,ref_id,owner_id,filename,mime,size,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [await nextId('attachment', client), kind, refId, userId, name, mime, buf.length, buf]);
  }
}
async function attach(rows, kind) {
  if (!rows.length) return rows;
  const { rows: fs } = await db('SELECT id,ref_id,filename,mime,size FROM attachments WHERE kind=$1 AND ref_id=ANY($2)', [kind, rows.map((r) => r.id)]);
  const by = {};
  for (const f of fs) (by[f.ref_id] ||= []).push({ id: f.id, name: f.filename, mime: f.mime, size: f.size, url: fileUrl(f.id) });
  rows.forEach((r) => { r.attachments = by[r.id] || []; });
  return rows;
}
app.get('/files/:id', async (req, res) => {
  try { if (jwt.verify(String(req.query.t || ''), JWT_SECRET).a !== req.params.id) throw new Error('mismatch'); } catch { return res.status(403).send('Link expired. Reopen it from the app.'); }
  const { rows: [f] } = await db('SELECT filename,mime,data FROM attachments WHERE id=$1', [req.params.id]);
  if (!f) return res.status(404).send('Not found');
  res.set({
    'Content-Type': f.mime,
    'Content-Disposition': `${f.mime.startsWith('image/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
    'Cache-Control': 'private, max-age=600',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  res.send(f.data);
});

/* ---------- settings ---------- */
const SETTING_DEFAULTS = { businessName: 'INFINITY GENERAL DEALERS & SUPPLIERS', businessAddress: 'Blantyre, Malawi', businessPhone: '+265 885 066 121 / +265 999 269 534', businessEmail: 'companylimited.infinity121@gmail.com', paymentInstructions: '' };
async function getSettings() {
  const { rows } = await db('SELECT key,value FROM settings');
  const out = { ...SETTING_DEFAULTS };
  rows.forEach((r) => { if (r.key in out) out[r.key] = r.value; });
  return out;
}
app.get('/api/settings', auth, async (req, res) => res.json({ ...(await getSettings()), onlinePayments: paychangu.enabled() }));
app.put('/api/settings', auth, role('admin'), async (req, res) => {
  for (const k of Object.keys(SETTING_DEFAULTS)) {
    if (req.body[k] === undefined) continue;
    const v = str(req.body[k], k === 'paymentInstructions' ? 1000 : 200);
    if (k === 'businessName' && !v) return bad(res, 'Business name is required');
    await db('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value', [k, v]);
  }
  res.json({ ...(await getSettings()), onlinePayments: paychangu.enabled() });
});

/* ---------- products / services catalogue ---------- */
const PRSEL = 'SELECT id,name,description,unit_price AS "unitPrice",active FROM products';
app.get('/api/products', auth, async (req, res) => {
  res.json((await db(`${PRSEL} ${isAdmin(req) ? '' : 'WHERE active'} ORDER BY name`)).rows);
});
app.post('/api/products', auth, role('admin'), async (req, res) => {
  const name = str(req.body.name, 120), price = Number(req.body.unitPrice || 0);
  if (!name || !(price >= 0)) return bad(res, 'Name and a valid price are required');
  const id = await nextId('product');
  await db('INSERT INTO products(id,name,description,unit_price) VALUES($1,$2,$3,$4)', [id, name, str(req.body.description, 500), price]);
  res.status(201).json((await db(`${PRSEL} WHERE id=$1`, [id])).rows[0]);
});
app.patch('/api/products/:id', auth, role('admin'), async (req, res) => {
  const b = req.body;
  const price = b.unitPrice === undefined ? null : Number(b.unitPrice);
  if (price !== null && !(price >= 0)) return bad(res, 'Invalid price');
  const r = await db('UPDATE products SET name=COALESCE($1,name),description=COALESCE($2,description),unit_price=COALESCE($3,unit_price),active=COALESCE($4,active) WHERE id=$5 RETURNING id',
    [b.name === undefined ? null : str(b.name, 120) || null, b.description === undefined ? null : str(b.description, 500), price, typeof b.active === 'boolean' ? b.active : null, req.params.id]);
  if (!r.rowCount) return bad(res, 'Product not found', 404);
  res.json((await db(`${PRSEL} WHERE id=$1`, [req.params.id])).rows[0]);
});

/* ---------- PDF + CSV downloads (short-lived signed links so WebView/browser downloads work) ---------- */
const csvCell = (v) => { let t = String(v ?? ''); if (/^[=+\-@]/.test(t)) t = "'" + t; return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
const toCsv = (cols, rows) => [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c[1]])).join(','))].join('\n');
const custOf = async (id) => (await db('SELECT id,name,phone,email FROM users WHERE id=$1', [id])).rows[0] || { id, name: '-' };

app.get('/api/documents/link', auth, async (req, res) => {
  const type = String(req.query.type || ''), id = str(req.query.id, 40);
  let owner;
  if (type === 'invoice') owner = (await db('SELECT customer_id FROM invoices WHERE id=$1', [id])).rows[0]?.customer_id;
  else if (type === 'quotation') owner = (await db('SELECT customer_id FROM quotations WHERE id=$1', [id])).rows[0]?.customer_id;
  else if (type === 'receipt') owner = (await db("SELECT customer_id FROM payments WHERE id=$1 AND status='Confirmed'", [id])).rows[0]?.customer_id;
  else if (['invoices-csv', 'payments-csv'].includes(type)) { if (!isAdmin(req)) return bad(res, 'Forbidden', 403); owner = req.user.id; }
  else return bad(res, 'Unknown document type');
  if (!owner) return bad(res, 'Document not found', 404);
  if (!isAdmin(req) && owner !== req.user.id) return bad(res, 'Document not found', 404);
  res.json({ url: signedUrl(`/dl/${type}/${encodeURIComponent(id)}`, `${type}:${id}`, 'd') });
});
app.get('/dl/:type/:id', async (req, res) => {
  const { type, id } = req.params;
  try { if (jwt.verify(String(req.query.t || ''), JWT_SECRET).d !== `${type}:${id}`) throw new Error('mismatch'); } catch { return res.status(403).send('Link expired. Reopen it from the app.'); }
  const send = (buf, mime, name) => { res.set({ 'Content-Type': mime, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' }); res.send(buf); };
  const settings = await getSettings();
  if (type === 'invoice') {
    const { rows: [i] } = await db(`${ISEL} WHERE i.id=$1`, [id]); if (!i) return res.status(404).send('Not found');
    return send(invoicePdf(i, await custOf(i.customerId), settings), 'application/pdf', `${id}.pdf`);
  }
  if (type === 'quotation') {
    const { rows: [q] } = await db(`${QSEL} WHERE q.id=$1`, [id]); if (!q) return res.status(404).send('Not found');
    return send(quotationPdf(q, await custOf(q.customerId), settings), 'application/pdf', `${id}.pdf`);
  }
  if (type === 'receipt') {
    const { rows: [p] } = await db(`SELECT p.id,p.invoice_id AS "invoiceId",p.customer_id AS "customerId",p.method,p.amount,p.reference,p.created_at AS "createdAt",p.confirmed_at AS "confirmedAt" FROM payments p WHERE p.id=$1 AND p.status='Confirmed'`, [id]);
    if (!p) return res.status(404).send('Not found');
    const { rows: [i] } = await db(`${ISEL} WHERE i.id=$1`, [p.invoiceId]);
    return send(receiptPdf(p, i, await custOf(p.customerId), settings), 'application/pdf', `RECEIPT-${id}.pdf`);
  }
  if (type === 'invoices-csv') {
    const { rows } = await db(`${ISEL} ORDER BY i.created_at DESC`);
    return send(toCsv([['Invoice', 'id'], ['Customer ID', 'customerId'], ['Customer', 'customerName'], ['Description', 'description'], ['Amount', 'amount'], ['Status', 'status'], ['Due date', 'dueDate'], ['Created', 'createdAt']], rows), 'text/csv; charset=utf-8', 'invoices.csv');
  }
  if (type === 'payments-csv') {
    const { rows } = await db(`${PSEL} ORDER BY p.created_at DESC`);
    return send(toCsv([['Payment', 'id'], ['Invoice', 'invoiceId'], ['Customer', 'customerName'], ['Method', 'method'], ['Reference', 'reference'], ['Amount', 'amount'], ['Status', 'status'], ['Created', 'createdAt']], rows), 'text/csv; charset=utf-8', 'payments.csv');
  }
  res.status(404).send('Not found');
});

/* ---------- online payments (PayChangu hosted checkout) ---------- */
async function settleOnline(p) {
  if (p.status === 'Confirmed') return 'Confirmed';
  const v = await paychangu.verify(p.reference);
  if (!v.reachable) return p.status;
  if (v.status === 'success') {
    if (v.txRef !== p.reference || v.currency !== 'MWK' || Math.abs(v.amount - Number(p.amount)) > 0.009) {
      console.error('PayChangu verification mismatch for', p.id, v);
      return p.status;
    }
    await tx(async (c) => {
      const { rows: [cur] } = await c.query('SELECT status FROM payments WHERE id=$1 FOR UPDATE', [p.id]);
      if (cur.status === 'Confirmed') return;
      await c.query("UPDATE payments SET status='Confirmed',confirmed_at=NOW() WHERE id=$1", [p.id]);
      await c.query("UPDATE invoices SET status='Paid' WHERE id=$1", [p.invoice_id]);
      await notify([p.customer_id], `Payment ${p.id} received. Invoice ${p.invoice_id} is now paid. Your receipt is ready.`, 'payments', c);
      await notify(await adminIds(), `Online payment ${p.id} of MWK ${Number(p.amount).toLocaleString()} confirmed for ${p.invoice_id}`, 'payments', c);
    });
    return 'Confirmed';
  }
  if (['failed', 'cancelled', 'canceled'].includes(v.status)) {
    const r = await db("UPDATE payments SET status='Failed' WHERE id=$1 AND status='Pending'", [p.id]);
    if (r.rowCount) await notify([p.customer_id], `Online payment ${p.id} was not completed. You can try again from your invoices.`, 'invoices');
    return 'Failed';
  }
  return p.status;
}

app.post('/api/invoices/:id/pay-online', auth, role('customer'), async (req, res) => {
  if (!paychangu.enabled()) return bad(res, 'Online payment is not enabled yet. Please use the manual payment option.', 503);
  const { rows: [inv] } = await db('SELECT id,amount,status,description FROM invoices WHERE id=$1 AND customer_id=$2', [req.params.id, req.user.id]);
  if (!inv) return bad(res, 'Invoice not found', 404);
  if (inv.status !== 'Unpaid') return bad(res, `Invoice is ${inv.status.toLowerCase()}`, 409);
  const { rows: pend } = await db("SELECT id,provider,checkout_url,created_at > NOW() - INTERVAL '30 minutes' AS fresh FROM payments WHERE invoice_id=$1 AND status='Pending'", [inv.id]);
  if (pend.some((x) => x.provider === 'manual')) return bad(res, 'A manual payment for this invoice is already awaiting confirmation', 409);
  const reuse = pend.find((x) => x.fresh && x.checkout_url);
  if (reuse) return res.json({ url: reuse.checkout_url, paymentId: reuse.id });
  await db("UPDATE payments SET status='Failed' WHERE invoice_id=$1 AND status='Pending' AND provider='paychangu'", [inv.id]);
  const id = await nextId('payment');
  const txRef = `SP-${id}-${crypto.randomBytes(4).toString('hex')}`;
  const { rows: [cust] } = await db('SELECT name,email FROM users WHERE id=$1', [req.user.id]);
  const url = await paychangu.createCheckout({ txRef, amount: inv.amount, customer: cust, description: `${inv.id} ${inv.description}` });
  await db("INSERT INTO payments(id,invoice_id,customer_id,method,amount,reference,provider,checkout_url) VALUES($1,$2,$3,'Online (Mobile Money / Card / Bank)',$4,$5,'paychangu',$6)", [id, inv.id, req.user.id, inv.amount, txRef, url]);
  res.status(201).json({ url, paymentId: id });
});

// Customer or admin re-checks a pending online payment with the provider (used after returning from checkout)
app.post('/api/payments/verify', auth, async (req, res) => {
  const ref = str(req.body.txRef || req.body.id, 100);
  const { rows: [p] } = await db("SELECT * FROM payments WHERE (id=$1 OR reference=$1) AND provider='paychangu'", [ref]);
  if (!p || (!isAdmin(req) && p.customer_id !== req.user.id)) return bad(res, 'Payment not found', 404);
  if (!paychangu.enabled()) return bad(res, 'Online payment is not enabled', 503);
  const status = await settleOnline(p);
  res.json({ id: p.id, status });
});

/* ---------- reports & user management ---------- */
app.get('/api/reports', auth, role('admin'), async (req, res) => {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const from = iso.test(req.query.from || '') ? req.query.from : null, to = iso.test(req.query.to || '') ? req.query.to : null;
  const D = (col) => `(${col} AT TIME ZONE 'Africa/Blantyre')::date`;
  const range = (col) => `${D(col)} >= COALESCE($1::date, DATE '1970-01-01') AND ${D(col)} <= COALESCE($2::date, DATE '2999-12-31')`;
  const a = [from, to];
  const [inv, col, out, byMethod, quotes, top] = await Promise.all([
    db(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) total FROM invoices WHERE status<>'Cancelled' AND ${range('created_at')}`, a),
    db(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) total FROM payments WHERE status='Confirmed' AND ${range('confirmed_at')}`, a),
    db("SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) total FROM invoices WHERE status='Unpaid'"),
    db(`SELECT method, COUNT(*)::int n, SUM(amount) total FROM payments WHERE status='Confirmed' AND ${range('confirmed_at')} GROUP BY method ORDER BY total DESC`, a),
    db(`SELECT status, COUNT(*)::int n FROM quotations WHERE ${range('created_at')} GROUP BY status ORDER BY n DESC`, a),
    db(`SELECT u.name, SUM(p.amount) total FROM payments p JOIN users u ON u.id=p.customer_id WHERE p.status='Confirmed' AND ${range('p.confirmed_at')} GROUP BY u.name ORDER BY total DESC LIMIT 5`, a),
  ]);
  res.json({ from, to, invoiced: inv.rows[0], collected: col.rows[0], outstanding: out.rows[0], byMethod: byMethod.rows, quotes: quotes.rows, topCustomers: top.rows });
});

app.patch('/api/customers/:id/active', auth, role('admin'), async (req, res) => {
  if (typeof req.body.active !== 'boolean') return bad(res, 'active must be true or false');
  const r = await db("UPDATE users SET active=$1 WHERE id=$2 AND role='customer' RETURNING id", [req.body.active, req.params.id]);
  if (!r.rowCount) return bad(res, 'Customer not found', 404);
  res.json({ id: req.params.id, active: req.body.active });
});
app.post('/api/customers/:id/reset-password', auth, role('admin'), async (req, res) => {
  const temp = crypto.randomBytes(9).toString('base64url');
  const r = await db("UPDATE users SET password_hash=$1 WHERE id=$2 AND role='customer' RETURNING id", [await bcrypt.hash(temp, 12), req.params.id]);
  if (!r.rowCount) return bad(res, 'Customer not found', 404);
  res.json({ tempPassword: temp });
});

/* ---------- health ---------- */
app.get('/api/health', async (req, res) => {
  try { await db('SELECT 1'); res.json({ ok: true, service: 'INFINITY GDS', database: 'postgresql' }); }
  catch (e) { res.status(503).json({ ok: false }); }
});

/* ---------- auth & profile ---------- */
app.post('/api/auth/register', authLimiter, async (req, res) => {
  const name = str(req.body.name, 100), username = str(req.body.username, 30), phone = str(req.body.phone, 30), email = str(req.body.email, 120);
  const password = String(req.body.password || '');
  if (!name || !username || !password) return bad(res, 'Name, username and password are required');
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) return bad(res, 'Username must be 3-30 characters: letters, numbers, . _ -');
  if (password.length < 8) return bad(res, 'Password must be at least 8 characters');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) return bad(res, 'Email address is not valid');
  try {
    await db('INSERT INTO users(id,name,username,password_hash,phone,email,role) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [await nextId('customer'), name, username, await bcrypt.hash(password, 12), phone, email, 'customer']);
  } catch (e) {
    if (e.code === '23505') return bad(res, 'Username already exists', 409);
    throw e;
  }
  res.status(201).json({ message: 'Account created' });
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const username = str(req.body.username, 60), password = String(req.body.password || '');
  const { rows: [u] } = await db('SELECT id,name,username,password_hash,role,active FROM users WHERE LOWER(username)=LOWER($1)', [username]);
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return bad(res, 'Invalid username or password', 401);
  if (!u.active) return bad(res, 'This account has been disabled. Please contact INFINITY GDS.', 403);
  if (req.body.client === 'admin' && u.role !== 'admin') return bad(res, 'This app is for administrators only', 403);
  const user = { id: u.id, username: u.username, role: u.role, name: u.name };
  res.json({ token: jwt.sign(user, JWT_SECRET, { expiresIn: '12h' }), user });
});

const PROFILE = 'SELECT id,name,username,phone,email,role FROM users WHERE id=$1';
app.get('/api/me', auth, async (req, res) => {
  const { rows: [u] } = await db(PROFILE, [req.user.id]);
  if (!u) return bad(res, 'Unauthorized', 401);
  res.json(u);
});
app.patch('/api/me', auth, async (req, res) => {
  const name = str(req.body.name, 100), phone = str(req.body.phone, 30), email = str(req.body.email, 120);
  if (!name) return bad(res, 'Name is required');
  if (email && !/^\S+@\S+\.\S+$/.test(email)) return bad(res, 'Email address is not valid');
  const { rows: [u] } = await db('UPDATE users SET name=$1,phone=$2,email=$3 WHERE id=$4 RETURNING id,name,username,phone,email,role', [name, phone, email, req.user.id]);
  res.json(u);
});
app.post('/api/me/password', auth, authLimiter, async (req, res) => {
  const current = String(req.body.currentPassword || ''), next = String(req.body.newPassword || '');
  if (next.length < 8) return bad(res, 'New password must be at least 8 characters');
  const { rows: [u] } = await db('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
  if (!u || !(await bcrypt.compare(current, u.password_hash))) return bad(res, 'Current password is incorrect', 403);
  await db('UPDATE users SET password_hash=$1 WHERE id=$2', [await bcrypt.hash(next, 12), req.user.id]);
  res.json({ message: 'Password changed' });
});

app.get('/api/customers', auth, role('admin'), async (req, res) => {
  const r = await db(`SELECT id,name,username,phone,email,active,created_at AS "createdAt" FROM users WHERE role='customer' ORDER BY created_at DESC`);
  res.json(r.rows);
});

/* ---------- quotations ---------- */
app.get('/api/quotations', auth, async (req, res) => {
  const r = isAdmin(req)
    ? await db(`${QSEL} ORDER BY q.created_at DESC`)
    : await db(`${QSEL} WHERE q.customer_id=$1 ORDER BY q.created_at DESC`, [req.user.id]);
  res.json(await attach(r.rows, 'quotation'));
});

app.post('/api/quotations', auth, role('customer'), async (req, res) => {
  let title = str(req.body.title, 150);
  const description = str(req.body.description, 3000), notes = str(req.body.notes, 2000);
  const quantity = Math.max(1, Math.min(1000000, parseInt(req.body.quantity, 10) || 1));
  const requiredDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.requiredDate || '') ? req.body.requiredDate : null;
  let productId = null;
  if (req.body.productId) {
    const { rows: [pr] } = await db('SELECT id,name FROM products WHERE id=$1 AND active', [str(req.body.productId, 20)]);
    if (!pr) return bad(res, 'Selected service is no longer available');
    productId = pr.id; title = title || pr.name;
  }
  if (!title || !description) return bad(res, 'Service and description are required');
  const id = await tx(async (c) => {
    const qid = await nextId('quotation', c);
    await c.query('INSERT INTO quotations(id,customer_id,title,description,quantity,required_date,notes,product_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [qid, req.user.id, title, description, quantity, requiredDate, notes, productId]);
    await saveFiles(c, req.body.files, 'quotation', qid, req.user.id);
    return qid;
  });
  await notify(await adminIds(), `New quotation request ${id} from ${req.user.name}`, 'quotations');
  const { rows: [q] } = await db(`${QSEL} WHERE q.id=$1`, [id]);
  res.status(201).json((await attach([q], 'quotation'))[0]);
});

// Admin: price / send / expire a quotation
app.patch('/api/quotations/:id', auth, role('admin'), async (req, res) => {
  const amount = req.body.amount === undefined || req.body.amount === '' ? null : Number(req.body.amount);
  const status = req.body.status ? String(req.body.status) : null;
  const note = req.body.note === undefined ? null : str(req.body.note, 2000);
  if (amount !== null && !(amount > 0)) return bad(res, 'Amount must be a positive number');
  if (status && !['Pending', 'Sent', 'Expired'].includes(status)) return bad(res, 'Invalid status');
  const { rows: [cur] } = await db('SELECT id,customer_id,status,amount FROM quotations WHERE id=$1', [req.params.id]);
  if (!cur) return bad(res, 'Quotation not found', 404);
  if (!['Pending', 'Sent', 'Expired'].includes(cur.status)) return bad(res, `A ${cur.status} quotation can no longer be edited`, 409);
  if (status === 'Sent' && amount === null && cur.amount === null) return bad(res, 'Set an amount before sending');
  await db('UPDATE quotations SET amount=COALESCE($1,amount),status=COALESCE($2,status),admin_note=COALESCE($3,admin_note) WHERE id=$4', [amount, status, note, cur.id]);
  if (status === 'Sent') await notify([cur.customer_id], `Quotation ${cur.id} is ready for your review`, 'quotations');
  const { rows: [q] } = await db(`${QSEL} WHERE q.id=$1`, [cur.id]);
  res.json(q);
});

// Customer: accept / reject a quotation that has been sent
app.patch('/api/quotations/:id/customer-status', auth, role('customer'), async (req, res) => {
  const status = req.body.status;
  if (!['Accepted', 'Rejected'].includes(status)) return bad(res, 'Invalid status');
  const r = await db(`UPDATE quotations SET status=$1 WHERE id=$2 AND customer_id=$3 AND status='Sent' RETURNING id`, [status, req.params.id, req.user.id]);
  if (!r.rowCount) return bad(res, 'Quotation not found or not awaiting your response', 404);
  await notify(await adminIds(), `${req.user.name} ${status.toLowerCase()} quotation ${req.params.id}`, 'quotations');
  const { rows: [q] } = await db(`${QSEL} WHERE q.id=$1`, [req.params.id]);
  res.json(q);
});

// Admin: convert an accepted quotation into an invoice
app.post('/api/quotations/:id/invoice', auth, role('admin'), async (req, res) => {
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.dueDate || '') ? req.body.dueDate : null;
  const invoice = await tx(async (c) => {
    const { rows: [q] } = await c.query('SELECT * FROM quotations WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!q) return { error: ['Quotation not found', 404] };
    if (q.status !== 'Accepted') return { error: ['Only accepted quotations can be invoiced', 409] };
    if (!(q.amount > 0)) return { error: ['Quotation has no amount', 409] };
    const iid = await nextId('invoice', c);
    await c.query(`INSERT INTO invoices(id,customer_id,quotation_id,description,amount,due_date) VALUES($1,$2,$3,$4,$5,COALESCE($6::date, CURRENT_DATE + 14))`,
      [iid, q.customer_id, q.id, `${q.title} (qty ${q.quantity}) - ${q.id}`, q.amount, dueDate]);
    await c.query(`UPDATE quotations SET status='Invoiced' WHERE id=$1`, [q.id]);
    await notify([q.customer_id], `Invoice ${iid} has been issued for quotation ${q.id}`, 'invoices', c);
    return { id: iid };
  });
  if (invoice.error) return bad(res, ...invoice.error);
  const { rows: [i] } = await db(`${ISEL} WHERE i.id=$1`, [invoice.id]);
  res.status(201).json(i);
});

/* ---------- invoices ---------- */
app.get('/api/invoices', auth, async (req, res) => {
  const r = isAdmin(req)
    ? await db(`${ISEL} ORDER BY i.created_at DESC`)
    : await db(`${ISEL} WHERE i.customer_id=$1 ORDER BY i.created_at DESC`, [req.user.id]);
  res.json(r.rows);
});

app.post('/api/invoices', auth, role('admin'), async (req, res) => {
  const amount = Number(req.body.amount);
  const description = str(req.body.description || 'Printing services', 500);
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.dueDate || '') ? req.body.dueDate : null;
  if (!req.body.customerId || !(amount > 0)) return bad(res, 'Customer and positive amount are required');
  const { rows: [cust] } = await db("SELECT id FROM users WHERE id=$1 AND role='customer'", [req.body.customerId]);
  if (!cust) return bad(res, 'Customer not found', 404);
  const id = await nextId('invoice');
  await db(`INSERT INTO invoices(id,customer_id,description,amount,due_date) VALUES($1,$2,$3,$4,COALESCE($5::date, CURRENT_DATE + 14))`, [id, cust.id, description, amount, dueDate]);
  await notify([cust.id], `Invoice ${id} has been issued`, 'invoices');
  const { rows: [i] } = await db(`${ISEL} WHERE i.id=$1`, [id]);
  res.status(201).json(i);
});

app.patch('/api/invoices/:id/status', auth, role('admin'), async (req, res) => {
  if (!['Unpaid', 'Paid', 'Cancelled'].includes(req.body.status)) return bad(res, 'Invalid status');
  const r = await db('UPDATE invoices SET status=$1 WHERE id=$2 RETURNING customer_id', [req.body.status, req.params.id]);
  if (!r.rowCount) return bad(res, 'Invoice not found', 404);
  if (req.body.status === 'Paid') await notify([r.rows[0].customer_id], `Invoice ${req.params.id} is marked as paid. Thank you!`, 'invoices');
  const { rows: [i] } = await db(`${ISEL} WHERE i.id=$1`, [req.params.id]);
  res.json(i);
});

/* ---------- payments ---------- */
app.get('/api/payments', auth, async (req, res) => {
  const r = isAdmin(req)
    ? await db(`${PSEL} ORDER BY p.created_at DESC`)
    : await db(`${PSEL} WHERE p.customer_id=$1 ORDER BY p.created_at DESC`, [req.user.id]);
  res.json(r.rows);
});

// NOTE: records a customer's payment claim for admin confirmation. Live gateway
// integration (Mpamba / Airtel Money / banks) plugs in here once provider credentials exist.
app.post('/api/payments', auth, role('customer'), async (req, res) => {
  if (!methods.includes(req.body.method)) return bad(res, 'Invalid payment method');
  const reference = str(req.body.reference, 100);
  if (reference.length < 3) return bad(res, 'Enter the transaction/reference number from your payment');
  const { rows: [inv] } = await db('SELECT id,amount,status FROM invoices WHERE id=$1 AND customer_id=$2', [req.body.invoiceId, req.user.id]);
  if (!inv) return bad(res, 'Invoice not found', 404);
  if (inv.status !== 'Unpaid') return bad(res, `Invoice is ${inv.status.toLowerCase()}`, 409);
  await db("UPDATE payments SET status='Failed' WHERE invoice_id=$1 AND status='Pending' AND provider='paychangu' AND created_at < NOW() - INTERVAL '30 minutes'", [inv.id]);
  const pending = await db("SELECT 1 FROM payments WHERE invoice_id=$1 AND status='Pending'", [inv.id]);
  if (pending.rowCount) return bad(res, 'A payment for this invoice is already awaiting confirmation', 409);
  const id = await nextId('payment');
  await db('INSERT INTO payments(id,invoice_id,customer_id,method,amount,reference) VALUES($1,$2,$3,$4,$5,$6)', [id, inv.id, req.user.id, req.body.method, inv.amount, reference]);
  await notify(await adminIds(), `${req.user.name} submitted payment ${id} for ${inv.id}`, 'payments');
  const { rows: [p] } = await db(`${PSEL} WHERE p.id=$1`, [id]);
  res.status(201).json(p);
});

app.patch('/api/payments/:id/status', auth, role('admin'), async (req, res) => {
  if (!['Pending', 'Confirmed', 'Failed'].includes(req.body.status)) return bad(res, 'Invalid status');
  const out = await tx(async (c) => {
    const { rows: [p] } = await c.query('SELECT * FROM payments WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!p) return { error: ['Payment not found', 404] };
    if (p.status === 'Confirmed') return { error: ['Confirmed payments cannot be changed', 409] };
    await c.query('UPDATE payments SET status=$1, confirmed_at=CASE WHEN $1::text=\'Confirmed\' THEN NOW() ELSE NULL END WHERE id=$2', [req.body.status, p.id]);
    if (req.body.status === 'Confirmed') {
      await c.query("UPDATE invoices SET status='Paid' WHERE id=$1", [p.invoice_id]);
      await notify([p.customer_id], `Payment ${p.id} confirmed. Invoice ${p.invoice_id} is now paid. Receipt: ${p.id}`, 'payments', c);
    } else if (req.body.status === 'Failed') {
      await notify([p.customer_id], `Payment ${p.id} could not be verified. Please check the reference and try again.`, 'payments', c);
    }
    return { id: p.id };
  });
  if (out.error) return bad(res, ...out.error);
  const { rows: [p] } = await db(`${PSEL} WHERE p.id=$1`, [out.id]);
  res.json(p);
});

/* ---------- chat ---------- */
app.get('/api/conversations', auth, role('admin'), async (req, res) => {
  const r = await db(`SELECT u.id,u.name,COALESCE(m.unread,0)::int AS unread,m.last_at AS "lastAt"
    FROM users u LEFT JOIN (SELECT customer_id, COUNT(*) FILTER (WHERE sender='customer' AND NOT is_read) AS unread, MAX(created_at) AS last_at FROM messages GROUP BY customer_id) m ON m.customer_id=u.id
    WHERE u.role='customer' ORDER BY m.last_at DESC NULLS LAST, u.name`);
  res.json(r.rows);
});

app.get('/api/messages', auth, async (req, res) => {
  const cid = isAdmin(req) ? str(req.query.customerId, 30) : req.user.id;
  if (!cid) return res.json([]);
  const r = await db('SELECT id,customer_id AS "customerId",sender,text,is_read AS "isRead",created_at AS "createdAt" FROM messages WHERE customer_id=$1 ORDER BY created_at ASC LIMIT 500', [cid]);
  res.json(await attach(r.rows, 'message'));
});

app.post('/api/messages', auth, async (req, res) => {
  const text = str(req.body.text, 2000);
  const cid = isAdmin(req) ? str(req.body.customerId, 30) : req.user.id;
  const hasFiles = Array.isArray(req.body.files) && req.body.files.length > 0;
  if (!cid || (!text && !hasFiles)) return bad(res, 'Customer and message are required');
  const { rows: [cust] } = await db("SELECT id FROM users WHERE id=$1 AND role='customer'", [cid]);
  if (!cust) return bad(res, 'Customer not found', 404);
  const m = await tx(async (c) => {
    const { rows: [row] } = await c.query('INSERT INTO messages(id,customer_id,sender,text) VALUES($1,$2,$3,$4) RETURNING id,customer_id AS "customerId",sender,text,created_at AS "createdAt"',
      [await nextId('message', c), cid, req.user.role, text]);
    await saveFiles(c, req.body.files, 'message', row.id, req.user.id);
    return row;
  });
  res.status(201).json((await attach([m], 'message'))[0]);
});

app.post('/api/messages/read', auth, async (req, res) => {
  const cid = isAdmin(req) ? str(req.body.customerId, 30) : req.user.id;
  if (!cid) return bad(res, 'customerId required');
  await db('UPDATE messages SET is_read=TRUE WHERE customer_id=$1 AND sender<>$2 AND NOT is_read', [cid, req.user.role]);
  res.json({ ok: true });
});

/* ---------- notifications & badges ---------- */
app.get('/api/notifications', auth, async (req, res) => {
  const r = await db('SELECT id,text,page,is_read AS "isRead",created_at AS "createdAt" FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [req.user.id]);
  res.json(r.rows);
});
app.post('/api/notifications/read', auth, async (req, res) => {
  await db('UPDATE notifications SET is_read=TRUE WHERE user_id=$1 AND NOT is_read', [req.user.id]);
  res.json({ ok: true });
});
app.get('/api/unread', auth, async (req, res) => {
  const msgs = isAdmin(req)
    ? await db("SELECT COUNT(*)::int n FROM messages WHERE sender='customer' AND NOT is_read")
    : await db("SELECT COUNT(*)::int n FROM messages WHERE customer_id=$1 AND sender='admin' AND NOT is_read", [req.user.id]);
  const notes = await db('SELECT COUNT(*)::int n FROM notifications WHERE user_id=$1 AND NOT is_read', [req.user.id]);
  res.json({ messages: msgs.rows[0].n, notifications: notes.rows[0].n });
});

/* ---------- dashboard ---------- */
app.get('/api/dashboard', auth, async (req, res) => {
  if (isAdmin(req)) {
    const [c, q, i, p, paid, month] = await Promise.all([
      db("SELECT COUNT(*)::int n FROM users WHERE role='customer'"),
      db("SELECT COUNT(*)::int n FROM quotations WHERE status='Pending'"),
      db("SELECT COUNT(*)::int n FROM invoices WHERE status='Unpaid'"),
      db("SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) total FROM payments WHERE status='Pending'"),
      db("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE status='Confirmed'"),
      db("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE status='Confirmed' AND confirmed_at >= date_trunc('month', NOW())"),
    ]);
    return res.json({
      customers: c.rows[0].n, pendingQuotes: q.rows[0].n, unpaid: i.rows[0].n,
      pendingPayments: p.rows[0].n, pendingPaymentsAmount: p.rows[0].total,
      paidAmount: paid.rows[0].total, paidThisMonth: month.rows[0].total,
    });
  }
  const [q, i] = await Promise.all([
    db('SELECT COUNT(*)::int n FROM quotations WHERE customer_id=$1', [req.user.id]),
    db("SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE status='Unpaid')::int unpaid, COALESCE(SUM(amount) FILTER (WHERE status='Unpaid'),0) due FROM invoices WHERE customer_id=$1", [req.user.id]),
  ]);
  res.json({ quotations: q.rows[0].n, invoices: i.rows[0].n, unpaid: i.rows[0].unpaid, unpaidAmount: i.rows[0].due });
});

/* ---------- fallbacks ---------- */
app.use('/api', (req, res) => bad(res, 'Not found', 404));
app.get('/{*splat}', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, req, res, next) => {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

init()
  .then(() => app.listen(PORT, () => console.log(`INFINITY GDS running on port ${PORT}`)))
  .catch((e) => { console.error(e); process.exit(1); });
