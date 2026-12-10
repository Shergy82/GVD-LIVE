// Reads the invoices Gmail inbox every few minutes and imports PDF invoices automatically.
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const { getFirestore } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const crypto = require('crypto');
const { parseInvoiceText, splitInvoicePages, resolveSiteByAddress, resolveSiteByRef, invPoNumber, merchantsDiffer } = require('./invoiceParser');
const { ocrLines, ocrPages } = require('./invoiceOcr');
const { pdfFromPages } = require('./invoiceSplit');
// imapflow / mailparser / pdfjs are loaded only when the function runs, so deploying stays quick

const GMAIL_USER = defineSecret('GMAIL_USER');
const GMAIL_APP_PASSWORD = defineSecret('GMAIL_APP_PASSWORD');
const BUCKETS = ['gvd-hub.firebasestorage.app'];
const MAX_PER_RUN = 15;

async function extractPages(buffer) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, disableFontFace: true, isEvalSupported: false }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const lines = [];
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const items = content.items.filter(it => it.str && it.str.trim()).map(it => ({ x: it.transform[4], y: it.transform[5], str: it.str }))
      .sort((p, q) => q.y - p.y || p.x - q.x);
    const rows = [];
    items.forEach(it => {
      const row = rows.find(r => Math.abs(r.y - it.y) <= 3);
      if (row) row.items.push(it); else rows.push({ y: it.y, items: [it] });
    });
    rows.sort((p, q) => q.y - p.y).forEach(r => {
      const text = r.items.sort((p, q) => p.x - q.x).map(x => x.str).join(' ').replace(/\s+/g, ' ').trim();
      if (text) lines.push(text);
    });
    pages.push(lines);
  }
  return pages;
}
const extractLines = async buffer => [].concat(...await extractPages(buffer));

