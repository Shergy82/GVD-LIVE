const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onRequest } = require('firebase-functions/v2/https');
const { getStorage } = require('firebase-admin/storage');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const webpush = require('web-push');

initializeApp();
const db = getFirestore();

const VAPID_PUBLIC_KEY = 'BAxW9LYu7tAuFQvd30x8Gw1adQDV27hFKnf3DikRxr9SajdzXNUwKrzaMgZk32Qwta7YGr4qAVf7b6qAkShifPM';
const VAPID_PRIVATE_KEY_SECRET = defineSecret('VAPID_PRIVATE_KEY');
const VAPID_SUBJECT = 'mailto:admin@gvdcontracts.com';


exports.onNotificationCreated = onDocumentCreated({ document: 'notifications/{notifId}', region: 'europe-west2', secrets: [VAPID_PRIVATE_KEY_SECRET] }, async (event) => {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY_SECRET.value());
  const snapshot = event.data;
  if (!snapshot) return;

  const data = snapshot.data();
  const targetUserId = String(data.target_user_id);
  const title = data.title || '🚨 GVD LIVE Shift Update';
  const body = data.body || 'You have a schedule update.';
  const shiftId = data.shift_id || null;
  const siteId = data.site_id || null;

  console.log(`Processing push notification for user ${targetUserId}: "${title}"`);

  try {
    const subsSnap = await db.collection('users').doc(targetUserId).collection('subscriptions').get();
    if (subsSnap.empty) {
      console.log(`No active subscriptions found for user ${targetUserId}`);
      return;
    }

    const payload = JSON.stringify({
      title,
      body,
      url: '/',
      shiftId,
      siteId,
      timestamp: Date.now()
    });

    const options = {
      TTL: 86400,
      urgency: 'high'
    };

    const promises = subsSnap.docs.map(async (doc) => {
      const sub = {
        endpoint: doc.data().endpoint,
        keys: doc.data().keys
      };
      if (!sub.endpoint || !sub.keys) return;

      try {
        const res = await webpush.sendNotification(sub, payload, options);
        console.log(`Push sent to device ${doc.id}: HTTP ${res.statusCode}`);
      } catch (err) {
        let host = 'unknown';
        try { host = new URL(sub.endpoint).host; } catch (e) {}
        console.warn(`Push failed for device ${doc.id} (${host}, updated ${doc.data().updated_at}): ${err.statusCode || err.message} body=${String(err.body || '').slice(0, 300)}`);
        if (err.statusCode === 404 || err.statusCode === 410 || String(err.body || '').includes('VapidPkHashMismatch')) {
          console.log(`Cleaning expired subscription ${doc.id}`);
          await doc.ref.delete().catch(() => null);
        }
      }
    });

    await Promise.all(promises);
  } catch (err) {
    console.error(`Error in onNotificationCreated: ${err.message}`, err);
  }
});

function fmtWindow(t) {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(t || '');
  if (!m) return t;
  const h = n => { const x = parseInt(n, 10); return (x % 12 || 12) + (x >= 12 ? 'pm' : 'am'); };
  return `${h(m[1])} and ${h(m[3])}`;
}

// 7am (UK time) diary reminders: one notification per assignee, which onNotificationCreated then pushes.
exports.sendDiaryReminders = onSchedule({ schedule: '0 7 * * *', timeZone: 'Europe/London', region: 'europe-west2' }, async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  const snap = await db.collection('diary').where('date', '==', today).get();
  const writes = [];
  snap.docs.forEach(doc => {
    const e = doc.data();
    if (e.reminder_7am === false) return;
    (e.assignee_ids || []).forEach(uid => {
      writes.push(db.collection('notifications').add({
        target_user_id: String(uid),
        title: '⏰ Today: ' + (e.title || 'Diary entry'),
        body: `${e.time ? 'Between ' + fmtWindow(e.time) : 'Today'}${e.notes ? '\n' + e.notes : ''}`,
        created_at: new Date().toISOString()
      }));
    });
  });
  await Promise.all(writes);
  console.log(`Diary reminders sent for ${today}: ${writes.length}`);
});

