import { Pdf, wrap, clean, textWidth } from './pdf.js';

const money = (n) => 'MWK ' + Number(n || 0).toLocaleString('en-US');
const dateStr = (d) => (d ? new Date(String(d).length === 10 ? d + 'T00:00:00' : d).toLocaleDateString('en-GB') : '-');

function frame(doc, s, title, number, stamp) {
  doc.rect(0, 0, 595, 96, '#1b1464');
  doc.rect(0, 96, 595, 4, '#ff5cc0');
  const name = clean(s.businessName || 'INFINITY GENERAL DEALERS & SUPPLIERS').toUpperCase();
  let nameSize = 22; while (nameSize > 11 && textWidth(name, nameSize, true) > 360) nameSize -= 0.5;
  doc.text(name, 40, 30, { size: nameSize, bold: true, color: '#ffffff' });
  const sub = [s.businessAddress, s.businessPhone, s.businessEmail].filter(Boolean).join('  |  ');
  if (sub) wrap(sub, 330, 8.5).slice(0, 2).forEach((l, i) => doc.text(l, 40, 60 + i * 11, { size: 8.5, color: '#c9d0dc' }));
  doc.text(title, 555, 30, { size: 20, bold: true, color: '#ff5cc0', align: 'right' });
  doc.text(number, 555, 58, { size: 11, color: '#ffffff', align: 'right' });
  if (stamp) {
    doc.text(stamp, 555, 128, { size: 26, bold: true, color: stamp === 'PAID' ? '#15803d' : '#b54708', align: 'right' });
  }
}
function billTo(doc, cust, rows, y = 130) {
  doc.text('BILLED TO', 40, y, { size: 8.5, bold: true, color: '#667085' });
  doc.text(cust.name || '-', 40, y + 14, { size: 12, bold: true });
  let yy = y + 32;
  for (const l of [cust.id, cust.phone, cust.email].filter(Boolean)) { doc.text(l, 40, yy, { size: 9.5, color: '#475467' }); yy += 13; }
  let ry = y;
  for (const [k, v] of rows) { doc.text(k, 400, ry, { size: 9.5, color: '#667085' }); doc.text(v, 555, ry, { size: 9.5, bold: true, align: 'right' }); ry += 15; }
  return Math.max(yy, ry) + 14;
}
function table(doc, y, head, rows) {
  doc.rect(40, y, 515, 24, '#f2f4f7');
  head.forEach((h) => doc.text(h.t, h.align === 'right' ? h.x + h.w : h.x, y + 8, { size: 8.5, bold: true, color: '#475467', align: h.align }));
  y += 24;
  for (const r of rows) {
    const lines = wrap(r[0], head[0].w, 10);
    const h = Math.max(28, lines.length * 13 + 14);
    lines.forEach((l, i) => doc.text(l, head[0].x, y + 8 + i * 13, { size: 10 }));
    r.slice(1).forEach((v, i) => doc.text(v, head[i + 1].align === 'right' ? head[i + 1].x + head[i + 1].w : head[i + 1].x, y + 8, { size: 10, align: head[i + 1].align }));
    y += h; doc.line(40, y, 555, y);
  }
  return y;
}
function totalBox(doc, y, label, amount) {
  doc.rect(335, y + 14, 220, 38, '#1b1464');
  doc.text(label, 349, y + 28, { size: 10, color: '#c9d0dc' });
  doc.text(money(amount), 543, y + 26, { size: 14, bold: true, color: '#ff5cc0', align: 'right' });
  return y + 66;
}
function notes(doc, y, title, text) {
  if (!text) return y;
  doc.text(title, 40, y, { size: 9, bold: true, color: '#667085' });
  wrap(text, 515, 9.5).slice(0, 14).forEach((l, i) => doc.text(l, 40, y + 14 + i * 12.5, { size: 9.5, color: '#344054' }));
  return y + 14 + Math.min(14, wrap(text, 515, 9.5).length) * 12.5 + 12;
}
function footer(doc, s) {
  doc.line(40, 800, 555, 800);
  doc.text(`Thank you for doing business with ${s.businessName || 'INFINITY GDS'}.`, 297.5, 810, { size: 9, color: '#667085', align: 'center' });
}
const HEAD = [{ t: 'DESCRIPTION', x: 48, w: 320 }, { t: 'QTY', x: 380, w: 40, align: 'right' }, { t: 'AMOUNT', x: 440, w: 107, align: 'right' }];

export function invoicePdf(inv, cust, s) {
  const d = new Pdf();
  const stamp = inv.status === 'Paid' ? 'PAID' : inv.status === 'Cancelled' ? 'CANCELLED' : '';
  frame(d, s, 'INVOICE', inv.id, stamp);
  let y = billTo(d, cust, [['Invoice date', dateStr(inv.createdAt)], ['Due date', dateStr(inv.dueDate)], ['Status', inv.status], ...(inv.quotationId ? [['Quotation', inv.quotationId]] : [])]);
  y = table(d, y + 6, HEAD, [[inv.description, '', money(inv.amount)]]);
  y = totalBox(d, y, inv.status === 'Paid' ? 'Total paid' : 'Amount due', inv.amount);
  if (inv.status === 'Unpaid') y = notes(d, y, 'HOW TO PAY', s.paymentInstructions || 'Pay online from the INFINITY GDS app, or contact us for payment details.');
  footer(d, s);
  return d.build();
}
export function quotationPdf(q, cust, s) {
  const d = new Pdf();
  frame(d, s, 'QUOTATION', q.id, '');
  let y = billTo(d, cust, [['Date', dateStr(q.createdAt)], ['Required by', dateStr(q.requiredDate)], ['Status', q.status]]);
  y = table(d, y + 6, HEAD, [[`${q.title}\n${q.description}`, String(q.quantity), q.amount ? money(q.amount) : 'To be priced']]);
  if (q.amount) y = totalBox(d, y, 'Quoted total', q.amount);
  y = notes(d, y, 'NOTE FROM US', q.adminNote);
  y = notes(d, y, 'YOUR NOTES', q.notes);
  footer(d, s);
  return d.build();
}
export function receiptPdf(p, inv, cust, s) {
  const d = new Pdf();
  frame(d, s, 'RECEIPT', p.id, 'PAID');
  let y = billTo(d, cust, [['Receipt date', dateStr(p.confirmedAt || p.createdAt)], ['Invoice', p.invoiceId], ['Method', p.method], ['Reference', p.reference || '-']]);
  y = table(d, y + 6, HEAD, [[inv ? inv.description : `Payment for ${p.invoiceId}`, '', money(p.amount)]]);
  totalBox(d, y, 'Amount received', p.amount);
  footer(d, s);
  return d.build();
}
