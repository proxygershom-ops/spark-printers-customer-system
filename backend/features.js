// Attachments (stored in PostgreSQL), PDF invoices, sales report
export function makePdf(lines) {
  const esc = (s) => String(s).replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, '\\$&');
  const wrapped = lines.flatMap((l) => String(l).match(/.{1,80}/g) || ['']);
  const body = `BT /F1 12 Tf 18 TL 56 780 Td ${wrapped.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', `<</Length ${body.length}>>stream\n${body}\nendstream`];
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj${o}\nendobj\n`; return p; });
  const x = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((p) => String(p).padStart(10, '0') + ' 00000 n \n').join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out);
}

export default function features(app, { db, auth, role, bad, jwt, raw, secret }) {
  const TYPES = ['application/pdf', 'image/png', 'image/jpeg'];
  const dlKey = secret + ':download'; // separate key: a link can never act as a login
  const link = (kind, id) => ({ url: '/api/dl/' + jwt.sign({ kind, id }, dlKey, { expiresIn: '5m' }) });
  // ref is a quotation id (QT-) or a customer id (CUS-, chat files)
  const allowed = async (user, ref) => {
    const sql = ref.startsWith('QT-') ? 'SELECT customer_id AS c FROM quotations WHERE id=$1' : "SELECT id AS c FROM users WHERE id=$1 AND role='customer'";
    const row = (await db(sql, [ref])).rows[0];
    return !!row && (user.role === 'admin' || row.c === user.id);
  };

  app.get('/api/files/:ref', auth, async (req, res) => {
    if (!(await allowed(req.user, req.params.ref))) return bad(res, 'Not found', 404);
    res.json((await db('SELECT id,name FROM attachments WHERE ref=$1 ORDER BY id', [req.params.ref])).rows);
  });
  app.post('/api/files/:ref', auth, raw({ type: TYPES, limit: '5mb' }), async (req, res) => {
    const { ref } = req.params;
    if (!(await allowed(req.user, ref))) return bad(res, 'Not found', 404);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return bad(res, 'Only PDF, PNG or JPG files');
    if ((await db('SELECT COUNT(*)::int AS n FROM attachments WHERE ref=$1', [ref])).rows[0].n >= 10) return bad(res, 'Limit of 10 files reached');
    const name = String(req.query.name || 'file').replace(/[^\w. -]/g, '_').slice(-80);
    await db('INSERT INTO attachments(ref,name,type,data) VALUES($1,$2,$3,$4)', [ref, name, req.get('content-type'), req.body]);
    res.json({ ok: true });
  });
  app.get('/api/file-link/:id', auth, async (req, res) => {
    const f = (await db('SELECT ref FROM attachments WHERE id=$1', [Number(req.params.id) || 0])).rows[0];
    if (!f || !(await allowed(req.user, f.ref))) return bad(res, 'Not found', 404);
    res.json(link('file', req.params.id));
  });
  app.get('/api/invoice-link/:id', auth, async (req, res) => {
    const i = (await db('SELECT customer_id FROM invoices WHERE id=$1', [req.params.id])).rows[0];
    if (!i || (req.user.role !== 'admin' && i.customer_id !== req.user.id)) return bad(res, 'Not found', 404);
    res.json(link('invoice', req.params.id));
  });
  app.get('/api/quote-link/:id', auth, async (req, res) => {
    if (!req.params.id.startsWith('QT-') || !(await allowed(req.user, req.params.id))) return bad(res, 'Not found', 404);
    res.json(link('quote', req.params.id));
  });
  app.get('/api/dl/:token', async (req, res) => {
    let t;
    try { t = jwt.verify(req.params.token, dlKey); } catch { return bad(res, 'Link expired', 401); }
    if (t.kind === 'file') {
      const f = (await db('SELECT name,type,data FROM attachments WHERE id=$1', [t.id])).rows[0];
      if (!f) return bad(res, 'Not found', 404);
      return res.attachment(f.name).type(f.type).send(f.data);
    }
    if (t.kind === 'quote') {
      const q = (await db('SELECT q.*, u.name FROM quotations q JOIN users u ON u.id=q.customer_id WHERE q.id=$1', [t.id])).rows[0];
      if (!q) return bad(res, 'Not found', 404);
      return res.attachment(q.id + '.pdf').send(makePdf(['SPARK PRINTERS', '', 'Quotation ' + q.id, 'For: ' + q.name, '', q.title, 'Quantity: ' + q.quantity, q.description, '',
        'Amount: ' + (q.amount ? 'MWK ' + Number(q.amount).toLocaleString('en-US') : 'not yet priced'), 'Status: ' + q.status]));
    }
    const i = (await db('SELECT i.*, u.name FROM invoices i JOIN users u ON u.id=i.customer_id WHERE i.id=$1', [t.id])).rows[0];
    if (!i) return bad(res, 'Not found', 404);
    res.attachment(i.id + '.pdf').send(makePdf(['SPARK PRINTERS', '', 'Invoice ' + i.id, 'Date: ' + new Date(i.created_at).toISOString().slice(0, 10),
      'Due: ' + (i.due_date || '-'), 'Billed to: ' + i.name, '', i.description, '', 'Amount: MWK ' + Number(i.amount).toLocaleString('en-US'), 'Status: ' + i.status]));
  });
  app.get('/api/reports', auth, role('admin'), async (req, res) => {
    res.json((await db(`SELECT to_char(COALESCE(confirmed_at,created_at),'YYYY-MM') AS month, COUNT(*)::int AS count, SUM(amount) AS total FROM payments WHERE status='Confirmed' GROUP BY 1 ORDER BY 1 DESC LIMIT 12`)).rows);
  });
}
