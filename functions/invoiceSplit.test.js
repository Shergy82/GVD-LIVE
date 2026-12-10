// Run: node --test functions/invoiceSplit.test.js
const test = require('node:test'), assert = require('node:assert');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const { splitInvoicePages, resolveSiteByAddress, invPoNumber, merchantsDiffer, parseInvoiceText, MULTI_REASON } = require('./invoiceParser');
const { pdfFromPages } = require('./invoiceSplit');

// A sample invoice page: Travis Perkins style (number on the line after the INVOICE heading)
const tp = (no, net, page) => [
  'Travis Perkins Trading Company Limited VAT Reg 123 4567 89', 'INVOICE', String(no), page ? `Page ${page}` : '', 'Delivery to Far End Cottage Lane End HP14 3XX',
  'Pipe 15mm x 10', `Total Goods ${net.toFixed(2)}`, `Total VAT ${(net * 0.2).toFixed(2)}`, `Invoice Total ${(net * 1.2).toFixed(2)}`
].filter(Boolean);
// a continuation page of a long invoice: items only, no number of its own
const cont = (page, of) => [`Page ${page} of ${of}`, 'Copper elbow 15mm x 20 12.50', 'Solder 3.20'];
const total = (net) => [`Total Goods ${net.toFixed(2)}`, `Total VAT ${(net * 0.2).toFixed(2)}`, `Invoice Total ${(net * 1.2).toFixed(2)}`];

test('four different invoices on four pages are split', () => {
  const r = splitInvoicePages([tp(81234561, 100), tp(81234562, 50), tp(81234563, 25), tp(81234564, 10)]);
  assert.deepStrictEqual(r.groups, [[0], [1], [2], [3]]); assert.strictEqual(r.uncertain, false);
});
test('one invoice over several pages stays whole (continuation pages, page x of y)', () => {
  const pages = [['Travis Perkins Trading Company Limited VAT Reg 123', 'INVOICE', '81234561', 'Page 1 of 3', 'Pipe 5.00'], cont(2, 3), [...cont(3, 3), ...total(100)]];
  const r = splitInvoicePages(pages);
  assert.deepStrictEqual(r.groups, [[0, 1, 2]]); assert.strictEqual(r.uncertain, false);
});
test('a two-page invoice followed by a one-page invoice gives two records', () => {
  const p1 = ['Travis Perkins Trading Company Limited VAT Reg 1', 'INVOICE', '81234561', 'Page 1 of 2', 'Pipe 5.00'];
  const p2 = [...cont(2, 2), ...total(100)];
  const r = splitInvoicePages([p1, p2, tp(81234562, 40)]);
  assert.deepStrictEqual(r.groups, [[0, 1], [2]]);
});
test('a single page is never split', () => assert.deepStrictEqual(splitInvoicePages([tp(1234567, 10)]).groups, [[0]]));
test('a page with no number and no marker but its own full totals after a complete invoice: do not split, flag', () => {
  const r = splitInvoicePages([tp(81234561, 100), ['Delivery to Far End Cottage', 'Pipe 5.00', ...total(50)]]);
  assert.deepStrictEqual(r.groups, [[0, 1]]); assert.strictEqual(r.uncertain, true); assert.strictEqual(r.reason, MULTI_REASON);
});
test('numbers one character apart (OCR misread) are not two invoices: whole file, flagged', () => {
  const r = splitInvoicePages([tp(81234561, 100), tp(81234561, 100).map(l => l === '81234561' ? '8123456l' : l)]);
  assert.deepStrictEqual(r.groups, [[0, 1]]); assert.strictEqual(r.uncertain, true);
});
test('if a piece would have no total, do not split: flag', () => {
  const r = splitInvoicePages([tp(81234561, 100), ['INVOICE', '81234562', 'Pipe 5.00']]);
  assert.deepStrictEqual(r.groups, [[0, 1]]); assert.strictEqual(r.uncertain, true);
});
test('consecutive numbers with the same total on both pages are not trusted: whole file, flagged', () => {
  const r = splitInvoicePages([tp(81234561, 100), tp(81234562, 100)]);
  assert.deepStrictEqual(r.groups, [[0, 1]]); assert.strictEqual(r.uncertain, true);
});
test('each split piece is cost-checked on its own', () => {
  const r = splitInvoicePages([tp(81234561, 100), tp(81234562, 50)]);
  const a = parseInvoiceText(r.groups[0].flatMap(i => [tp(81234561, 100), tp(81234562, 50)][i]));
  assert.strictEqual(a.net, 100); assert.strictEqual(a.gross, 120); assert.strictEqual(a.totalsAgree, true);
});

