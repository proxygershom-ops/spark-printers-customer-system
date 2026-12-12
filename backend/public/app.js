const app = document.getElementById('app');
const CLIENT = new URLSearchParams(location.search).get('app') === 'admin' ? 'admin' : 'customer';
let token = localStorage.getItem('sp_token');
let me = JSON.parse(localStorage.getItem('sp_me') || 'null');
let page = 'dashboard', authMode = 'login', chatCustomer = null, timer = null, settings = {};
{ // returning from the payment page: remember the reference until the user is signed in
  const u = new URL(location.href), ref = u.searchParams.get('paid');
  if (ref) { sessionStorage.setItem('sp_paid', ref); u.searchParams.delete('paid'); history.replaceState(null, '', u.pathname + u.search); }
}

const $ = (id) => document.getElementById(id);
const money = (n) => 'MWK ' + Number(n || 0).toLocaleString();
const fmtDate = (d) => (d ? new Date(d.length === 10 ? d + 'T00:00:00' : d).toLocaleDateString() : '-');
function escapeHtml(s) { return String(s ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])); }

async function api(path, opts = {}) {
  const r = await fetch('/api' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  });
  let d = {};
  try { d = await r.json(); } catch { /* empty body */ }
  if (r.status === 401 && token) { logout(); throw Error('Session expired. Please sign in again.'); }
  if (!r.ok) throw Error(d.error || 'Request failed');
  return d;
}
const post = (p, body, method = 'POST') => api(p, { method, body: JSON.stringify(body || {}) });

function toast(msg) { const x = document.createElement('div'); x.className = 'toast'; x.textContent = msg; document.body.appendChild(x); setTimeout(() => x.remove(), 2800); }
function modal(title, body) {
  const x = document.createElement('div');
  x.className = 'modal-backdrop';
  x.innerHTML = `<div class="modal"><div class="modal-head"><h3>${title}</h3><button class="icon-btn" onclick="closeModal()">×</button></div>${body}</div>`;
  document.body.appendChild(x);
  return x;
}
const closeModal = () => document.querySelector('.modal-backdrop')?.remove();
// wraps form handlers so errors show as a toast instead of failing silently
const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
const readFiles = (input) => Promise.all([...(input?.files || [])].map((f) => new Promise((ok, no) => {
  if (f.size > 3 * 1048576) return no(Error(`${f.name} is larger than 3 MB`));
  const r = new FileReader();
  r.onload = () => ok({ name: f.name, type: f.type, data: String(r.result).split(',')[1] });
  r.onerror = () => no(Error('Could not read ' + f.name));
  r.readAsDataURL(f);
})));
const attHtml = (list = []) => list.length ? `<div class="atts">${list.map((a) => a.mime.startsWith('image/')
  ? `<img class="thumb" src="${a.url}" alt="${escapeHtml(a.name)}" onclick="viewImage('${a.url}')">`
  : `<a class="file" href="${a.url}">📎 ${escapeHtml(a.name)} <span class="muted small">(${fmtSize(a.size)})</span></a>`).join('')}</div>` : '';
const viewImage = (url) => modal('Image', `<img src="${url}" style="max-width:100%;border-radius:10px">`);
const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };
// documents open through short-lived signed links so they also work in the Android WebView
const openDoc = safe(async (type, id) => { const r = await api(`/documents/link?type=${type}&id=${encodeURIComponent(id)}`); location.href = r.url; });

