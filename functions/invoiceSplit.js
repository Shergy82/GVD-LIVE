// Cuts chosen pages out of a PDF into a new, smaller PDF (used when one scan holds several invoices).
const { PDFDocument } = require('pdf-lib');

// pageIndexes are zero-based, in the order they should appear. Returns a Buffer.
async function pdfFromPages(buffer, pageIndexes) {
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, pageIndexes);
  copied.forEach(p => out.addPage(p));
  return Buffer.from(await out.save());
}

module.exports = { pdfFromPages };
