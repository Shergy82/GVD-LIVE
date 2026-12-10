// Run: node --test functions/invoiceMail.test.js   (fake database and storage, real PDFs)
const test = require('node:test'), assert = require('node:assert');
const { PDFDocument, StandardFonts } = require('pdf-lib');

const saved = {};
const storagePath = require.resolve('firebase-admin/storage');
require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: { getStorage: () => ({ bucket: () => ({ file: p => ({ save: async buf => { saved[p] = buf; } }) }) }) } };
const { _test } = require('./invoiceMail');

function fakeDb(jobs) {
  const cols = { pdfs: {}, purchase_orders: {}, jobs: Object.fromEntries((jobs || []).map(j => [j.id, j])) };
  const doc = (c, id) => ({
    get: async () => ({ exists: id in cols[c], data: () => cols[c][id] }),
    set: async v => { cols[c][id] = v; }, update: async v => { cols[c][id] = { ...cols[c][id], ...v }; }
  });
  return { cols, collection: c => ({ doc: id => doc(c, id), where: (k, op, v) => ({ get: async () => ({ docs: Object.values(cols[c]).filter(d => d[k] === v).map(d => ({ data: () => d })) }) }),
    get: async () => ({ docs: Object.entries(cols[c]).map(([id, d]) => ({ id, data: () => d })) }) }) };
}
async function pdf(pages) {
  const d = await PDFDocument.create(), f = await d.embedFont(StandardFonts.Helvetica);
  pages.forEach(lines => { const p = d.addPage(); lines.forEach((l, i) => p.drawText(l, { x: 40, y: 780 - i * 18, size: 11, font: f })); });
  return Buffer.from(await d.save());
}
const inv = (merchant, no, net, addr) => [`${merchant} Limited VAT Reg 123 4567 89`, 'INVOICE', String(no), `Delivery to ${addr}`, 'Goods supplied',
  `Total Goods ${net.toFixed(2)}`, `Total VAT ${(net * 0.2).toFixed(2)}`, `Invoice Total ${(net * 1.2).toFixed(2)}`];
const mail = { messageId: 'm1', subject: 'scan', from: 'kate@example.com' };
const ctx = (sites, db) => ({ sites, pos: [], invoices: [] });
const site = (id, address, arch) => ({ id, address, is_archived: !!arch });
const ADDR = 'Far End Cottage Lane End HP14 3XX';

test('a 4-page scan of 4 invoices becomes 4 records with their own PDFs', async () => {
  const db = fakeDb([]);
  const content = await pdf([inv('Travis Perkins', 81234561, 100, '9 Other Rd Town AB1 2CD'), inv('Travis Perkins', 81234562, 50, '9 Other Rd Town AB1 2CD'),
    inv('Travis Perkins', 81234563, 25, '9 Other Rd Town AB1 2CD'), inv('Travis Perkins', 81234564, 10, '9 Other Rd Town AB1 2CD')]);
  const c = ctx([site('5', '9 Other Rd, Town, AB1 2CD')]);
  const res = await _test.importOne({ db, att: { filename: 'scan.pdf', content, size: content.length }, mail, ctx: c });
  assert.match(res, /split into 4/);
  const recs = Object.values(db.cols.pdfs);
  assert.strictEqual(recs.length, 4);
  assert.deepStrictEqual(recs.map(r => r.invoice_net).sort((a, b) => a - b), [10, 25, 50, 100]);
  assert.strictEqual(new Set(recs.map(r => r.po_number)).size, 4);
  for (const r of recs) { const one = await PDFDocument.load(saved[r.storage_path]); assert.strictEqual(one.getPageCount(), 1); assert.ok(r.split_from === 'scan.pdf'); }
});

test('a multi-page single invoice stays one record', async () => {
  const db = fakeDb([]);
  const content = await pdf([['Travis Perkins Limited VAT Reg 1', 'INVOICE', '81234561', 'Page 1 of 2', 'Delivery to 9 Other Rd Town AB1 2CD'], ['Page 2 of 2', 'Total Goods 100.00', 'Total VAT 20.00', 'Invoice Total 120.00']]);
  const res = await _test.importOne({ db, att: { filename: 'one.pdf', content, size: content.length }, mail: { ...mail, messageId: 'm2' }, ctx: ctx([site('5', '9 Other Rd, Town, AB1 2CD')]) });
  assert.match(res, /imported/); assert.strictEqual(Object.keys(db.cols.pdfs).length, 1);
  assert.strictEqual(Object.values(db.cols.pdfs)[0].invoice_net, 100);
});

