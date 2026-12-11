const app = document.getElementById('app');
const CLIENT = new URLSearchParams(location.search).get('app') === 'admin' ? 'admin' : 'customer';
let token = localStorage.getItem('sp_token');
let me = JSON.parse(localStorage.getItem('sp_me') || 'null');
let page = 'dashboard', authMode = 'login', chatCustomer = null, timer = null;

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
const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };

/* ---------- auth ---------- */
function loginView(msg = '') {
  const isAdminApp = CLIENT === 'admin';
  if (isAdminApp) authMode = 'login';
  const demo = ['localhost', '127.0.0.1'].includes(location.hostname) ? '<p class="muted small">Local dev accounts: admin / password, customer / password</p>' : '';
  app.innerHTML = `<div class="login"><div class="login-card"><div class="brand">SPARK <span>PRINTERS</span></div><div class="sub">${isAdminApp ? 'Administrator sign in' : 'Customer Communication & Services'}</div><img src="/logo.png" alt="SPARK PRINTERS logo" style="display:block;margin:14px auto;width:150px;max-width:55%;height:auto">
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
  admin: [['dashboard', 'Dashboard'], ['quotations', 'Quotations'], ['invoices', 'Invoices'], ['customers', 'Customers'], ['payments', 'Payments'], ['chat', 'Chat'], ['profile', 'Profile']],
  customer: [['dashboard', 'Dashboard'], ['quotations', 'Quotations'], ['invoices', 'Invoices'], ['payments', 'Payments'], ['chat', 'Chat'], ['profile', 'Profile']],
};
const TITLES = { dashboard: 'Dashboard', quotations: 'Quotations', invoices: 'Invoices', customers: 'Customers', payments: 'Payments', chat: 'Messages', profile: 'My profile', notifications: 'Notifications' };
const go = (p) => { page = p; render(); };

function shell() {
  const nav = PAGES[me.role].map(([p, l]) => `<button class="${page === p ? 'active' : ''}" onclick="go('${p}')">${l}${p === 'chat' ? '<span class="dot" id="bd-chat" hidden></span>' : ''}</button>`).join('');
  return `<div class="layout"><aside class="side"><div class="brand">SPARK <span>PRINTERS</span></div><div class="sub">${me.role === 'admin' ? 'Administration' : 'Customer portal'}</div>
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
    await ({ dashboard, quotations, invoices, customers, payments, chat, profile, notifications }[page] || dashboard)(c);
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
  c.innerHTML = `<div class="hero"><h2>SPARK PRINTERS</h2><p>${me.role === 'admin' ? 'Manage quotations, invoices, payments and customer messages.' : 'Request quotations, view invoices, pay and chat with the printing team.'}</p></div><div class="grid">${cards.map((x) => `<div class="card"><div class="muted">${x[0]}</div><div class="stat">${x[1]}</div></div>`).join('')}</div>${actions}`;
}

