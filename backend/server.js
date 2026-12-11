import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import features from './features.js';
import online from './online.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROD = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
const DEV_SECRET = 'development-only-change-before-production';
const JWT_SECRET = process.env.JWT_SECRET || DEV_SECRET;
if (PROD && JWT_SECRET === DEV_SECRET) throw new Error('JWT_SECRET must be configured in production');
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (PostgreSQL). Example: postgresql://user:pass@localhost:5432/spark');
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
app.use(helmet({ crossOriginResourcePolicy: false, contentSecurityPolicy: { directives: {
  defaultSrc: ["'self'"], scriptSrc: ["'self'"], scriptSrcAttr: ["'unsafe-inline'"], // the screens use onclick="..." buttons
  styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"],
  objectSrc: ["'none'"], frameAncestors: ["'none'"], upgradeInsecureRequests: null } } }));
const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error('CORS origin not allowed'));
  },
}));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false }));
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again in a few minutes.' } });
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
CREATE TABLE IF NOT EXISTS attachments (id BIGSERIAL PRIMARY KEY, ref TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS products (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_quotes_customer ON quotations(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_messages_customer ON messages(customer_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);
`;

// Collision-free ID counters (replaces COUNT(*)+1, which can duplicate under concurrency or after deletes)
const COUNTERS = {
  customer: { table: 'users', prefix: 'CUS', seq: 'seq_customers', width: 4, where: "role='customer'" },
  quotation: { table: 'quotations', prefix: 'QT', seq: 'seq_quotations', width: 6 },
  invoice: { table: 'invoices', prefix: 'INV', seq: 'seq_invoices', width: 6 },
  payment: { table: 'payments', prefix: 'PAY', seq: 'seq_payments', width: 6 },
  message: { table: 'messages', prefix: 'MSG', seq: 'seq_messages', width: 8 },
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

async function init() {
  await db(schema);
  await syncCounters();
  const { rows } = await db("SELECT COUNT(*)::int AS n FROM users WHERE role='admin'");
  if (rows[0].n > 0) return;
  if (PROD) {
    const pw = process.env.ADMIN_PASSWORD;
    if (!pw || pw.length < 8) {
      console.warn('WARNING: no admin account exists. Set ADMIN_USERNAME and ADMIN_PASSWORD (min 8 chars) and restart.');
      return;
    }
    await db('INSERT INTO users(id,name,username,password_hash,role) VALUES($1,$2,$3,$4,$5)',
      ['ADM-0001', 'SPARK PRINTERS Administrator', process.env.ADMIN_USERNAME || 'admin', await bcrypt.hash(pw, 12), 'admin']);
    console.log('Admin account created from ADMIN_USERNAME / ADMIN_PASSWORD.');
  } else {
    // Local development only
    await db('INSERT INTO users(id,name,username,password_hash,role) VALUES($1,$2,$3,$4,$5)',
      ['ADM-0001', 'SPARK PRINTERS Administrator', 'admin', await bcrypt.hash('password', 10), 'admin']);
    await db('INSERT INTO users(id,name,username,password_hash,email,role) VALUES($1,$2,$3,$4,$5,$6)',
      [await nextId('customer'), 'Demo Customer', 'customer', await bcrypt.hash('password', 10), 'customer@sparkprinters.local', 'customer']);
    console.log('Development mode: seeded admin/password and customer/password.');
  }
}

/* ---------- helpers ---------- */
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const methods = ['Mpamba', 'Airtel Money', 'National Bank of Malawi', 'Standard Bank'];
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  try { req.user = jwt.verify(token, JWT_SECRET); next(); } catch { bad(res, 'Unauthorized', 401); }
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

const QSEL = `SELECT q.id,q.customer_id AS "customerId",u.name AS "customerName",q.title,q.description,q.quantity,q.required_date AS "requiredDate",q.notes,q.admin_note AS "adminNote",q.status,q.amount,q.created_at AS "createdAt" FROM quotations q JOIN users u ON u.id=q.customer_id`;
const ISEL = `SELECT i.id,i.customer_id AS "customerId",u.name AS "customerName",i.quotation_id AS "quotationId",i.description,i.amount,i.status,i.due_date AS "dueDate",i.created_at AS "createdAt" FROM invoices i JOIN users u ON u.id=i.customer_id`;
const PSEL = `SELECT p.id,p.invoice_id AS "invoiceId",p.customer_id AS "customerId",u.name AS "customerName",p.method,p.amount,p.reference,p.status,p.created_at AS "createdAt" FROM payments p JOIN users u ON u.id=p.customer_id`;

/* ---------- health ---------- */
app.get('/api/health', async (req, res) => {
  try { await db('SELECT 1'); res.json({ ok: true, service: 'SPARK PRINTERS', database: 'postgresql' }); }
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
  const { rows: [u] } = await db('SELECT id,name,username,password_hash,role FROM users WHERE LOWER(username)=LOWER($1)', [username]);
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return bad(res, 'Invalid username or password', 401);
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
  const r = await db(`SELECT id,name,username,phone,email,created_at AS "createdAt" FROM users WHERE role='customer' ORDER BY created_at DESC`);
  res.json(r.rows);
});

/* ---------- quotations ---------- */
app.get('/api/quotations', auth, async (req, res) => {
  const r = isAdmin(req)
    ? await db(`${QSEL} ORDER BY q.created_at DESC`)
    : await db(`${QSEL} WHERE q.customer_id=$1 ORDER BY q.created_at DESC`, [req.user.id]);
  res.json(r.rows);
});

app.post('/api/quotations', auth, role('customer'), async (req, res) => {
  const title = str(req.body.title, 150), description = str(req.body.description, 3000), notes = str(req.body.notes, 2000);
  const quantity = Math.max(1, Math.min(1000000, parseInt(req.body.quantity, 10) || 1));
  const requiredDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.requiredDate || '') ? req.body.requiredDate : null;
  if (!title || !description) return bad(res, 'Service and description are required');
  const id = await nextId('quotation');
  await db('INSERT INTO quotations(id,customer_id,title,description,quantity,required_date,notes) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [id, req.user.id, title, description, quantity, requiredDate, notes]);
  await notify(await adminIds(), `New quotation request ${id} from ${req.user.name}`, 'quotations');
  const { rows: [q] } = await db(`${QSEL} WHERE q.id=$1`, [id]);
  res.status(201).json(q);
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
  const pending = await db("SELECT 1 FROM payments WHERE invoice_id=$1 AND status='Pending' AND method<>'PayChangu'", [inv.id]);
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
  res.json(r.rows);
});

app.post('/api/messages', auth, async (req, res) => {
  const text = str(req.body.text, 2000);
  const cid = isAdmin(req) ? str(req.body.customerId, 30) : req.user.id;
  if (!cid || !text) return bad(res, 'Customer and message are required');
  const { rows: [cust] } = await db("SELECT id FROM users WHERE id=$1 AND role='customer'", [cid]);
  if (!cust) return bad(res, 'Customer not found', 404);
  const { rows: [m] } = await db('INSERT INTO messages(id,customer_id,sender,text) VALUES($1,$2,$3,$4) RETURNING id,customer_id AS "customerId",sender,text,created_at AS "createdAt"',
    [await nextId('message'), cid, req.user.role, text]);
  res.status(201).json(m);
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
features(app, { db, auth, role, bad, jwt, raw: express.raw, secret: JWT_SECRET });
online(app, { db, auth, role, bad, bcrypt, nextId });
app.get('/{*splat}', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

init()
  .then(() => app.listen(PORT, () => console.log(`SPARK PRINTERS running on port ${PORT}`)))
  .catch((e) => { console.error(e); process.exit(1); });