test('unsure: not split, flagged for review', async () => {
  const db = fakeDb([]);
  const content = await pdf([inv('Travis Perkins', 81234561, 100, '9 Other Rd Town AB1 2CD'), ['Delivery to 9 Other Rd Town AB1 2CD', 'Total Goods 50.00', 'Total VAT 10.00', 'Invoice Total 60.00']]);
  await _test.importOne({ db, att: { filename: 'maybe.pdf', content, size: content.length }, mail: { ...mail, messageId: 'm3' }, ctx: ctx([site('5', '9 Other Rd, Town, AB1 2CD')]) });
  const [r] = Object.values(db.cols.pdfs);
  assert.strictEqual(Object.keys(db.cols.pdfs).length, 1); assert.strictEqual(r.needs_review, true); assert.strictEqual(r.review_reason, 'may contain several invoices'); assert.strictEqual(r.site_id, '');
});

test('two open jobs at the delivery address: left unassigned, "two jobs at this address"', async () => {
  const db = fakeDb([{ id: 'j92', ref: 'GVD-2026-092', liveRef: '92', customer: { address1: 'Far End Cottage', town: 'Lane End', postcode: 'HP14 3XX' } },
    { id: 'j114', ref: 'GVD-2026-114', customer: { address1: 'Far End Cottage', town: 'Lane End', postcode: 'HP14 3XX' } }]);
  const content = await pdf([inv('Travis Perkins', 81234561, 100, ADDR)]);
  const res = await _test.importOne({ db, att: { filename: 'a.pdf', content, size: content.length }, mail: { ...mail, messageId: 'm4' }, ctx: ctx([site('92', 'Far End Cottage, Lane End, HP14 3XX')]) });
  const [r] = Object.values(db.cols.pdfs);
  assert.match(res, /two jobs at this address/); assert.strictEqual(r.site_id, ''); assert.strictEqual(r.needs_review, true);
  assert.strictEqual(Object.keys(db.cols.purchase_orders).length, 0);
});

test('only one job at the address: attached as before', async () => {
  const db = fakeDb([{ id: 'j92', liveRef: '92', customer: { address1: 'Far End Cottage', town: 'Lane End', postcode: 'HP14 3XX' } }]);
  const content = await pdf([inv('Travis Perkins', 81234561, 100, ADDR)]);
  const res = await _test.importOne({ db, att: { filename: 'b.pdf', content, size: content.length }, mail: { ...mail, messageId: 'm5' }, ctx: ctx([site('92', 'Far End Cottage, Lane End, HP14 3XX')]) });
  assert.match(res, /imported to Far End Cottage/); assert.strictEqual(Object.values(db.cols.pdfs)[0].site_id, '92');
});

test('same invoice number from two suppliers: separate PO records, amounts not added together', async () => {
  const db = fakeDb([]), c = ctx([site('5', '9 Other Rd, Town, AB1 2CD')]);
  const A = await pdf([inv('Travis Perkins', 1117174, 100, '9 Other Rd Town AB1 2CD')]), B = await pdf([inv('Wickes', 1117174, 40, '9 Other Rd Town AB1 2CD')]);
  await _test.importOne({ db, att: { filename: 'tp.pdf', content: A, size: A.length }, mail: { ...mail, messageId: 'm6' }, ctx: c });
  await _test.importOne({ db, att: { filename: 'w.pdf', content: B, size: B.length }, mail: { ...mail, messageId: 'm7' }, ctx: c });
  const pos = Object.values(db.cols.purchase_orders);
  assert.strictEqual(pos.length, 2); assert.deepStrictEqual(pos.map(p => p.invoice_value).sort((a, b) => a - b), [40, 100]);
  assert.strictEqual(new Set(pos.map(p => p.po_number)).size, 2);
  assert.ok(Object.values(db.cols.pdfs).every(r => !r.duplicate_of));
});