/* ---------- quotations ---------- */
const EDITABLE_Q = ['Pending', 'Sent', 'Expired'];
async function quotations(c) {
  const qs = await api('/quotations');
  const form = me.role === 'customer' ? `<div class="card"><h3>Request a quotation</h3><form onsubmit="newQuote(event)">
    <div class="form-row"><div class="field"><label>Service / product</label><input id="qt" required placeholder="e.g. Business cards"></div><div class="field"><label>Quantity</label><input id="qq" type="number" min="1" value="1"></div></div>
    <div class="field"><label>Description</label><textarea id="qd" rows="3" required></textarea></div>
    <div class="form-row"><div class="field"><label>Required date</label><input id="qr" type="date"></div><div class="field"><label>Additional notes</label><input id="qn"></div></div>
    <button class="btn accent">Submit request</button></form></div>` : '';
  const act = (q) => {
    if (me.role === 'admin') {
      const b = [];
      if (EDITABLE_Q.includes(q.status)) b.push(`<button class="btn" onclick="setQuote('${q.id}')">${q.amount ? 'Edit price' : 'Price'}</button>`);
      if (q.status === 'Accepted') b.push(`<button class="btn accent" onclick="toInvoice('${q.id}')">Create invoice</button>`);
      return `<div class="actions">${b.join('') || '-'}</div>`;
    }
    return q.status === 'Sent' ? `<div class="actions"><button class="btn accent" onclick="quoteStatus('${q.id}','Accepted')">Accept</button><button class="btn danger" onclick="quoteStatus('${q.id}','Rejected')">Reject</button></div>` : '-';
  };
  const rows = qs.map((q) => `<tr><td>${q.id}<div class="small muted">${fmtDate(q.createdAt)}</div></td>
    <td>${me.role === 'admin' ? `<b>${escapeHtml(q.customerName)}</b><br>` : ''}${escapeHtml(q.title)}<div class="small muted">Qty ${q.quantity}${q.requiredDate ? ' · needed by ' + fmtDate(q.requiredDate) : ''}</div>
    <div class="small">${escapeHtml(q.description)}</div>${q.notes ? `<div class="small muted">Notes: ${escapeHtml(q.notes)}</div>` : ''}${q.adminNote ? `<div class="small"><b>Note from SPARK PRINTERS:</b> ${escapeHtml(q.adminNote)}</div>` : ''}</td>
    <td>${statusBadge(q.status)}</td><td>${q.amount ? money(q.amount) : '-'}</td><td>${act(q)}<button class="btn light" onclick="files('${q.id}')">Files</button><button class="btn light" onclick="download('/quote-link/${q.id}')">PDF</button></td></tr>`).join('');
  c.innerHTML = `<button class="btn light" onclick="products()">Products &amp; services</button>` + form + `<div class="section card"><h3>${me.role === 'admin' ? 'Quotation requests' : 'Your quotations'}</h3><div class="table-wrap"><table class="table"><tr><th>ID</th><th>Request</th><th>Status</th><th>Amount</th><th>Action</th></tr>${rows || '<tr><td colspan="5" class="empty">No quotations yet.</td></tr>'}</table></div></div>`;
}
const newQuote = async (e) => safe(async () => {
  e.preventDefault();
  await post('/quotations', { title: $('qt').value, quantity: Number($('qq').value), description: $('qd').value, requiredDate: $('qr').value, notes: $('qn').value });
  toast('Quotation request submitted.'); render();
})();
const quoteStatus = safe(async (id, status) => { await post(`/quotations/${id}/customer-status`, { status }, 'PATCH'); toast('Quotation ' + status.toLowerCase() + '.'); render(); });
function setQuote(id) {
  modal('Price quotation', `<form onsubmit="submitQuote(event,'${id}')"><div class="field"><label>Amount (MWK)</label><input id="quoteAmount" type="number" min="1" required></div><div class="field"><label>Note to customer (optional)</label><textarea id="quoteNote" rows="3"></textarea></div><button class="btn accent">Send quotation</button></form>`);
}
const submitQuote = (e, id) => { e.preventDefault(); return safe(async () => { await post('/quotations/' + id, { amount: Number($('quoteAmount').value), status: 'Sent', note: $('quoteNote').value }, 'PATCH'); closeModal(); toast('Quotation sent to customer.'); render(); })(); };
const toInvoice = safe(async (id) => { await post(`/quotations/${id}/invoice`, {}); toast('Invoice created.'); go('invoices'); });