// Serves site documents from our own domain (/files/<pdfDocId>) so phones treat them as normal downloads.
exports.siteFile = onRequest({ region: ['europe-west2', 'us-central1'], memory: '512MiB', timeoutSeconds: 120 }, async (req, res) => {
  // the old gvd-live.web.app address sends requests here (see functions-shell); the app reads the file across origins
  res.set('Access-Control-Allow-Origin', 'https://gvd-live.web.app');
  res.set('Vary', 'Origin');
  if (req.method === 'OPTIONS') return res.status(204).set('Access-Control-Allow-Methods', 'GET').send('');
  try {
    const id = decodeURIComponent((req.path || '').split('/').filter(Boolean).pop() || '');
    if (!id) return res.status(400).send('Missing file id');
    const isPhoto = id.startsWith('photo_');
    const snap = await db.collection(isPhoto ? 'photos' : 'pdfs').doc(id).get();
    const d = snap.exists ? snap.data() : null;
    if (!d || !d.storage_path) return res.status(404).send('File not found');

    // Invoices need a short-lived link issued to a signed-in person who may see them (see fileLink in api.js)
    if (!isPhoto && d.file_type === 'invoice') {
      const t = String(req.query.t || '');
      const tk = t ? await db.collection('file_tokens').doc(t).get() : null;
      if (!tk || !tk.exists || tk.data().file_id !== id || !(tk.data().exp > Date.now())) return res.status(403).send('This invoice link has expired. Open it again from the app.');
    }

    const bucketName = String(d.storage_bucket || '').replace(/^gs:\/\//, '');
    const file = bucketName ? getStorage().bucket(bucketName).file(d.storage_path) : getStorage().bucket().file(d.storage_path);
    const [meta] = await file.getMetadata();
    const isPdf = /\.pdf$/i.test(d.filename || '');
    const inline = isPhoto ? req.query.dl !== '1' : isPdf;
    res.set('Content-Type', isPdf ? 'application/pdf' : (meta.contentType || 'application/octet-stream'));
    res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(d.filename || 'file')}`);
    if (meta.size) res.set('Content-Length', String(meta.size));
    res.set('Cache-Control', 'private, max-age=300');
    file.createReadStream()
      .on('error', err => { console.error('siteFile stream error', err.message); if (!res.headersSent) res.status(500).send('Could not read file'); else res.end(); })
      .pipe(res);
  } catch (err) {
    console.error('siteFile error', err.message);
    if (!res.headersSent) res.status(500).send('Could not open file');
  }
});

// Public customer-reviews page (/r/<token>), made from the Share feedback button. Names are shortened (first name + initial) and no
// address, email or phone is ever shown. Shows the reviews that were on screen when the link was made, and picks up new ones.
const escH = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shortName = n => { const p = String(n || '').trim().split(/\s+/).filter(Boolean); const up = w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(); return p.length ? (p.length > 1 ? `${up(p[0])} ${p[p.length - 1].charAt(0).toUpperCase()}.` : up(p[0])) : 'Customer'; };
const starsH = n => `<span class="st" aria-label="${n} out of 5">${'★'.repeat(n)}<i>${'★'.repeat(5 - n)}</i></span>`;
function reviewsPage(list) {
  const total = list.length, avg = total ? list.reduce((t, f) => t + (f.rating || 0), 0) / total : 0;
  const cnt = n => list.filter(f => f.rating === n).length, pos = list.filter(f => f.rating >= 4).length;
  const fmt = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' }); };
  const cards = list.map(f => `<article class="c"><div class="top">${starsH(f.rating || 0)}<span class="dt">${escH(fmt(f.created_at))}</span></div><p class="q">${escH(f.comment)}</p><div class="by">${escH(shortName(f.customer_name))}</div></article>`).join('');
  const bars = [5, 4, 3, 2, 1].map(n => `<div class="br"><span>${n} ★</span><div class="tr"><div class="fl" style="width:${total ? (cnt(n) / total) * 100 : 0}%"></div></div><span>${cnt(n)}</span></div>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Customer reviews | GVD Contracts</title><style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f6f9;color:#1e293b}
.w{max-width:760px;margin:0 auto;padding:24px 16px 48px}header{text-align:center;padding:12px 0 22px}header img{height:64px}h1{font-size:1.5rem;margin:12px 0 4px}header p{margin:0;color:#64748b}
.sum{background:#fff;border-radius:16px;padding:22px;display:flex;gap:26px;align-items:center;box-shadow:0 1px 4px rgba(0,0,0,.08);margin-bottom:18px}
.sc{text-align:center;min-width:130px}.sc b{font-size:3rem;line-height:1;display:block}.sc small{color:#64748b;display:block;margin-top:6px}
.bars{flex:1}.br{display:flex;align-items:center;gap:10px;font-size:.85rem;color:#475569;margin:5px 0}.br span:first-child{width:30px}.br span:last-child{width:22px;text-align:right}.tr{flex:1;height:8px;background:#e2e8f0;border-radius:6px;overflow:hidden}.fl{height:100%;background:#f5b301}
.st{color:#f5b301;letter-spacing:2px}.st i{font-style:normal;color:#e2e8f0}
.c{background:#fff;border-radius:16px;padding:20px 22px;margin-bottom:14px;box-shadow:0 1px 4px rgba(0,0,0,.08);border-left:5px solid #22a06b}
.top{display:flex;justify-content:space-between;align-items:center;font-size:1.15rem}.dt{font-size:.85rem;color:#94a3b8}.q{font-size:1.02rem;line-height:1.55;margin:12px 0;white-space:pre-wrap}.by{font-weight:700}
footer{text-align:center;color:#94a3b8;font-size:.8rem;margin-top:26px}
@media(max-width:560px){.sum{flex-direction:column;align-items:stretch;gap:14px}}
</style></head><body><div class="w"><header><img src="/gvd-logo.png" alt="GVD Contracts"><h1>What our customers say</h1><p>Genuine reviews left by customers after our work</p></header>
${total ? `<div class="sum"><div class="sc"><b>${avg.toFixed(1)}</b>${starsH(Math.round(avg))}<small>${total} review${total === 1 ? '' : 's'}</small></div><div class="bars">${bars}</div></div>${cards}` : '<p style="text-align:center;color:#64748b">No reviews to show yet.</p>'}
<footer>GVD Contracts</footer></div></body></html>`;
}
exports.feedbackPublic = onRequest({ region: 'europe-west2', invoker: 'public', memory: '256MiB' }, async (req, res) => {
  const gone = m => res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;text-align:center;padding:60px 20px;color:#475569"><h2>${m}</h2><p>Please ask GVD Contracts for a new link.</p></body>`);
  try {
    const token = decodeURIComponent((req.path || '').split('/').filter(Boolean).pop() || '');
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(token)) return gone('This link is not valid');
    const sh = await db.collection('feedback_shares').doc(token).get();
    if (!sh.exists || sh.data().revoked) return gone('This link is no longer available');
    const { filter, site_id } = sh.data();
    const snap = await db.collection('feedback').get();
    const list = snap.docs.map(d => d.data())
      .filter(f => (!site_id || String(f.site_id) === String(site_id)) && (filter === 'all' || !filter || (filter === 'pos' ? f.rating >= 4 : filter === 'neu' ? f.rating === 3 : f.rating <= 2)))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    res.set('Cache-Control', 'private, max-age=60').set('Content-Type', 'text/html; charset=utf-8').send(reviewsPage(list));
  } catch (e) { console.error('feedbackPublic', e.message); res.status(500).send('Something went wrong'); }
});
exports._reviewsPage = reviewsPage;

// Invoices inbox (Gmail) - imports emailed PDF invoices automatically
exports.importInvoiceEmails = require('./invoiceMail').importInvoiceEmails;
exports.rematchUnassignedInvoices = require('./invoiceMail').rematchUnassignedInvoices;

// Auth, customer page and finance summary callables
Object.assign(exports, require('./api'));
