// Reads scanned (picture-only) invoice PDFs with Google Cloud Vision, so they import like any other invoice.
// Only used when a PDF has no text of its own. Cost is about 1p a page. Vision reads at most 5 pages per request,
// so a long scan is read in batches, up to MAX_PAGES pages (about 30p) - a safety cap against a huge file.
const MAX_PAGES = 30;
const BATCH = 5;

async function ocrBatch(client, buffer, first) {
  const res = await client.request({
    url: 'https://vision.googleapis.com/v1/files:annotate', method: 'POST',
    data: { requests: [{
      inputConfig: { mimeType: 'application/pdf', content: Buffer.from(buffer).toString('base64') },
      features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
      pages: Array.from({ length: BATCH }, (_, i) => first + i)
    }] }
  });
  const r = res.data.responses && res.data.responses[0];
  if (r && r.error) throw new Error('Vision: ' + (r.error.message || 'failed'));
  return r || {};
}

// Returns { pages: [[line, ...], ...] (one array per page, in order), totalPages, truncated }
async function ocrPages(buffer) {
  const { GoogleAuth } = require('google-auth-library');
  const client = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-vision'] }).getClient();
  const pages = [];
  let total = null;
  for (let first = 1; first <= MAX_PAGES && (total == null || first <= total); first += BATCH) {
    const r = await ocrBatch(client, buffer, first);
    if (r.totalPages) total = r.totalPages;
    (r.responses || []).forEach((p, i) => {
      const n = (p.context && p.context.pageNumber) || (first + i);
      if (n > MAX_PAGES || (total != null && n > total)) return;
      const lines = [];
      String((p.fullTextAnnotation && p.fullTextAnnotation.text) || '').split('\n').forEach(l => { l = l.replace(/\s+/g, ' ').trim(); if (l) lines.push(l); });
      pages[n - 1] = lines;
    });
    if (total == null) break;   // Vision did not say how long the file is: this batch is all we can trust
  }
  for (let i = 0; i < pages.length; i++) if (!pages[i]) pages[i] = [];
  return { pages, totalPages: total == null ? pages.length : total, truncated: total != null && total > MAX_PAGES };
}

async function ocrLines(buffer) {
  const { pages } = await ocrPages(buffer);
  return [].concat(...pages);
}

module.exports = { ocrLines, ocrPages, MAX_PAGES };