// ---- the job at an address ----
const far = { address: 'Far End Cottage, Lane End, HP14 3XX' };
test('two open jobs at the same address: not auto-picked', () => {
  const r = resolveSiteByAddress('Delivery to Far End Cottage Lane End HP14 3XX', [{ ...far, siteId: '92' }, { ...far, siteId: null, jobId: 'j114' }, { address: '1 Other Road, Town, AB1 2CD', siteId: '5' }]);
  assert.strictEqual(r.site, null); assert.strictEqual(r.ambiguous, true);
});
test('one job at the address: picked', () => {
  const r = resolveSiteByAddress('Delivery to Far End Cottage Lane End HP14 3XX', [{ ...far, siteId: '92' }, { address: '1 Other Road, Town, AB1 2CD', siteId: '5' }]);
  assert.strictEqual(r.site.siteId, '92'); assert.strictEqual(r.ambiguous, false);
});
test('only match is a Logic job not yet in Live: left unassigned, not ambiguous', () => {
  const r = resolveSiteByAddress('Far End Cottage Lane End HP14 3XX', [{ ...far, siteId: null, jobId: 'j114' }]);
  assert.strictEqual(r.site, null); assert.strictEqual(r.ambiguous, false); assert.strictEqual(r.notInLive, true);
});
test('no match', () => assert.deepStrictEqual(resolveSiteByAddress('Somewhere Else Entirely', [{ ...far, siteId: '92' }]), { site: null, ambiguous: false, notInLive: false }));

// ---- shared invoice number ----
test('PO number from the invoice number is used when free', () => assert.strictEqual(invPoNumber('1117174', 'pdf_mail_abc123', new Set()), 'INV-1117174'));
test('a number already taken by another invoice gets its own PO', () => {
  const second = invPoNumber('1117174', 'pdf_mail_def456', new Set(['INV-1117174']));
  assert.notStrictEqual(second, 'INV-1117174'); assert.match(second, /^INV-1117174-/);
});
test('no number: PO comes from the file id', () => assert.strictEqual(invPoNumber('', 'pdf_mail_abc', new Set()), 'INV-pdfmailabc'));
test('different suppliers are told apart', () => {
  assert.strictEqual(merchantsDiffer('Travis Perkins Trading Company Limited', 'Howdens Joinery Ltd'), true);
  assert.strictEqual(merchantsDiffer('Travis Perkins Ltd', 'Travis Perkins Trading Company Limited'), false);
  assert.strictEqual(merchantsDiffer('', 'Howdens'), false);
});

// ---- cutting the PDF ----
test('pdfFromPages makes a PDF of just the chosen pages', async () => {
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 4; i++) doc.addPage().drawText(`PAGE-${i}`, { x: 50, y: 700, size: 20, font });
  const src = Buffer.from(await doc.save());
  const out = await pdfFromPages(src, [1, 2]);
  const re = await PDFDocument.load(out);
  assert.strictEqual(re.getPageCount(), 2);
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const d = await pdfjs.getDocument({ data: new Uint8Array(out), useSystemFonts: true }).promise;
  const txt = [];
  for (let i = 1; i <= d.numPages; i++) txt.push((await (await d.getPage(i)).getTextContent()).items.map(x => x.str).join(''));
  assert.deepStrictEqual(txt, ['PAGE-2', 'PAGE-3']);
});

const { findJobRef, resolveSiteByRef } = require('./invoiceParser');
test('job reference is found with or without dashes', () => {
  assert.strictEqual(findJobRef('REFERENCE GVD2026015'), 'GVD-2026-015');
  assert.strictEqual(findJobRef('Ref: GVD-2026-015'), 'GVD-2026-015');
  assert.strictEqual(findJobRef('GVD 2026 015'), 'GVD-2026-015');
  assert.strictEqual(findJobRef('GVDCON account'), null);
});
test('job reference picks the exact job, even when two jobs share an address', () => {
  const sites = [{ id: '92', logic_ref: 'GVD-2026-092' }, { id: '5', logic_ref: 'GVD-2026-015' }];
  assert.strictEqual(resolveSiteByRef('GVD-2026-015', sites, []).site.id, '5');
  assert.deepStrictEqual(resolveSiteByRef('GVD-2026-114', sites, [{ ref: 'GVD-2026-114', status: 'wip' }]), { site: null, notInLive: true });
  assert.deepStrictEqual(resolveSiteByRef('GVD-2026-999', sites, []), { site: null, notInLive: false });
});
