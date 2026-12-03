/* Left behind in the old gvd-live project after GVD Live moved into the Hub project.
   Hosting can only send /files/** to a function in its own project, so this one function sends the request on to the real siteFile. */
const { onRequest } = require('firebase-functions/v2/https');
const TARGET = 'https://europe-west2-gvd-hub.cloudfunctions.net/siteFile';

exports.siteFile = onRequest({ region: 'us-central1' }, (req, res) => {
  const id = (req.path || '').split('/').filter(Boolean).pop() || '';
  if (!id) return res.status(400).send('Missing file id');
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(302, TARGET + '/' + encodeURIComponent(decodeURIComponent(id)) + qs);
});

/* The public customer-reviews page (/r/<token>): fetched from the real function and returned here, so the link stays on the gvd-live address. */
exports.feedbackPublic = onRequest({ region: 'us-central1', invoker: 'public' }, async (req, res) => {
  const token = (req.path || '').split('/').filter(Boolean).pop() || '';
  try {
    const r = await fetch('https://europe-west2-gvd-hub.cloudfunctions.net/feedbackPublic/' + encodeURIComponent(decodeURIComponent(token)));
    res.status(r.status).set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'private, max-age=60').send(await r.text());
  } catch (e) { res.status(502).send('Something went wrong'); }
});

/* The per-property review page (/review/<token>), fetched from the real function so the link stays on the gvd-live address. */
exports.reviewPage = onRequest({ region: 'us-central1', invoker: 'public' }, async (req, res) => {
  const token = (req.path || '').split('/').filter(Boolean).pop() || '';
  try {
    const r = await fetch('https://europe-west2-gvd-hub.cloudfunctions.net/reviewPage/' + encodeURIComponent(decodeURIComponent(token)));
    res.status(r.status).set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'private, max-age=60').send(await r.text());
  } catch (e) { res.status(502).send('Something went wrong'); }
});