/* ---------- invoices ---------- */
async function invoices(c) {
  const xs = await api('/invoices');
  const btn = me.role === 'admin' ? '<div class="actions" style="margin-bottom:14px"><button class="btn light" onclick="report()">Sales report</button><button class="btn accent" onclick="newInvoiceModal()">+ New invoice</button></div>' : '';
  const rows = xs.map((i) => `<tr><td>${i.id}<div class="small muted">${fmtDate(i.createdAt)}</div></td><td>${me.role === 'admin' ? `<b>${escapeHtml(i.customerName)}</b><br>` : ''}${escapeHtml(i.description)}${i.dueDate ? `<div class="small muted">Due ${fmtDate(i.dueDate)}</div>` : ''}</td><td>${money(i.amount)}</td><td>${statusBadge(i.status)}</td>
    <td><div class="actions"><button class="btn light" onclick="viewInvoice('${i.id}')">View</button>${me.role === 'customer' && i.status === 'Unpaid' ? `<button class="btn accent" onclick="pay('${i.id}',${i.amount})">Pay</button><button class="btn" onclick="payOnline('${i.id}')">Pay online</button>` : ''}${me.role === 'admin' && i.status === 'Unpaid' ? `<button class="btn" onclick="invoiceStatus('${i.id}','Paid')">Mark paid</button><button class="btn danger" onclick="invoiceStatus('${i.id}','Cancelled')">Cancel</button>` : ''}</div></td></tr>`).join('');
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
const viewInvoice = safe(async (id) => {
  const i = (await api('/invoices')).find((x) => x.id === id);
  if (!i) return;
  const m = modal('Invoice ' + i.id, `<div id="invoice-print"><div class="brand" style="color:#111827">SPARK <span>PRINTERS</span></div><p class="muted small">Invoice ${i.id} · ${fmtDate(i.createdAt)}${i.dueDate ? ' · Due ' + fmtDate(i.dueDate) : ''}</p>
  <table class="table" style="min-width:0"><tr><th>Billed to</th><td>${escapeHtml(i.customerName)} (${i.customerId})</td></tr><tr><th>Description</th><td>${escapeHtml(i.description)}</td></tr><tr><th>Amount</th><td><b>${money(i.amount)}</b></td></tr><tr><th>Status</th><td>${escapeHtml(i.status)}</td></tr></table>
  <p class="muted small">Thank you for doing business with SPARK PRINTERS.</p></div><div class="actions"><button class="btn light" onclick="download('/invoice-link/${i.id}')">Download PDF</button></div>`);
  m.classList.add('printable');
});

/* ---------- payments ---------- */
function pay(id, amount) {
  modal('Pay invoice ' + id, `<form onsubmit="submitPayment(event,'${id}')"><p class="muted">Amount: <b>${money(amount)}</b></p>
  <div class="field"><label>Payment method</label><select id="payMethod" required><option value="Mpamba">TNM Mpamba</option><option value="Airtel Money">Airtel Money</option><option value="National Bank of Malawi">National Bank of Malawi</option><option value="Standard Bank">Standard Bank</option></select></div>
  <div class="field"><label>Transaction / reference number</label><input id="payRef" required minlength="3" placeholder="From your payment confirmation"></div>
  <p class="small muted">Pay using your provider's own app or USSD, then enter the reference here. Never share your PIN or password with anyone. Our team will confirm your payment.</p>
  <button class="btn accent">Submit payment</button></form>`);
}
const submitPayment = (e, id) => { e.preventDefault(); return safe(async () => { await post('/payments', { invoiceId: id, method: $('payMethod').value, reference: $('payRef').value }); closeModal(); toast('Payment submitted for confirmation.'); render(); })(); };
async function payments(c) {
  const ps = await api('/payments');
  const rows = ps.map((p) => `<tr><td>${p.id}<div class="small muted">${fmtDate(p.createdAt)}</div></td><td>${p.invoiceId}${me.role === 'admin' ? `<div class="small muted">${escapeHtml(p.customerName)}</div>` : ''}</td><td>${escapeHtml(p.method)}<div class="small muted">Ref: ${escapeHtml(p.reference)}</div>${p.method === 'PayChangu' && p.status !== 'Confirmed' ? `<button class="btn light" onclick="checkPay('${escapeHtml(p.reference)}')">Check status</button>` : ''}</td><td>${money(p.amount)}</td><td>${statusBadge(p.status)}</td>
    <td>${me.role === 'admin' && p.status === 'Pending' && p.method !== 'PayChangu' ? `<div class="actions"><button class="btn accent" onclick="payStatus('${p.id}','Confirmed')">Confirm</button><button class="btn danger" onclick="payStatus('${p.id}','Failed')">Reject</button></div>` : '-'}</td></tr>`).join('');
  c.innerHTML = `<div class="card"><div class="table-wrap"><table class="table"><tr><th>Payment</th><th>Invoice</th><th>Method</th><th>Amount</th><th>Status</th><th>Action</th></tr>${rows || '<tr><td colspan="6" class="empty">No payments yet.</td></tr>'}</table></div></div>`;
}
const payStatus = safe(async (id, status) => { await post(`/payments/${id}/status`, { status }, 'PATCH'); toast(status === 'Confirmed' ? 'Payment confirmed. Invoice marked paid.' : 'Payment rejected.'); render(); });

/* ---------- customers / profile / notifications ---------- */
async function customers(c) {
  const xs = await api('/customers');
  c.innerHTML = `<div class="card"><div class="table-wrap"><table class="table"><tr><th>ID</th><th>Name</th><th>Username</th><th>Phone</th><th>Email</th><th>Joined</th></tr>${xs.map((x) => `<tr><td>${x.id}<br><button class="btn light" onclick="resetPw('${x.id}')">Reset password</button></td><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.username)}</td><td>${escapeHtml(x.phone || '-')}</td><td>${escapeHtml(x.email || '-')}</td><td>${fmtDate(x.createdAt)}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No customers yet.</td></tr>'}</table></div></div>`;
}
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
  c.innerHTML = `${me.role === 'admin' ? '<button class="btn light" onclick="chatCustomer=null;render()" style="margin-bottom:12px">← All conversations</button>' : ''}<button class="btn light" onclick="files(me.role==='admin'?chatCustomer:me.id)">Files</button><div class="card"><div class="chat" id="thread"></div><form onsubmit="sendMsg(event)" class="send"><input id="mt" placeholder="Type a message..." maxlength="2000" required autocomplete="off"><button class="btn accent">Send</button></form></div>`;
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
  el.innerHTML = ms.map((m) => `<div class="msg ${m.sender === me.role ? 'me' : ''}"><b>${m.sender === 'admin' ? 'SPARK PRINTERS' : 'Customer'}</b><br>${escapeHtml(m.text)}<div class="small muted">${new Date(m.createdAt).toLocaleString()}</div></div>`).join('') || '<div class="empty">No messages yet. Say hello!</div>';
  el.scrollTop = el.scrollHeight;
  await post('/messages/read', me.role === 'admin' ? { customerId: chatCustomer } : {});
  refreshBadges();
}
const sendMsg = (e) => { e.preventDefault(); return safe(async () => { const t = $('mt').value; $('mt').value = ''; await post('/messages', { text: t, customerId: me.role === 'admin' ? chatCustomer : undefined }); await loadThread(true); })(); };