/* ---------- auth ---------- */
function loginView(msg = '') {
  const isAdminApp = CLIENT === 'admin';
  if (isAdminApp) authMode = 'login';
  const demo = ['localhost', '127.0.0.1'].includes(location.hostname) ? '<p class="muted small">Local dev accounts: admin / password, customer / password</p>' : '';
  app.innerHTML = `<div class="login"><div class="login-card"><div class="brand">INFINITY <span>GDS</span></div><div class="sub">${isAdminApp ? 'Administrator sign in' : 'General Dealers & Suppliers'}</div>
  <img class="logo" src="logo.png" alt="INFINITY General Dealers &amp; Suppliers logo">
  ${isAdminApp ? '' : `<div class="tabs"><button class="${authMode === 'login' ? 'active' : ''}" onclick="authMode='login';loginView()">Sign in</button><button class="${authMode === 'register' ? 'active' : ''}" onclick="authMode='register';loginView()">Create account</button></div>`}
  ${authMode === 'register' ? `<form onsubmit="register(event)">
    <div class="field"><label>Full name</label><input id="rn" required></div>
    <div class="field"><label>Username</label><input id="ru" autocapitalize="none" required></div>
    <div class="form-row"><div class="field"><label>Phone</label><input id="rp" type="tel"></div><div class="field"><label>Email</label><input id="re" type="email"></div></div>
    <div class="field"><label>Password (min 8 characters)</label><input id="rpass" type="password" minlength="8" required></div>
    <div id="err"></div><button class="btn accent" style="width:100%">Create account</button></form>`
    : `<form onsubmit="doLogin(event)">
    <div class="field"><label>Username</label><input id="u" autocomplete="username" autocapitalize="none" required></div>
    <div class="field"><label>Password</label><input id="p" autocomplete="current-password" type="password" required></div>
    <div id="err">${msg}</div><button class="btn accent" style="width:100%">Sign in</button>${demo}</form>`}
  </div></div>`;
}
async function doLogin(e) {
  e.preventDefault();
  try {
    const x = await post('/auth/login', { username: $('u').value, password: $('p').value, client: CLIENT });
    token = x.token; me = x.user;
    localStorage.setItem('sp_token', token); localStorage.setItem('sp_me', JSON.stringify(me));
    page = 'dashboard'; render();
  } catch (err) { $('err').innerHTML = `<div class="error">${escapeHtml(err.message)}</div>`; }
}
async function register(e) {
  e.preventDefault();
  try {
    await post('/auth/register', { name: $('rn').value, username: $('ru').value, password: $('rpass').value, phone: $('rp').value, email: $('re').value });
    authMode = 'login';
    loginView('<div class="success">Account created. Sign in to continue.</div>');
  } catch (err) { $('err').innerHTML = `<div class="error">${escapeHtml(err.message)}</div>`; }
}
function logout() { clearInterval(timer); localStorage.removeItem('sp_token'); localStorage.removeItem('sp_me'); token = null; me = null; authMode = 'login'; page = 'dashboard'; loginView(); }

/* ---------- shell ---------- */
const PAGES = {
  admin: [['dashboard', 'Dashboard'], ['quotations', 'Quotations'], ['invoices', 'Invoices'], ['customers', 'Customers'], ['payments', 'Payments'], ['chat', 'Chat'], ['products', 'Services'], ['reports', 'Reports'], ['settings', 'Settings'], ['profile', 'Profile']],
  customer: [['dashboard', 'Dashboard'], ['quotations', 'Quotations'], ['invoices', 'Invoices'], ['payments', 'Payments'], ['chat', 'Chat'], ['profile', 'Profile']],
};
const TITLES = { dashboard: 'Dashboard', quotations: 'Quotations', invoices: 'Invoices', customers: 'Customers', payments: 'Payments', chat: 'Messages', profile: 'My profile', notifications: 'Notifications', products: 'Services & prices', reports: 'Reports', settings: 'Business settings' };
const go = (p) => { page = p; render(); };

function shell() {
  const nav = PAGES[me.role].map(([p, l]) => `<button class="${page === p ? 'active' : ''}" onclick="go('${p}')">${l}${p === 'chat' ? '<span class="dot" id="bd-chat" hidden></span>' : ''}</button>`).join('');
  return `<div class="layout"><aside class="side"><div class="brand">INFINITY <span>GDS</span></div><div class="sub">${me.role === 'admin' ? 'Administration' : 'Customer portal'}</div>
  <nav class="nav">${nav}</nav><button class="nav button" onclick="logout()">Logout</button></aside>
  <main class="main"><div class="top"><div><h1>${TITLES[page]}</h1><div class="muted">Welcome, ${escapeHtml(me.name)}</div></div>
  <div class="top-actions"><button class="icon-btn bell" onclick="go('notifications')" aria-label="Notifications">🔔<span class="dot" id="bd-bell" hidden></span></button><span class="badge">${me.role.toUpperCase()}</span></div></div>
  <div id="content"></div></main></div>`;
}
async function refreshBadges() {
  try {
    const u = await api('/unread');
    const set = (id, n) => { const el = $(id); if (el) { el.hidden = !n; el.textContent = n > 99 ? '99+' : n; } };
    set('bd-chat', u.messages); set('bd-bell', u.notifications);
  } catch { /* ignore */ }
}
async function render() {
  clearInterval(timer);
  if (!token || !me) return loginView();
  app.innerHTML = shell();
  const c = $('content');
  try {
    if (!settings.businessName) settings = await api('/settings');
    const ref = sessionStorage.getItem('sp_paid');
    if (ref) { sessionStorage.removeItem('sp_paid'); await checkReturn(ref); }
    await ({ dashboard, quotations, invoices, customers, payments, chat, profile, notifications, products, reports, settings: settingsPage }[page] || dashboard)(c);
  } catch (e) { c.innerHTML = `<div class="card error">${escapeHtml(e.message)}</div>`; }
  refreshBadges();
}

