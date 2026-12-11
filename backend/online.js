// PayChangu hosted checkout, products catalogue, customer password reset
import { randomUUID } from 'crypto';
const API = 'https://api.paychangu.com';

export default function online(app, { db, auth, role, bad, bcrypt, nextId }) {
  const key = process.env.PAYCHANGU_SECRET_KEY;
  const site = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  const headers = { Authorization: 'Bearer ' + key, Accept: 'application/json', 'Content-Type': 'application/json' };

  // The only way an online payment gets confirmed: ask PayChangu, never trust the browser
  async function settle(ref) {
    const p = (await db("SELECT amount,status FROM payments WHERE reference=$1 AND method='PayChangu'", [ref])).rows[0];
    if (!p) return false;
    if (p.status === 'Confirmed') return true;
    const r = await fetch(`${API}/verify-payment/${encodeURIComponent(ref)}`, { headers, signal: AbortSignal.timeout(15000) });
    const d = (await r.json()).data;
    if (!r.ok || d?.status !== 'success' || d.tx_ref !== ref || d.currency !== 'MWK' || !(Number(d.amount) >= p.amount)) return false;
    await db(`WITH x AS (UPDATE payments SET status='Confirmed', confirmed_at=NOW() WHERE reference=$1 AND status<>'Confirmed' RETURNING invoice_id)
      UPDATE invoices SET status='Paid' WHERE id IN (SELECT invoice_id FROM x)`, [ref]);
    return true;
  }

  app.post('/api/online-pay/:id', auth, role('customer'), async (req, res) => {
    if (!key || !site) return bad(res, 'Online payment is not set up yet', 503);
    const i = (await db("SELECT * FROM invoices WHERE id=$1 AND customer_id=$2 AND status='Unpaid'", [req.params.id, req.user.id])).rows[0];
    if (!i) return bad(res, 'Invoice not available for payment', 404);
    if ((await db("SELECT 1 FROM payments WHERE invoice_id=$1 AND status='Pending' AND method<>'PayChangu'", [i.id])).rows[0]) return bad(res, 'A payment is already awaiting confirmation');
    const tx_ref = 'SP-' + randomUUID();
    await db("INSERT INTO payments(id,invoice_id,customer_id,method,amount,reference,status) VALUES($1,$2,$3,'PayChangu',$4,$5,'Pending')",
      [await nextId('payment'), i.id, req.user.id, i.amount, tx_ref]);
    const back = site + '/api/paychangu/return';
    const r = await fetch(API + '/payment', { method: 'POST', headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ amount: i.amount, currency: 'MWK', tx_ref, callback_url: back, return_url: back, first_name: req.user.name, customization: { title: 'SPARK PRINTERS', description: i.id } }) });
    const url = (await r.json()).data?.checkout_url;
    if (!url) return bad(res, 'PayChangu did not start the payment. Try again.', 502);
    res.json({ url });
  });
  app.get('/api/paychangu/return', async (req, res) => {
    const ok = await settle(String(req.query.tx_ref || ''));
    res.type('text').send(ok ? 'Payment received. You can return to SPARK PRINTERS.' : 'Payment not confirmed. Return to SPARK PRINTERS and check under Payments.');
  });
  app.post('/api/online-check', auth, async (req, res) => {
    const p = (await db('SELECT customer_id FROM payments WHERE reference=$1', [String(req.body.ref)])).rows[0];
    if (!p || (req.user.role !== 'admin' && p.customer_id !== req.user.id)) return bad(res, 'Not found', 404);
    res.json({ paid: await settle(String(req.body.ref)) });
  });

  app.get('/api/products', auth, async (req, res) => res.json((await db('SELECT * FROM products ORDER BY name')).rows));
  app.post('/api/products', auth, role('admin'), async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 100);
    if (!name) return bad(res, 'Name required');
    await db('INSERT INTO products(name) VALUES($1)', [name]); res.json({ ok: true });
  });
  app.delete('/api/products/:id', auth, role('admin'), async (req, res) => { await db('DELETE FROM products WHERE id=$1', [Number(req.params.id) || 0]); res.json({ ok: true }); });
  app.post('/api/customers/:id/password', auth, role('admin'), async (req, res) => {
    const pw = String(req.body.password || '');
    if (pw.length < 8) return bad(res, 'Password needs at least 8 characters');
    const r = await db("UPDATE users SET password_hash=$1 WHERE id=$2 AND role='customer'", [await bcrypt.hash(pw, 12), req.params.id]);
    if (!r.rowCount) return bad(res, 'Not found', 404);
    res.json({ ok: true });
  });
}
