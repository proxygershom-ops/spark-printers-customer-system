// Minimal dependency-free PDF writer (A4, Helvetica / Helvetica-Bold, Latin-1 text).
const W = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];

export const clean = (s) => String(s ?? '').replace(/[\r\t]/g, ' ').replace(/[^\n\x20-\x7e\xa0-\xff]/g, (c) => ({ '\u2013': '-', '\u2014': '-', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2026': '...' }[c] || '?'));
export function textWidth(s, size, bold = false) {
  let w = 0;
  for (const ch of clean(s)) { const c = ch.charCodeAt(0); w += c >= 32 && c <= 126 ? W[c - 32] : 556; }
  return (w / 1000) * size * (bold ? 1.06 : 1);
}
export function wrap(s, maxW, size, bold = false) {
  const out = [];
  for (const para of clean(s).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      let w = word;
      while (textWidth(w, size, bold) > maxW && w.length > 1) { // hard-split very long tokens
        let n = w.length; while (n > 1 && textWidth(w.slice(0, n), size, bold) > maxW) n--;
        if (line) { out.push(line); line = ''; }
        out.push(w.slice(0, n)); w = w.slice(n);
      }
      const t = line ? line + ' ' + w : w;
      if (textWidth(t, size, bold) <= maxW) line = t; else { if (line) out.push(line); line = w; }
    }
    out.push(line);
  }
  return out;
}
const esc = (s) => clean(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const col = (hex) => [0, 2, 4].map((i) => (parseInt(hex.slice(1 + i, 3 + i), 16) / 255).toFixed(3)).join(' ');

export class Pdf {
  constructor() { this.pages = []; this.newPage(); }
  newPage() { this.ops = []; this.pages.push(this.ops); }
  // y measured from the TOP of the page (A4 = 595 x 842 pt)
  rect(x, y, w, h, fill) { this.ops.push(`${col(fill)} rg ${x} ${842 - y - h} ${w} ${h} re f`); }
  line(x1, y1, x2, y2, stroke = '#d0d5dd', width = 0.8) { this.ops.push(`${col(stroke)} RG ${width} w ${x1} ${842 - y1} m ${x2} ${842 - y2} l S`); }
  text(s, x, y, { size = 10, bold = false, color = '#172033', align = 'left' } = {}) {
    const w = textWidth(s, size, bold);
    const px = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${col(color)} rg ${px.toFixed(2)} ${(842 - y - size).toFixed(2)} Td (${esc(s)}) Tj ET`);
  }
  build() {
    const objs = [];
    const add = (s) => { objs.push(s); return objs.length; };
    add('<< /Type /Catalog /Pages 2 0 R >>');
    add(''); // pages placeholder (obj 2)
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids = [];
    for (const ops of this.pages) {
      const body = ops.join('\n');
      const c = add(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
      const p = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`);
      kids.push(`${p} 0 R`);
    }
    objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
    let out = '%PDF-1.4\n'; const offs = [];
    objs.forEach((o, i) => { offs.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = Buffer.byteLength(out, 'latin1');
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    return Buffer.from(out, 'latin1');
  }
}