/* ---------- dashboard ---------- */
async function dashboard(c) {
  const d = await api('/dashboard');
  const cards = me.role === 'admin'
    ? [['Customers', d.customers], ['Pending quotations', d.pendingQuotes], ['Unpaid invoices', d.unpaid], ['Paid this month', money(d.paidThisMonth)], ['Total paid', money(d.paidAmount)], ['Pending payments', `${d.pendingPayments} (${money(d.pendingPaymentsAmount)})`]]
    : [['Quotations', d.quotations], ['Invoices', d.invoices], ['Unpaid invoices', d.unpaid], ['Amount due', money(d.unpaidAmount)]];
  const actions = me.role === 'customer'
    ? `<div class="actions section"><button class="btn accent" onclick="go('quotations')">Request quotation</button><button class="btn" onclick="go('invoices')">View invoices</button><button class="btn light" onclick="go('chat')">Chat with us</button></div>` : '';
  c.innerHTML = `<div class="hero"><h2>INFINITY GENERAL DEALERS & SUPPLIERS</h2><p>${me.role === 'admin' ? 'Manage quotations, invoices, payments and customer messages.' : 'Request quotations, view invoices, pay and chat with the printing team.'}</p></div><div class="grid">${cards.map((x) => `<div class="card"><div class="muted">${x[0]}</div><div class="stat">${x[1]}</div></div>`).join('')}</div>${actions}`;
}