function statusBadge(s) {
  const cls = ['Paid', 'Confirmed', 'Accepted', 'Invoiced'].includes(s) ? 'ok' : ['Rejected', 'Failed', 'Cancelled', 'Expired'].includes(s) ? 'danger' : 'warn';
  return `<span class="badge ${cls}">${escapeHtml(s)}</span>`;
}

render();

/* ---------- files and reports ---------- */
const download = safe(async (path) => { location.href = (await api(path)).url; });
const files = safe(async (ref) => {
  const xs = await api('/files/' + ref);
  closeModal();
  modal('Files', `${xs.map((x) => `<div class="note" onclick="download('/file-link/${x.id}')">${escapeHtml(x.name)}</div>`).join('') || '<p class="muted">No files yet.</p>'}
  <input type="file" accept="application/pdf,image/png,image/jpeg" onchange="upload('${ref}',this.files[0])"><p class="small muted">PDF, PNG or JPG, up to 5 MB.</p>`);
});
const upload = safe(async (ref, f) => {
  if (!f) return;
  if (f.size > 5 * 1024 * 1024) throw Error('File is larger than 5 MB.');
  await api(`/files/${ref}?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': f.type }, body: f });
  toast('File uploaded.'); files(ref);
});
const report = safe(async () => {
  const xs = await api('/reports');
  modal('Confirmed payments by month', xs.map((x) => `<p>${x.month}: <b>${money(x.total)}</b> (${x.count})</p>`).join('') || '<p class="muted">No confirmed payments yet.</p>');
});

const payOnline = safe(async (id) => { location.href = (await post('/online-pay/' + id)).url; });
const checkPay = safe(async (ref) => { const r = await post('/online-check', { ref }); toast(r.paid ? 'Payment confirmed.' : 'Not paid yet.'); render(); });
const products = safe(async () => {
  const xs = await api('/products'), admin = me.role === 'admin';
  closeModal();
  modal('Products & services', (xs.map((x) => `<p>${escapeHtml(x.name)} ${admin ? `<button class="btn light" onclick="removeProduct(${Number(x.id)})">Remove</button>` : ''}</p>`).join('') || '<p class="muted">Nothing listed yet.</p>')
    + (admin ? '<input id="prod" placeholder="New product or service"><button class="btn accent" onclick="addProduct()">Add</button>' : ''));
});
const addProduct = safe(async () => { await post('/products', { name: $('prod').value }); products(); });
const removeProduct = safe(async (id) => { await api('/products/' + id, { method: 'DELETE' }); products(); });
function resetPw(id) { modal('New password for ' + id, `<input id="rp" type="password" minlength="8"><button class="btn accent" onclick="savePw('${id}')">Save</button>`); }
const savePw = safe(async (id) => { await post(`/customers/${id}/password`, { password: $('rp').value }); closeModal(); toast('Password reset.'); });
