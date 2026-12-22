// Invoice text parser - server copy of the logic in public/app.js (parseInvoiceText / matchSiteByAddress)
const r2 = n => Math.round(n * 100) / 100;


// Find the PO number even when the merchant's system has dropped the dashes or spaces (PO99800009 -> PO-99800-009),
// and recognise any PO we already hold wherever it appears, ignoring punctuation.
function findPoNumber(text, knownPos) {
  const squash = t => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const hay = squash(text);
  const known = (knownPos || []).map(p => String(p.po_number || p).toUpperCase()).filter(p => /^PO-\d+-\d+$/.test(p));
  const hit = known.find(p => hay.includes(squash(p)));
  if (hit) return hit;
  const m = String(text).match(/\bPO[\s\-–_.]*(\d{4,6})[\s\-–_.]*(\d{3,4})\b/i);
  return m ? `PO-${m[1]}-${m[2]}` : null;
}

// Invoice date: suppliers label it many ways (Invoice/Tax Date, Taxpoint Date, Issue date, or just "Date :") and write it as 10/11/26, 10/11/2026 or 10 Nov 2026.
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DATE_RX = '(\\d{1,2})[\\/.\\-](\\d{1,2})[\\/.\\-](\\d{4}|\\d{2})|(\\d{1,2})(?:st|nd|rd|th)?\\s+([A-Za-z]{3,9})\\.?,?\\s+(\\d{4})';
function isoFromMatch(m, o) {   // o = index of the first group of the date inside the match
  let d, mo, y;
  if (m[o] !== undefined) { d = +m[o]; mo = +m[o + 1]; y = +m[o + 2]; if (String(m[o + 2]).length === 2) y += 2000; }
  else { d = +m[o + 3]; mo = MONTHS[String(m[o + 4]).slice(0, 3).toLowerCase()]; y = +m[o + 5]; }
  if (!mo || mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2015 || y > 2040) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function findInvoiceDate(text) {
  const t = String(text || '');
  const labelled = [
    'invoice\\s*\\/?\\s*tax\\s*(?:point\\s*)?date', 'invoice\\s*date', 'date\\s*of\\s*invoice', 'tax\\s*point\\s*date', 'taxpoint\\s*date', 'tax\\s*point', 'taxpoint',
    'issue\\s*date', 'date\\s*of\\s*issue', 'date\\s*issued', 'tax\\s*date'
  ];
  for (const lab of labelled) {
    const m = new RegExp(lab + '[^0-9A-Za-z\\n]{0,15}(?:' + DATE_RX + ')', 'i').exec(t);
    const iso = m && isoFromMatch(m, 1);
    if (iso) return iso;
  }
  // a bare "Date :" (but never delivery / due / order / payment dates)
  const bare = new RegExp('(?<!delivery |due |order |payment |despatch |dispatch |expiry |print |tax )\\bdate\\s*[:\\-]\\s*(?:' + DATE_RX + ')', 'i').exec(t);
  return bare ? isoFromMatch(bare, 1) : null;
}

// Invoice number. PDF text sometimes splits a number ("SW -51756"), and some suppliers (City Plumbing) print it straight after the word INVOICE with no label.
function findInvoiceNumber(text) {
  const t = String(text || '').replace(/\b([A-Z]{1,6})\s+-\s*(\d{3,})/g, '$1-$2');
  const labelled = ((t.match(/invoice\s*(?:no|number|#)\.?\s*:?\s*(?:[A-Za-z]{2,10}\s+){0,2}?((?=[A-Z0-9\/\-]*\d)[A-Z0-9][A-Z0-9\/\-]{2,})/i)) || [])[1];
  if (labelled) return labelled;
  // labels on one line, values on the next (SWIP): "Invoice number Reference" then "£1,882.21 23 Oct 2026 23 Oct 2026 SW-51756 B 78 2 AX"
  const ls = t.split('\n');
  for (let i = 0; i < ls.length - 1; i++) {
    if (/invoice\s*(?:no|number|#)/i.test(ls[i])) { const m = ls[i + 1].match(/\b([A-Z]{1,6}-\d{3,})\b/); if (m) return m[1]; }
  }
  const bare = (t.match(/(?:^|\n)\s*INVOICE\s+(\d{3,5})\s?([A-Z]{2,4}\d{2,5})\b/) || t.match(/\bINVOICE\s+(\d{3,5})\s?([A-Z]{2,4}\d{2,5})\s+INVOICE\s*\/\s*TAX/i));
  return bare ? bare[1] + bare[2] : null;
}

function parseInvoiceText(lines, knownPos) {
  const money = /(?:£\s*)?(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})\b/g;
  const amountsIn = line => [...line.matchAll(money)].map(m => parseFloat(m[1].replace(/,/g, '')));
  // A label's amount is on its own line, or - when the figures are laid out below the labels - on the next line or two
  const amountFor = idx => {
    for (let k = 0; k <= 2 && idx + k < lines.length; k++) {
      const found = amountsIn(lines[idx + k]);
      if (found.length) return found[found.length - 1];
    }
    return null;
  };
  // Last match wins: on multi-page invoices the real totals are at the end, earlier pages only carry page sub-totals
  const findAmount = patterns => {
    for (const pat of patterns) {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (pat.test(lines[i])) {
          const v = amountFor(i);
          if (v != null) return v;
        }
      }
    }
    return null;
  };

  let net = findAmount([/total goods/i, /total\s*(ex|excl)/i, /sub\s*-?\s*total/i, /net\s*(total|amount|value)/i, /goods\s*(value|total)?\s*:/i, /nett?\s*goods/i, /goods\s*total/i]);
  let vat = findAmount([/total vat/i, /vat\s*(total|amount)/i, /^vat\s*:/i]);
  let gross = findAmount([/inv(oice)?\s*total/i, /total\s*(inc|incl)/i, /amount due/i, /balance due/i, /total due/i, /grand total/i, /^total\s*:?\s*£/i]);
  let netEstimated = false;
  const agrees = () => net != null && vat != null && gross != null && Math.abs(net + vat - gross) < 0.02;

  // When the labelled figures do not add up, look for the net + VAT = total set among all the amounts,
  // working back from the end of the invoice
  if (!agrees()) {
    const all = [];
    lines.forEach(l => amountsIn(l).forEach(a => all.push(a)));
    const tail = all.slice(-60).reverse();
    const rates = [0.2, 0.05, 0];
    const candidates = gross != null ? [gross, ...tail] : tail;
    outer: for (const g of candidates) {
      for (const n of tail) {
        if (n >= g || n <= 0) continue;
        const v = r2(g - n);
        if (rates.some(r => Math.abs(n * r - v) <= 0.03) && (v === 0 || tail.some(t => Math.abs(t - v) < 0.005))) {
          net = n; vat = v; gross = g; netEstimated = false; break outer;
        }
      }
    }
  }
  if (net == null && gross != null && vat != null) net = r2(gross - vat);
  if (net == null && gross != null) {
    const rateLine = lines.find(l => /rate\s*%\s*:/i.test(l));
    const rate = rateLine ? parseFloat((rateLine.match(/(\d+(?:\.\d+)?)\s*$/) || [])[1]) : 20;
    net = r2(gross / (1 + (rate || 20) / 100));
    netEstimated = true;
  }
  // VAT must be the difference between the total and the net price - never a repeat of the net figure
  if (gross != null && net != null && !agrees()) {
    if (net >= gross || Math.abs(net - (vat == null ? NaN : vat)) < 0.005) {
      const derived = r2(gross / 1.2);
      if (Math.abs(derived - net) > 0.02) netEstimated = true; // the labelled net already fits the total at 20% VAT, so it is not a guess
      net = derived;
    }
    vat = r2(gross - net);
  }
  if (vat == null && net != null && gross != null) vat = r2(gross - net);
  const totalsAgree = agrees();

  const text = lines.join('\n');
  const po = findPoNumber(text, knownPos);
  // standalone invoice number: the line after a heading that ends in the word INVOICE (e.g. Travis Perkins)
  const standaloneNo = ((text.match(/\bINVOICE\s*\n\s*(\d{6,12})\s*(?:\n|$)/)) || [])[1] || null;
  const invNo = findInvoiceNumber(text);
  const dateMatch = text.match(/invoice\s*(?:\/\s*tax\s*)?date[^0-9\n]*(\d{2})\/(\d{2})\/(\d{4})/i);
  const altDate = text.match(/date\s*\/?\s*(?:tax\s*point)?\s*:?\s*(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})/i);
  const MON = {jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
  const altIso = altDate && MON[altDate[2].toLowerCase()] ? `${altDate[3]}-${String(MON[altDate[2].toLowerCase()]).padStart(2, '0')}-${altDate[1].padStart(2, '0')}` : null;
  const date = dateMatch ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : (altIso || findInvoiceDate(text));
  // supplier name: the company named beside its VAT number, else the bank 'Account Name' with the bank details cut off
  let merchant = ((text.match(/^\s*([A-Z][A-Za-z&' .-]+?(?:Ltd|Limited|LLP|PLC))\s+VAT\s*Reg/im)) || [])[1] || null;
  if (!merchant) merchant = ((text.match(/Account Name:\s*(.+?)\s*\.?\s*$/im)) || [])[1] || null;
  if (merchant) merchant = merchant.replace(/\s+(Sort\s*Code|Account\b|Bank\b|Invoice\b|Tax\s*Date|VAT\b|Registered)\b.*$/i, '').trim() || null;
  if (!merchant) merchant = ((text.match(/([A-Z][A-Za-z&' ]+(?:Limited|Ltd|LLP|PLC))\.?\s*Registered/)) || [])[1] || null;
  if (merchant) merchant = merchant.replace(/[\s.,;:|-]*\bINV(?:OICE)?\s*TOTAL\b.*$/i, '').trim() || null;

  // Delivery block text used for matching the job by address
  const deliverIdx = lines.findIndex(l => /deliver(y)?\s*to/i.test(l));
  const deliverText = deliverIdx >= 0 ? lines.slice(deliverIdx, deliverIdx + 8).join(' ') : text;

  return { net, vat, gross, netEstimated, totalsAgree, jobRef: findJobRef(text), po: po ? po.toUpperCase() : null, invNo: invNo || standaloneNo, date, merchant, deliverText, hasText: text.length > 40 };
}

// Our own job reference (GVD-2026-015), even when the supplier's system has dropped the dashes (GVD2026015) or added spaces
function findJobRef(text) {
  const m = String(text || '').match(/\bGVD[\s\-–_.]*(20\d{2})[\s\-–_.]*(\d{3,4})\b/i);
  return m ? `GVD-${m[1]}-${m[2].padStart(3, '0')}` : null;
}
const normRef = r => String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Match that reference to a job: a Live site first, else an open Logic job that is not in Live yet. Only an exact reference counts.
function resolveSiteByRef(ref, sites, jobs) {
  const n = normRef(ref);
  if (!n) return { site: null, notInLive: false };
  const site = (sites || []).find(s => !s.is_archived && normRef(s.logic_ref) === n);
  if (site) return { site, notInLive: false };
  const job = (jobs || []).find(j => normRef(j.ref) === n && !j.archived && !['cancelled', 'refused'].includes(j.status));
  if (!job) return { site: null, notInLive: false };
  const live = job.liveRef && (sites || []).find(s => String(s.id) === String(job.liveRef) && !s.is_archived);
  return live ? { site: live, notInLive: false } : { site: null, notInLive: true };
}

function matchSiteByAddress(text, sites) {
  const hay = ' ' + text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ') + ' ';
  let best = null;
  sites.forEach(site => {
    const tokens = Array.from(new Set(String(site.address || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(t => t.length > 1)));
    if (tokens.length < 3) return;
    const hit = tokens.filter(t => hay.includes(' ' + t + ' ')).length;
    const score = hit / tokens.length;
    if (score >= 0.7 && (!best || score > best.score)) best = { site, score };
  });
  return best ? best.site : null;
}


// ---------- Several invoices scanned into one PDF ----------
// Each page is looked at on its own: a page with an invoice number different from the one before starts a new invoice;
// pages with no number of their own, or "page 2 of 3", carry on the previous invoice. Anything doubtful is NOT split.
const MULTI_REASON = 'may contain several invoices';
const normNo = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function pageInvoiceNumber(text) {
  return findInvoiceNumber(text) || ((String(text).match(/\bINVOICE\s*\n\s*(\d{6,12})\s*(?:\n|$)/)) || [])[1] || null;
}
function pageMarker(text) {
  const m = String(text).match(/\bpage\s*:?\s*(\d{1,3})\s*(?:of|\/)\s*(\d{1,3})\b/i);
  return m ? { k: +m[1], n: +m[2] } : null;
}
// numbers one character apart are probably one number read twice (OCR), not two invoices
function nearlySame(a, b) {   // within one character (substitution, insertion or deletion)
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}

// pages = array of line arrays (one per PDF page). Returns { groups: [[pageIndex,...],...], uncertain: bool, reason }
function splitInvoicePages(pages, knownPos) {
  const all = pages.map((_, i) => i);
  if (!pages || pages.length < 2) return { groups: [all], uncertain: false, reason: '' };
  const info = pages.map(lines => {
    const text = lines.join('\n');
    return { lines, text, no: normNo(pageInvoiceNumber(text)) || null, marker: pageMarker(text) };
  });
  const parseGroup = g => parseInvoiceText([].concat(...g.map(i => pages[i])), knownPos);
  const complete = g => { const p = parseGroup(g); return p.gross != null && p.totalsAgree; };
  let groups = [[0]], cur = info[0].no, uncertain = false;
  for (let i = 1; i < info.length; i++) {
    const p = info[i], g = groups[groups.length - 1];
    if (p.marker && p.marker.k > 1) { g.push(i); continue; }        // "page 2 of 3": carries on
    if (p.marker && p.marker.k === 1) { groups.push([i]); cur = p.no; continue; }   // "page 1 of n": a new invoice
    if (!p.no) {                                                      // nothing of its own: carries on, unless it looks like a whole invoice
      if (complete(g) && complete([i])) uncertain = true;
      g.push(i); continue;
    }
    if (!cur) { if (complete(g)) uncertain = true; else cur = p.no; g.push(i); continue; }
    if (p.no === cur) { g.push(i); continue; }
    if (nearlySame(p.no, cur)) {   // consecutive invoice numbers differ by a digit too: only separate when each has its own, different, complete totals
      const a = parseGroup(g), b = parseGroup([i]);
      if (complete(g) && complete([i]) && Math.abs(a.gross - b.gross) > 0.005) { groups.push([i]); cur = p.no; } else { uncertain = true; g.push(i); }
      continue;
    }
    groups.push([i]); cur = p.no;
  }
  if (groups.length > 1 && !groups.every(g => parseGroup(g).gross != null)) { groups = [all]; uncertain = true; }   // a piece with no total: not sure
  if (groups.length > 1 && uncertain) { groups = [all]; }   // unsure anywhere in the file: keep it whole and flag it
  return { groups, uncertain, reason: uncertain ? MULTI_REASON : '' };
}

// ---------- Which job? ----------
// candidates: [{ address, siteId|null, jobId|null }] - GVD Live jobs that are not archived, plus open Logic jobs (a job already in Live is listed once, as its site)
// Returns { site: <candidate|null>, ambiguous: bool, notInLive: bool }. Two or more at the same address: never picked automatically.
function resolveSiteByAddress(text, candidates) {
  const hay = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ') + ' ';
  const scored = [];
  (candidates || []).forEach(c => {
    const tokens = Array.from(new Set(String(c.address || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(t => t.length > 1)));
    if (tokens.length < 3) return;
    const score = tokens.filter(t => hay.includes(' ' + t + ' ')).length / tokens.length;
    if (score >= 0.7) scored.push({ c, score });
  });
  if (!scored.length) return { site: null, ambiguous: false, notInLive: false };
  scored.sort((a, b) => b.score - a.score);
  const top = scored.filter(s => s.score >= scored[0].score - 0.1);
  if (top.length > 1) return { site: null, ambiguous: true, notInLive: false };
  const c = top[0].c;
  return c.siteId ? { site: c, ambiguous: false, notInLive: false } : { site: null, ambiguous: false, notInLive: true };
}

// ---------- Purchase order number for an invoice with no PO ----------
// INV-<invoice number>, but a number already used by another invoice (a different supplier, or a misread) gets its own PO,
// so unrelated invoices never add together on one record.
const cleanMerchant = m => String(m || '').toLowerCase().replace(/\b(limited|ltd|plc|llp|uk)\b/g, '').replace(/[^a-z0-9]/g, '');
function merchantsDiffer(a, b) {
  const x = cleanMerchant(a), y = cleanMerchant(b);
  return !!x && !!y && !x.includes(y) && !y.includes(x);
}
function invPoNumber(invNo, fileId, takenPoNumbers) {
  const clean = String(invNo || '').replace(/[^A-Za-z0-9]/g, '');
  if (!clean) return `INV-${String(fileId).replace(/[^A-Za-z0-9]/g, '')}`;
  const base = `INV-${clean}`;
  if (!takenPoNumbers.has(base)) return base;
  return `${base}-${String(fileId).replace(/[^A-Za-z0-9]/g, '').slice(-6)}`;
}

module.exports = { parseInvoiceText, matchSiteByAddress, findInvoiceDate, findInvoiceNumber, splitInvoicePages, resolveSiteByAddress, findJobRef, resolveSiteByRef, invPoNumber, merchantsDiffer, pageInvoiceNumber, MULTI_REASON };