async function saveToStorage(path, buffer) {
  let lastErr = null;
  for (const name of BUCKETS) {
    try {
      const file = getStorage().bucket(name).file(path);
      await file.save(buffer, { contentType: 'application/pdf', resumable: false });
      return `gs://${name}`;
    } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

function senderAllowed(from, allowed) {
  if (!allowed || !allowed.length) return true;
  const addr = String(from || '').toLowerCase();
  return allowed.some(a => { a = String(a).trim().toLowerCase(); return a && (a.startsWith('@') ? addr.endsWith(a) : addr === a); });
}

// Heartbeat: the morning brief warns if an automation has stopped or is failing
async function beat(db, id, label, maxAgeMins, error) {
  try { await db.collection('system_health').doc(id).set({label, maxAgeMins, at: new Date().toISOString(), error: error ? String(error).slice(0, 200) : null}); } catch (e) { /* never let monitoring break the job */ }
}

async function recalcPo(db, poNumber, extraRecord) {
  const snap = await db.collection('pdfs').where('po_number', '==', poNumber).get();
  const files = snap.docs.map(d => d.data()).filter(f => f.file_type === 'invoice' && f.id !== extraRecord.id).concat([extraRecord]);
  const sum = k => Math.round(files.reduce((t, f) => t + (parseFloat(f[k]) || 0), 0) * 100) / 100;
  return {
    status: 'Invoiced', invoice_value: sum('invoice_net'), invoice_vat: sum('invoice_vat'), invoice_gross: sum('invoice_gross'),
    invoice_no: files.map(f => f.invoice_no).filter(Boolean).join(', ') || null, invoice_file_id: extraRecord.id, invoiced_at: new Date().toISOString()
  };
}

// Jobs the invoice could belong to, by address: GVD Live jobs that are not archived, plus open Logic jobs (a Logic job that
// is already a live job is counted once, as that job). The Logic jobs are read once per run, and only when needed.
async function addressCandidates(db, ctx) {
  const live = ctx.sites.filter(s => !s.is_archived);
  const liveIds = new Set(live.map(s => String(s.id)));
  if (!ctx.jobs) ctx.jobs = (await db.collection('jobs').get()).docs.map(d => ({ docId: d.id, ...d.data() }));
  const out = live.map(s => ({ address: s.address, siteId: String(s.id) }));
  ctx.jobs.filter(j => !j.archived && !['cancelled', 'refused'].includes(j.status) && !(j.liveRef && liveIds.has(String(j.liveRef))))
    .forEach(j => out.push({ address: [j.customer && j.customer.address1, j.customer && j.customer.town, j.customer && j.customer.postcode].map(x => String(x || '').trim()).filter(Boolean).join(', '), siteId: null, jobId: j.docId }));
  return out;
}

const EMPTY = { net: null, vat: null, gross: null, po: null, invNo: null, merchant: null, date: null, deliverText: '', hasText: false };

async function importOne({ db, att, mail, ctx }) {
  const hash = crypto.createHash('sha1').update(`${mail.messageId || mail.subject}|${att.filename}|${att.size}`).digest('hex').slice(0, 20);
  const fileId = `pdf_mail_${hash}`;
  if ((await db.collection('pdfs').doc(fileId).get()).exists) return 'already imported';

  let pages = [], truncated = false;
  try {
    pages = await extractPages(att.content);
    if ([].concat(...pages).join(' ').length < 40) {   // a scan: no text in the PDF, so read the picture instead
      try {
        const o = await ocrPages(att.content); pages = o.pages; truncated = o.truncated;
        console.log(`${att.filename}: scanned, read with OCR (${pages.length} of ${o.totalPages} pages)`);
      } catch (e) { console.warn('OCR failed', att.filename, e.message); }
    }
  } catch (err) { console.warn('PDF read failed', att.filename, err.message); pages = []; }

  // One scan may hold several invoices: cut it into one PDF per invoice when the pages clearly say so
  let split = { groups: [pages.map((_, i) => i)], reason: '' };
  try { split = splitInvoicePages(pages, ctx.pos); } catch (e) { console.warn('Split check failed', att.filename, e.message); }
  let parts = null;
  if (split.groups.length > 1) {
    try { parts = []; for (const g of split.groups) parts.push(await pdfFromPages(att.content, g)); }
    catch (e) { console.warn('Could not cut', att.filename, e.message); parts = null; split = { groups: [pages.map((_, i) => i)], reason: 'may contain several invoices' }; }
  }
  if (!parts) {
    const note = split.reason || (truncated ? 'only the first pages were read' : '');
    return processInvoice({ db, mail, ctx, fileId, filename: att.filename, content: att.content, lines: [].concat(...pages), reviewNote: note });
  }
  const stem = att.filename.replace(/\.pdf$/i, '');
  const results = [];
  for (let k = 0; k < parts.length; k++) {
    const g = split.groups[k], range = g.length > 1 ? `${g[0] + 1}-${g[g.length - 1] + 1}` : String(g[0] + 1);
    results.push(await processInvoice({ db, mail, ctx, fileId: `${fileId}_p${k + 1}`, filename: `${stem}_pages_${range}.pdf`, content: parts[k],
      lines: [].concat(...g.map(i => pages[i])), reviewNote: truncated && k === parts.length - 1 ? 'only the first pages were read' : '', splitFrom: att.filename, sourcePages: range }));
  }
  return `split into ${parts.length} invoices: ${results.join('; ')}`;
}

async function processInvoice({ db, mail, ctx, fileId, filename, content, lines, reviewNote, splitFrom, sourcePages }) {
  if (splitFrom && (await db.collection('pdfs').doc(fileId).get()).exists) return 'already imported';
  let parsed;
  try { parsed = parseInvoiceText(lines, ctx.pos); }
  catch (err) { console.warn('Invoice read failed', filename, err.message); parsed = EMPTY; }

  const matchedPo = parsed.po ? ctx.pos.find(p => String(p.po_number).toUpperCase() === parsed.po) : null;
  let site = matchedPo ? ctx.sites.find(s => String(s.id) === String(matchedPo.site_id)) : null;
  let ambiguous = false, notInLive = false;
  if (!site && parsed.jobRef) {
    // our own job reference on the invoice (GVD-2026-015, or GVD2026015) is the surest match
    if (!ctx.jobs) ctx.jobs = (await db.collection('jobs').get()).docs.map(d => ({ docId: d.id, ...d.data() }));
    const r = resolveSiteByRef(parsed.jobRef, ctx.sites, ctx.jobs);
    if (r.site) site = r.site; else notInLive = r.notInLive;
  }
  if (!site && !notInLive) {
    // more than one open job at this address (e.g. two jobs at one house): never guess, the person picks in Logic Finance
    const r = resolveSiteByAddress(parsed.deliverText, await addressCandidates(db, ctx));
    ambiguous = r.ambiguous; notInLive = r.notInLive;
    if (r.site) site = ctx.sites.find(s => String(s.id) === String(r.site.siteId)) || null;
  }

  const no = String(parsed.invNo || '').trim().toLowerCase();
  // Same invoice number (from the same supplier), or same net + total (and same date when both have one) - held for review, never silently dropped.
  // The same number from a clearly different supplier is a coincidence or a misread, not a duplicate.
  const sameAmounts = f => parsed.net != null && parsed.gross != null && !f.dup_dismissed
    && Math.abs((parseFloat(f.invoice_net) || 0) - parsed.net) < 0.005 && Math.abs((parseFloat(f.invoice_gross) || 0) - parsed.gross) < 0.005
    && (!parsed.date || !f.invoice_date || f.invoice_date === parsed.date);
  const sameNumber = f => no && String(f.invoice_no || '').trim().toLowerCase() === no && !merchantsDiffer(f.merchant, parsed.merchant);
  const dupOf = ctx.invoices.find(f => sameNumber(f) || sameAmounts(f));
  const duplicate = !!dupOf;
  const priceOk = parsed.net != null && parsed.hasText;
  // Only a clear, checked, non-duplicate invoice goes straight onto a job; everything else waits (amber/red) in the register
  const confident = !!site && priceOk && parsed.totalsAgree && !parsed.netEstimated && !duplicate && !reviewNote;

  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `site_files/${confident ? site.id : 'unassigned'}/${fileId}_${safeName}`;
  const bucket = await saveToStorage(path, content);
  // a PO number already used by another invoice (another supplier, or a misread number) is never shared
  const taken = new Set(ctx.invoices.map(f => f.po_number).concat(ctx.pos.map(p => p.po_number)).filter(Boolean));
  const poNumber = confident && matchedPo && String(matchedPo.site_id) === String(site.id) ? matchedPo.po_number : invPoNumber(parsed.invNo, fileId, taken);
  const reason = duplicate ? 'possible duplicate' : reviewNote ? reviewNote : ambiguous ? 'two jobs at this address' : notInLive ? 'job not in GVD Live yet' : !site ? 'no job found' : !priceOk ? 'price not found' : 'check the amounts';
  const record = {
    id: fileId, site_id: confident ? String(site.id) : '', uploader_id: 'email', uploader_name: 'Email inbox',
    filename, file_type: 'invoice', storage_bucket: bucket, storage_path: path,
    po_number: poNumber, invoice_no: parsed.invNo || '', merchant: parsed.merchant || (matchedPo ? matchedPo.merchant : '') || '', invoice_date: parsed.date || '',
    invoice_net: parsed.net != null ? parsed.net : null, invoice_vat: parsed.vat != null ? parsed.vat : null, invoice_gross: parsed.gross != null ? parsed.gross : null,
    source: 'email', email_from: mail.from, email_subject: mail.subject,
    needs_review: !confident, duplicate_of: dupOf ? dupOf.id : null, review_reason: reason,
    created_at: new Date().toISOString()
  };
  if (splitFrom) { record.split_from = splitFrom; record.source_pages = sourcePages; }
  await db.collection('pdfs').doc(fileId).set(record);
  ctx.invoices.push(record);

  if (confident) {
    const fields = await recalcPo(db, poNumber, record);
    if (matchedPo && poNumber === matchedPo.po_number) {
      await db.collection('purchase_orders').doc(poNumber).update(fields);
    } else {
      const poDoc = {
        po_number: poNumber, seq: null, site_id: String(site.id), site_address: site.address,
        requested_by_id: 'email', requested_by_name: 'Email inbox',
        merchant: record.merchant || 'Unknown merchant', description: `Invoice ${parsed.invNo || ''} (no PO)`.trim(), est_value: null,
        created_at: new Date().toISOString(), ...fields
      };
      await db.collection('purchase_orders').doc(poNumber).set(poDoc);
      ctx.pos.push(poDoc);
    }
    return `imported to ${site.address}`;
  }
  return `imported, needs review (${record.review_reason})`;
}

// Second chance for invoices that landed in the register unassigned ("no job found"): read the stored PDF again with the
// full list of POs as it is now (a PO may have been raised since, or the number may have been written differently) and,
// when a PO is found, put the invoice on that PO's job and cost the PO. Anything doubtful stays flagged for review.
async function rematchUnassigned(db, dryRun) {
  const pdfs = (await db.collection('pdfs').where('file_type', '==', 'invoice').get()).docs.map(d => d.data());
  const todo = pdfs.filter(f => f.needs_review && f.storage_path && !f.site_id && String(f.po_number || '').startsWith('INV-') && !f.dup_dismissed && !f.duplicate_of);
  if (!todo.length) return [];
  const pos = (await db.collection('purchase_orders').get()).docs.map(d => d.data());
  const sites = (await db.collection('sites').get()).docs.map(d => ({ ...d.data(), id: d.data().id != null ? d.data().id : d.id }));
  const done = [];
  for (const f of todo.slice(0, 20)) {
    try {
      const [buf] = await getStorage().bucket(String(f.storage_bucket || BUCKETS[0]).replace('gs://', '')).file(f.storage_path).download();
      let lines = await extractLines(buf);
      if (lines.join(' ').length < 40) { try { lines = await ocrLines(buf); } catch (e) { /* leave as is */ } }
      const parsed = parseInvoiceText(lines, pos);
      const po = parsed.po ? pos.find(p => String(p.po_number).toUpperCase() === parsed.po) : null;
      const site = po ? sites.find(s => String(s.id) === String(po.site_id)) : null;
      if (!po || !site) continue;
      const priceOk = parsed.net != null && parsed.hasText;
      const confident = priceOk && parsed.totalsAgree && !parsed.netEstimated;
      const update = { po_number: po.po_number, site_id: String(site.id), merchant: po.merchant || f.merchant || '' };
      if (parsed.net != null) { update.invoice_net = parsed.net; update.invoice_vat = parsed.vat; update.invoice_gross = parsed.gross; }
      if (parsed.date && !f.invoice_date) update.invoice_date = parsed.date;
      if (confident) { update.needs_review = false; update.review_reason = ''; }
      else update.review_reason = priceOk ? 'check the amounts' : 'price not found';
      if (dryRun) { done.push(`${f.filename} -> ${po.po_number} net ${parsed.net} ${confident ? 'confident' : 'needs check'}`); continue; }
      await db.collection('pdfs').doc(f.id).update(update);
      if (confident) {
        const fields = await recalcPo(db, po.po_number, { ...f, ...update });
        await db.collection('purchase_orders').doc(po.po_number).update(fields);
      }
      done.push(`${f.filename} -> ${po.po_number}${confident ? '' : ' (still needs a check)'}`);
    } catch (err) { console.warn('Re-match failed', f.filename, err.message); }
  }
  return done;
}

exports.rematchUnassignedInvoices = onSchedule({
  region: 'europe-west2',
  schedule: 'every 15 minutes', timeZone: 'Europe/London', memory: '1GiB', timeoutSeconds: 300
}, async () => {
  const db = getFirestore();
  try { const done = await rematchUnassigned(db); done.forEach(d => console.log('Re-matched', d)); await beat(db, 'rematchUnassignedInvoices', 'Invoice re-matching', 60, null); }
  catch (e) { await beat(db, 'rematchUnassignedInvoices', 'Invoice re-matching', 60, e.message); throw e; }
});
exports.rematchUnassigned = rematchUnassigned;
exports._test = { importOne };

exports.importInvoiceEmails = onSchedule({
  region: 'europe-west2',
  schedule: 'every 5 minutes', timeZone: 'Europe/London', memory: '1GiB', timeoutSeconds: 300,
  secrets: [GMAIL_USER, GMAIL_APP_PASSWORD]
}, async () => {
  const db = getFirestore();
  const { ImapFlow } = require('imapflow');
  await beat(db, 'importInvoiceEmails', 'Invoice email import (Gmail inbox)', 30, null);
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true, logger: false,
    // fail fast if Gmail stalls (one run hung until the platform cut it off): the next run, 5 minutes later, simply tries again
    connectionTimeout: 30000, greetingTimeout: 30000, socketTimeout: 90000,
    auth: { user: GMAIL_USER.value().trim(), pass: GMAIL_APP_PASSWORD.value().replace(/\s+/g, '') }
  });
  client.on('error', err => console.warn('Invoice inbox connection problem:', err.message));
  try { await client.connect(); } catch (e) { await beat(db, 'importInvoiceEmails', 'Invoice email import (Gmail inbox)', 30, 'cannot connect to Gmail: ' + e.message); throw e; }
  const lock = await client.getMailboxLock('INBOX');
  try {
    const uids = (await client.search({ seen: false }, { uid: true })) || [];
    if (!uids.length) return;
    const cfg = (await db.collection('settings').doc('invoice_email').get()).data() || {};
    const ctx = {
      sites: (await db.collection('sites').get()).docs.map(d => ({ ...d.data(), id: d.data().id != null ? d.data().id : d.id })),
      pos: (await db.collection('purchase_orders').get()).docs.map(d => d.data()),
      invoices: (await db.collection('pdfs').where('file_type', '==', 'invoice').get()).docs.map(d => d.data())
    };
    for (const uid of uids.slice(0, MAX_PER_RUN)) {
      try {
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        const parsed = await simpleParser(msg.source);
        const mail = { messageId: parsed.messageId, subject: parsed.subject || '', from: (parsed.from && parsed.from.value[0] && parsed.from.value[0].address) || '' };
        if (!senderAllowed(mail.from, cfg.allowed_senders)) {
          console.log(`Ignored email from ${mail.from} (not on the allowed list)`);
        } else {
          const pdfs = (parsed.attachments || []).filter(a => /\.pdf$/i.test(a.filename || '') || a.contentType === 'application/pdf');
          for (const a of pdfs) {
            const att = { filename: a.filename || 'invoice.pdf', content: a.content, size: a.size };
            console.log(`${att.filename} from ${mail.from}: ${await importOne({ db, att, mail, ctx })}`);
          }
          if (!pdfs.length) console.log(`Email "${mail.subject}" from ${mail.from} had no PDF attached`);
        }
        await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      } catch (err) {
        console.error(`Email ${uid} failed:`, err.message); // left unread so it is retried next time
      }
    }
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
});