/* ---------- quotations ---------- */
const EDITABLE_Q = ['Pending', 'Sent', 'Expired'];
async function quotations(c) {
  const [qs, prods] = await Promise.all([api('/quotations'), me.role === 'customer' ? api('/products') : []]);
  const form = me.role === 'customer' ? `<div class="card"><h3>Request a quotation</h3><form onsubmit="newQuote(event)">
    ${prods.length ? `<div class="field"><label>Service / product</label><select id="qp" onchange="$('qt').required=!this.value"><option value="">Custom request…</option>${prods.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}${p.unitPrice ? ' - from ' + money(p.unitPrice) : ''}</option>`).join('')}</select></div>` : ''}
    <div class="form-row"><div class="field"><label>Title${prods.length ? ' (optional if you chose a service)' : ''}</label><input id="qt" ${prods.length ? '' : 'required'} placeholder="e.g. Business cards"></div><div class="field"><label>Quantity</label><input id="qq" type="number" min="1" value="1"></div></div>
    <div class="field"><label>Description</label><textarea id="qd" rows="3" required></textarea></div>
    <div class="form-row"><div class="field"><label>Required date</label><input id="qr" type="date"></div><div class="field"><label>Additional notes</label><input id="qn"></div></div>
    <div class="field"><label>Attachments (up to 3 files, 3 MB each: photos, PDF, Word, Excel)</label><input id="qf" type="file" multiple accept="image/jpeg,image/png,image/webp,application/pdf,.doc,.docx,.xlsx"></div>
    <button class="btn accent">Submit request</button></form></div>` : '';
  const act = (q) => {
    const b = [];
    if (q.amount && q.status !== 'Pending') b.push(`<button class="btn light" onclick="openDoc('quotation','${q.id}')">PDF</button>`);
    if (me.role === 'admin') {
      if (EDITABLE_Q.includes(q.status)) b.push(`<button class="btn" onclick="setQuote('${q.id}',${q.amount || q.suggestedAmount || 0})">${q.amount ? 'Edit price' : 'Price'}</button>`);
      if (q.status === 'Accepted') b.push(`<button class="btn accent" onclick="toInvoice('${q.id}')">Create invoice</button>`);
    } else if (q.status === 'Sent') {
      b.push(`<button class="btn accent" onclick="quoteStatus('${q.id}','Accepted')">Accept</button><button class="btn danger" onclick="quoteStatus('${q.id}','Rejected')">Reject</button>`);
    }
    return `<div class="actions">${b.join('') || '-'}</div>`;
  };
  const rows = qs.map((q) => `<tr><td>${q.id}<div class="small muted">${fmtDate(q.createdAt)}</div></td>
    <td>${me.role === 'admin' ? `<b>${escapeHtml(q.customerName)}</b><br>` : ''}${escapeHtml(q.title)}<div class="small muted">Qty ${q.quantity}${q.requiredDate ? ' · needed by ' + fmtDate(q.requiredDate) : ''}</div>
    <div class="small">${escapeHtml(q.description)}</div>${q.notes ? `<div class="small muted">Notes: ${escapeHtml(q.notes)}</div>` : ''}${q.adminNote ? `<div class="small"><b>Note from ${escapeHtml(settings.businessName)}:</b> ${escapeHtml(q.adminNote)}</div>` : ''}${attHtml(q.attachments)}</td>
    <td>${statusBadge(q.status)}</td><td>${q.amount ? money(q.amount) : '-'}</td><td>${act(q)}</td></tr>`).join('');
  c.innerHTML = form + `<div class="section card"><h3>${me.role === 'admin' ? 'Quotation requests' : 'Your quotations'}</h3><div class="table-wrap"><table class="table"><tr><th>ID</th><th>Request</th><th>Status</th><th>Amount</th><th>Action</th></tr>${rows || '<tr><td colspan="5" class="empty">No quotations yet.</td></tr>'}</table></div></div>`;
}
const newQuote = (e) => { e.preventDefault(); return safe(async () => {
  const files = await readFiles($('qf'));
  await post('/quotations', { title: $('qt').value, productId: $('qp')?.value || undefined, quantity: Number($('qq').value), description: $('qd').value, requiredDate: $('qr').value, notes: $('qn').value, files });
  toast('Quotation request submitted.'); render();
})(); };
const quoteStatus = safe(async (id, status) => { await post(`/quotations/${id}/customer-status`, { status }, 'PATCH'); toast('Quotation ' + status.toLowerCase() + '.'); render(); });
function setQuote(id, suggested) {
  modal('Price quotation', `<form onsubmit="submitQuote(event,'${id}')"><div class="field"><label>Amount (MWK)</label><input id="quoteAmount" type="number" min="1" step="any" value="${suggested || ''}" required>${suggested ? '<div class="small muted">Prefilled from the catalogue price × quantity</div>' : ''}</div><div class="field"><label>Note to customer (optional)</label><textarea id="quoteNote" rows="3"></textarea></div><button class="btn accent">Send quotation</button></form>`);
}
const submitQuote = (e, id) => { e.preventDefault(); return safe(async () => { await post('/quotations/' + id, { amount: Number($('quoteAmount').value), status: 'Sent', note: $('quoteNote').value }, 'PATCH'); closeModal(); toast('Quotation sent to customer.'); render(); })(); };
const toInvoice = safe(async (id) => { await post(`/quotations/${id}/invoice`, {}); toast('Invoice created.'); go('invoices'); });

/* ---------- invoices ---------- */
async function invoices(c) {
  const xs = await api('/invoices');
  const btn = me.role === 'admin' ? '<div class="actions" style="margin-bottom:14px"><button class="btn accent" onclick="newInvoiceModal()">+ New invoice</button><button class="btn light" onclick="openDoc(\'invoices-csv\',\'all\')">Export CSV</button></div>' : '';
  const rows = xs.map((i) => `<tr><td>${i.id}<div class="small muted">${fmtDate(i.createdAt)}</div></td><td>${me.role === 'admin' ? `<b>${escapeHtml(i.customerName)}</b><br>` : ''}${escapeHtml(i.description)}${i.dueDate ? `<div class="small muted">Due ${fmtDate(i.dueDate)}</div>` : ''}</td><td>${money(i.amount)}</td><td>${statusBadge(i.status)}</td>
    <td><div class="actions"><button class="btn light" onclick="openDoc('invoice','${i.id}')">PDF</button>${me.role === 'customer' && i.status === 'Unpaid' ? `<button class="btn accent" onclick="pay('${i.id}',${i.amount})">Pay</button>` : ''}${me.role === 'admin' && i.status === 'Unpaid' ? `<button class="btn" onclick="invoiceStatus('${i.id}','Paid')">Mark paid</button><button class="btn danger" onclick="invoiceStatus('${i.id}','Cancelled')">Cancel</button>` : ''}</div></td></tr>`).join('');
  c.innerHTML = btn + `<div class="card"><div class="table-wrap"><table class="table"><tr><th>Invoice</th><th>Details</th><th>Amount</th><th>Status</th><th>Action</th></tr>${rows || '<tr><td colspan="5" class="empty">No invoices yet.</td></tr>'}</table></div></div>`;
}
const invoiceStatus = safe(async (id, status) => {
  if (status === 'Cancelled' && !confirm('Cancel this invoice?')) return;
  await post(`/invoices/${id}/status`, { status }, 'PATCH'); toast('Invoice updated.'); render();
});
const newInvoiceModal = safe(async () => {
  const cs = await api('/customers');
  modal('New invoice', `<form onsubmit="newInvoice(event)"><div class="field"><label>Customer</label><select id="ic" required>${cs.map((x) => `<option value="${x.id}">${escapeHtml(x.name)} (${x.id})</option>`).join('')}</select></div>
  <div class="field"><label>Description</label><input id="idc" required></div><div class="form-row"><div class="field"><label>Amount (MWK)</label><input id="ia" type="number" min="1" required></div><div class="field"><label>Due date</label><input id="idd" type="date"></div></div><button class="btn accent">Create invoice</button></form>`);
});
const newInvoice = (e) => { e.preventDefault(); return safe(async () => { await post('/invoices', { customerId: $('ic').value, description: $('idc').value, amount: Number($('ia').value), dueDate: $('idd').value }); closeModal(); toast('Invoice created.'); render(); })(); };

/* ---------- payments ---------- */
function pay(id, amount) {
  const online = settings.onlinePayments ? `<div class="paybox"><button class="btn accent" style="width:100%" onclick="payOnline('${id}')">Pay online · ${money(amount)}</button>
    <div class="small muted" style="margin-top:6px">Airtel Money, TNM Mpamba, card or bank, on the secure payment page. Your invoice is marked paid automatically.</div></div><div class="or"><span>or pay manually</span></div>` : '';
  modal('Pay invoice ' + id, `${online}${settings.paymentInstructions ? `<div class="paybox"><b>Payment details</b><div class="small" style="white-space:pre-line">${escapeHtml(settings.paymentInstructions)}</div></div>` : ''}
  <form onsubmit="submitPayment(event,'${id}')"><div class="field"><label>Method used</label><select id="payMethod" required><option value="Mpamba">TNM Mpamba</option><option value="Airtel Money">Airtel Money</option><option value="National Bank of Malawi">National Bank of Malawi</option><option value="Standard Bank">Standard Bank</option></select></div>
  <div class="field"><label>Transaction / reference number</label><input id="payRef" required minlength="3" placeholder="From your payment confirmation"></div>
  <p class="small muted">Already paid? Enter the reference and our team will confirm it. Never share your PIN or password with anyone.</p><button class="btn light" style="width:100%">Submit payment reference</button></form>`);
}
const payOnline = safe(async (id) => { const r = await post(`/invoices/${id}/pay-online`, {}); toast('Opening secure payment page…'); location.href = r.url; });
const submitPayment = (e, id) => { e.preventDefault(); return safe(async () => { await post('/payments', { invoiceId: id, method: $('payMethod').value, reference: $('payRef').value }); closeModal(); toast('Payment submitted for confirmation.'); render(); })(); };
async function checkReturn(ref) {
  try {
    const r = await post('/payments/verify', { txRef: ref });
    toast(r.status === 'Confirmed' ? 'Payment received. Thank you!' : r.status === 'Failed' ? 'Payment was not completed.' : 'Payment is still being processed. Check back shortly.');
    page = 'payments';
  } catch (e) { toast(e.message); }
}
async function payments(c) {
  const ps = await api('/payments');
  const rows = ps.map((p) => `<tr><td>${p.id}<div class="small muted">${fmtDate(p.createdAt)}</div></td><td>${p.invoiceId}${me.role === 'admin' ? `<div class="small muted">${escapeHtml(p.customerName)}</div>` : ''}</td><td>${escapeHtml(p.method)}<div class="small muted">Ref: ${escapeHtml(p.reference)}</div></td><td>${money(p.amount)}</td><td>${statusBadge(p.status)}</td>
    <td><div class="actions">${p.status === 'Confirmed' ? `<button class="btn light" onclick="openDoc('receipt','${p.id}')">Receipt</button>` : ''}${p.status === 'Pending' && p.provider === 'paychangu' ? `<button class="btn light" onclick="verifyPay('${p.id}')">Check status</button>` : ''}${me.role === 'admin' && p.status === 'Pending' ? `<button class="btn accent" onclick="payStatus('${p.id}','Confirmed')">Confirm</button><button class="btn danger" onclick="payStatus('${p.id}','Failed')">Reject</button>` : ''}</div></td></tr>`).join('');
  c.innerHTML = `${me.role === 'admin' ? '<div class="actions" style="margin-bottom:14px"><button class="btn light" onclick="openDoc(\'payments-csv\',\'all\')">Export CSV</button></div>' : ''}<div class="card"><div class="table-wrap"><table class="table"><tr><th>Payment</th><th>Invoice</th><th>Method</th><th>Amount</th><th>Status</th><th>Action</th></tr>${rows || '<tr><td colspan="6" class="empty">No payments yet.</td></tr>'}</table></div></div>`;
}
const verifyPay = safe(async (id) => { const r = await post('/payments/verify', { id }); toast(r.status === 'Confirmed' ? 'Payment confirmed.' : 'Status: ' + r.status); render(); });
const payStatus = safe(async (id, status) => { await post(`/payments/${id}/status`, { status }, 'PATCH'); toast(status === 'Confirmed' ? 'Payment confirmed. Invoice marked paid.' : 'Payment rejected.'); render(); });

/* ---------- customers / profile / notifications ---------- */
async function customers(c) {
  const xs = await api('/customers');
  c.innerHTML = `<div class="card"><div class="table-wrap"><table class="table"><tr><th>ID</th><th>Name</th><th>Contact</th><th>Joined</th><th>Status</th><th>Action</th></tr>${xs.map((x) => `<tr><td>${x.id}</td><td>${escapeHtml(x.name)}<div class="small muted">@${escapeHtml(x.username)}</div></td><td>${escapeHtml(x.phone || '-')}<div class="small muted">${escapeHtml(x.email || '')}</div></td><td>${fmtDate(x.createdAt)}</td><td>${x.active ? '<span class="badge ok">Active</span>' : '<span class="badge danger">Disabled</span>'}</td>
  <td><div class="actions"><button class="btn light" onclick="chatWith('${x.id}')">Message</button><button class="btn light" onclick="resetPw('${x.id}')">Reset password</button><button class="btn ${x.active ? 'danger' : 'accent'}" onclick="setActive('${x.id}',${!x.active})">${x.active ? 'Disable' : 'Enable'}</button></div></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No customers yet.</td></tr>'}</table></div></div>`;
}
const chatWith = (id) => { chatCustomer = id; go('chat'); };
const setActive = safe(async (id, active) => { if (!active && !confirm('Disable this account? They will be signed out and unable to log in.')) return; await post(`/customers/${id}/active`, { active }, 'PATCH'); render(); });
const resetPw = safe(async (id) => {
  if (!confirm('Generate a new temporary password for this customer?')) return;
  const r = await post(`/customers/${id}/reset-password`, {});
  modal('Temporary password', `<p>Give this password to the customer. It is shown only once; ask them to change it after signing in.</p><div class="paybox"><b style="font-size:20px;letter-spacing:.5px;user-select:all">${escapeHtml(r.tempPassword)}</b></div>`);
});
async function products(c) {
  const ps = await api('/products');
  c.innerHTML = `<div class="card"><h3>Add service / product</h3><form onsubmit="addProduct(event)"><div class="form-row"><div class="field"><label>Name</label><input id="pn1" required></div><div class="field"><label>Price per unit (MWK, 0 = on request)</label><input id="pp1" type="number" min="0" step="any" value="0"></div></div><div class="field"><label>Description</label><input id="pd1"></div><button class="btn accent">Add</button></form></div>
  <div class="card section"><div class="table-wrap"><table class="table"><tr><th>ID</th><th>Name</th><th>Unit price</th><th>Status</th><th>Action</th></tr>${ps.map((p) => `<tr><td>${p.id}</td><td>${escapeHtml(p.name)}<div class="small muted">${escapeHtml(p.description)}</div></td><td>${p.unitPrice ? money(p.unitPrice) : 'On request'}</td><td>${p.active ? '<span class="badge ok">Active</span>' : '<span class="badge">Hidden</span>'}</td><td><div class="actions"><button class="btn light" onclick="editPrice('${p.id}',${p.unitPrice})">Edit price</button><button class="btn light" onclick="toggleProduct('${p.id}',${!p.active})">${p.active ? 'Hide' : 'Show'}</button></div></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No services yet. Customers can still send custom requests.</td></tr>'}</table></div></div>`;
}
const addProduct = (e) => { e.preventDefault(); return safe(async () => { await post('/products', { name: $('pn1').value, description: $('pd1').value, unitPrice: Number($('pp1').value) }); toast('Added.'); render(); })(); };
const toggleProduct = safe(async (id, active) => { await post('/products/' + id, { active }, 'PATCH'); render(); });
function editPrice(id, cur) { modal('Edit price', `<form onsubmit="savePrice(event,'${id}')"><div class="field"><label>Price per unit (MWK)</label><input id="np1" type="number" min="0" step="any" value="${cur}" required></div><button class="btn accent">Save</button></form>`); }
const savePrice = (e, id) => { e.preventDefault(); return safe(async () => { await post('/products/' + id, { unitPrice: Number($('np1').value) }, 'PATCH'); closeModal(); render(); })(); };
let repFrom = '', repTo = '';
async function reports(c) {
  const r = await api(`/reports?from=${repFrom}&to=${repTo}`);
  const tbl = (rows, a, b) => `<table class="table" style="min-width:0">${rows.map((x) => `<tr><td>${escapeHtml(x[a])}</td><td style="text-align:right">${b(x)}</td></tr>`).join('') || '<tr><td class="empty">No data</td></tr>'}</table>`;
  c.innerHTML = `<div class="card"><form class="form-row" onsubmit="event.preventDefault();repFrom=$('rf').value;repTo=$('rt').value;render()"><div class="field"><label>From</label><input id="rf" type="date" value="${repFrom}"></div><div class="field"><label>To</label><input id="rt" type="date" value="${repTo}"></div><div><button class="btn accent">Apply</button></div></form><div class="small muted">Leave dates empty for all time.</div></div>
  <div class="grid section"><div class="card"><div class="muted">Invoiced (${r.invoiced.n})</div><div class="stat">${money(r.invoiced.total)}</div></div><div class="card"><div class="muted">Collected (${r.collected.n})</div><div class="stat">${money(r.collected.total)}</div></div><div class="card"><div class="muted">Outstanding now (${r.outstanding.n})</div><div class="stat">${money(r.outstanding.total)}</div></div></div>
  <div class="grid section"><div class="card"><h3>Collected by method</h3>${tbl(r.byMethod, 'method', (x) => money(x.total))}</div><div class="card"><h3>Top customers</h3>${tbl(r.topCustomers, 'name', (x) => money(x.total))}</div><div class="card"><h3>Quotations</h3>${tbl(r.quotes, 'status', (x) => x.n)}</div></div>`;
}
async function settingsPage(c) {
  const s = await api('/settings');
  c.innerHTML = `<div class="card"><h3>Business details</h3><p class="muted small">Shown on invoices, quotations and receipts.</p><form onsubmit="saveSettings(event)"><div class="field"><label>Business name</label><input id="sb1" value="${escapeHtml(s.businessName)}" required></div><div class="field"><label>Address</label><input id="sb2" value="${escapeHtml(s.businessAddress)}"></div><div class="form-row"><div class="field"><label>Phone</label><input id="sb3" value="${escapeHtml(s.businessPhone)}"></div><div class="field"><label>Email</label><input id="sb4" value="${escapeHtml(s.businessEmail)}"></div></div>
  <div class="field"><label>Payment instructions (shown to customers when paying manually and on unpaid invoices)</label><textarea id="sb5" rows="4" placeholder="Mpamba: 0888 000 000 (Name)&#10;National Bank of Malawi: A/C 123456, Branch">${escapeHtml(s.paymentInstructions)}</textarea></div><button class="btn accent">Save settings</button></form></div>
  <div class="card section"><h3>Online payments</h3><p>${s.onlinePayments ? '<span class="badge ok">Enabled</span> Customers can pay by Airtel Money, TNM Mpamba, card or bank on the secure payment page.' : '<span class="badge warn">Not enabled</span> Customers can pay manually until the payment gateway keys are configured on the server (see README).'}</p></div>`;
}
const saveSettings = (e) => { e.preventDefault(); return safe(async () => { settings = await post('/settings', { businessName: $('sb1').value, businessAddress: $('sb2').value, businessPhone: $('sb3').value, businessEmail: $('sb4').value, paymentInstructions: $('sb5').value }, 'PUT'); toast('Settings saved.'); })(); };

async function profile(c) {
  const u = await api('/me');
  c.innerHTML = `<div class="card"><h3>Profile</h3><form onsubmit="saveProfile(event)"><div class="field"><label>Username</label><input value="${escapeHtml(u.username)}" disabled></div><div class="field"><label>Full name</label><input id="pn" value="${escapeHtml(u.name)}" required></div><div class="form-row"><div class="field"><label>Phone</label><input id="pp" type="tel" value="${escapeHtml(u.phone)}"></div><div class="field"><label>Email</label><input id="pe" type="email" value="${escapeHtml(u.email)}"></div></div><button class="btn accent">Save profile</button></form></div>
  <div class="card section"><h3>Change password</h3><form onsubmit="changePassword(event)"><div class="field"><label>Current password</label><input id="cp" type="password" autocomplete="current-password" required></div><div class="field"><label>New password (min 8 characters)</label><input id="np" type="password" minlength="8" autocomplete="new-password" required></div><button class="btn accent">Change password</button></form></div>`;
}
const saveProfile = (e) => { e.preventDefault(); return safe(async () => { const u = await post('/me', { name: $('pn').value, phone: $('pp').value, email: $('pe').value }, 'PATCH'); me.name = u.name; localStorage.setItem('sp_me', JSON.stringify(me)); toast('Profile saved.'); render(); })(); };
const changePassword = (e) => { e.preventDefault(); return safe(async () => { await post('/me/password', { currentPassword: $('cp').value, newPassword: $('np').value }); $('cp').value = ''; $('np').value = ''; toast('Password changed.'); })(); };
async function notifications(c) {
  const ns = await api('/notifications');
  c.innerHTML = `<div class="card">${ns.map((n) => `<div class="note ${n.isRead ? '' : 'unread'}" onclick="go('${escapeHtml(n.page)}')"><div>${escapeHtml(n.text)}</div><div class="small muted">${new Date(n.createdAt).toLocaleString()}</div></div>`).join('') || '<div class="empty">No notifications yet.</div>'}</div>`;
  if (ns.some((n) => !n.isRead)) { await post('/notifications/read'); setTimeout(refreshBadges, 300); }
}

/* ---------- chat (polls every 5s while open) ---------- */
async function chat(c) {
  if (me.role === 'admin' && !chatCustomer) {
    const cs = await api('/conversations');
    c.innerHTML = `<div class="card"><h3>Conversations</h3>${cs.map((x) => `<div class="note" onclick="openChat('${x.id}')"><div><b>${escapeHtml(x.name)}</b> ${x.unread ? `<span class="dot">${x.unread}</span>` : ''}</div><div class="small muted">${x.lastAt ? new Date(x.lastAt).toLocaleString() : 'No messages yet'}</div></div>`).join('') || '<div class="empty">No customers yet.</div>'}</div>`;
    timer = setInterval(() => { if (page === 'chat' && !chatCustomer) chat(c).catch(() => {}); }, 8000);
    return;
  }
  c.innerHTML = `${me.role === 'admin' ? '<button class="btn light" onclick="chatCustomer=null;render()" style="margin-bottom:12px">← All conversations</button>' : ''}<div class="card"><div class="chat" id="thread"></div><div class="small muted" id="mfn"></div><form onsubmit="sendMsg(event)" class="send"><label class="icon-btn clip" title="Attach a file">📎<input id="mf" type="file" hidden accept="image/jpeg,image/png,image/webp,application/pdf,.doc,.docx,.xlsx" onchange="$('mfn').textContent=this.files[0]?this.files[0].name:''"></label><input id="mt" placeholder="Type a message..." maxlength="2000" autocomplete="off"><button class="btn accent">Send</button></form></div>`;
  await loadThread(true);
  timer = setInterval(() => { if (page === 'chat') loadThread(false).catch(() => {}); }, 5000);
}
const openChat = (id) => { chatCustomer = id; render(); };
let lastThread = '';
async function loadThread(scroll) {
  const ms = await api('/messages' + (me.role === 'admin' ? '?customerId=' + encodeURIComponent(chatCustomer) : ''));
  const sig = ms.map((m) => m.id).join();
  const el = $('thread');
  if (!el || (sig === lastThread && !scroll)) return;
  lastThread = sig;
  el.innerHTML = ms.map((m) => `<div class="msg ${m.sender === me.role ? 'me' : ''}"><b>${m.sender === 'admin' ? escapeHtml(settings.businessName || 'INFINITY GDS') : 'Customer'}</b><br>${escapeHtml(m.text)}${attHtml(m.attachments)}<div class="small muted">${new Date(m.createdAt).toLocaleString()}</div></div>`).join('') || '<div class="empty">No messages yet. Say hello!</div>';
  el.scrollTop = el.scrollHeight;
  await post('/messages/read', me.role === 'admin' ? { customerId: chatCustomer } : {});
  refreshBadges();
}
const sendMsg = (e) => { e.preventDefault(); return safe(async () => {
  const files = await readFiles($('mf')); const t = $('mt').value.trim();
  if (!t && !files.length) return;
  $('mt').value = ''; $('mf').value = ''; $('mfn').textContent = '';
  await post('/messages', { text: t, files, customerId: me.role === 'admin' ? chatCustomer : undefined }); await loadThread(true);
})(); };

function statusBadge(s) {
  const cls = ['Paid', 'Confirmed', 'Accepted', 'Invoiced'].includes(s) ? 'ok' : ['Rejected', 'Failed', 'Cancelled', 'Expired'].includes(s) ? 'danger' : 'warn';
  return `<span class="badge ${cls}">${escapeHtml(s)}</span>`;
}

render();
