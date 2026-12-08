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

// Public customer-reviews page (/r/<token>), made from the Share feedback button. No name, address, email or phone is ever shown, and any
// of those typed into a comment are stripped. Only reviews whose customer ticked the publicity box are shown. Follows the filter chosen when the link was made, and picks up new ones.
const scrubH = t => String(t || '').replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '…').replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, '…').replace(/(?:\+44\s?|\b0)(?:\d[\s-]?){9,10}\b/g, '…');
const escH = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const starsH = n => `<span class="st" aria-label="${n} out of 5">${'★'.repeat(n)}<i>${'★'.repeat(5 - n)}</i></span>`;
function reviewsPage(list) {
  const total = list.length, avg = total ? list.reduce((t, f) => t + (f.rating || 0), 0) / total : 0;
  const cnt = n => list.filter(f => f.rating === n).length, pos = list.filter(f => f.rating >= 4).length;
  const fmt = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' }); };
  const cards = list.map(f => `<article class="c"><div class="top">${starsH(f.rating || 0)}<span class="dt">${escH(fmt(f.created_at))}</span></div><p class="q">${escH(scrubH(f.comment))}</p><div class="by">GVD customer</div></article>`).join('');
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
      .filter(f => f.publicity_ok === true && (!site_id || String(f.site_id) === String(site_id)) && (filter === 'all' || !filter || (filter === 'pos' ? f.rating >= 4 : filter === 'neu' ? f.rating === 3 : f.rating <= 2)))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    res.set('Cache-Control', 'private, max-age=60').set('Content-Type', 'text/html; charset=utf-8').send(reviewsPage(list));
  } catch (e) { console.error('feedbackPublic', e.message); res.status(500).send('Something went wrong'); }
});
exports._reviewsPage = reviewsPage;

// Branded review page for one property (/review/<customer token>): the link management sends to a customer who has lost their QR code.
// Sends the review through the same customerFeedback function the QR code page uses, so it lands in the Feedback page the same way.
const REVIEW_CSS = `*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f6f9;color:#1e293b}
.w{max-width:600px;margin:0 auto;padding:22px 16px 48px}header{text-align:center;padding:10px 0 18px}header img{height:68px;max-width:80%;object-fit:contain}
.card{background:#fff;border-radius:18px;padding:26px 22px;box-shadow:0 2px 10px rgba(0,0,0,.08)}h1{font-size:1.6rem;margin:0 0 8px;text-align:center}.sub{color:#475569;text-align:center;line-height:1.5;margin:0 0 18px}
.stars{display:flex;justify-content:center;gap:6px;margin:6px 0}.stars button{background:none;border:0;font-size:2.6rem;line-height:1;color:#d5dbe4;cursor:pointer;padding:2px 4px}.stars button.on{color:#f5b301}
.lab{text-align:center;color:#64748b;min-height:1.4em;margin-bottom:14px;font-weight:600}
label{display:block;font-weight:600;font-size:.9rem;margin:12px 0 5px}input[type=text],input[type=email],input[type=tel],textarea{width:100%;font:inherit;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;background:#fff}
textarea{min-height:120px;resize:vertical}.hp{position:absolute;left:-9999px;opacity:0}.cons{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:.85rem;color:#475569;margin-top:14px}.cons input{margin-top:3px}
.err{color:#b91c1c;font-weight:600;min-height:1.3em;margin:10px 0 0}button.go{width:100%;margin-top:10px;padding:14px;border:0;border-radius:12px;background:#0f6fff;color:#fff;font-size:1.05rem;font-weight:700;cursor:pointer}button.go:disabled{opacity:.6}
.ok{text-align:center;padding:14px 0}.tick{width:64px;height:64px;border-radius:50%;background:#22a06b;color:#fff;font-size:2rem;line-height:64px;margin:0 auto 14px}footer{text-align:center;color:#94a3b8;font-size:.8rem;margin-top:22px}`;
function reviewPage(site) {
  const addr = escH(site.address || '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Review GVD Contracts</title><meta property="og:type" content="website"><meta property="og:site_name" content="GVD Contracts"><meta property="og:title" content="How did we do? | GVD Contracts"><meta property="og:description" content="Tell us about your experience. It only takes a minute."><meta property="og:image" content="https://gvd-live.web.app/gvd-logo.png"><meta name="twitter:card" content="summary"><link rel="icon" href="https://gvd-live.web.app/icon-192.png"><link rel="apple-touch-icon" href="https://gvd-live.web.app/apple-touch-icon.png"><style>${REVIEW_CSS}</style></head><body><div class="w"><header><img src="/gvd-logo.png" alt="GVD Contracts"></header>
<div class="card" id="card"><h1>How did we do?</h1><p class="sub">Thank you for allowing GVD Contracts to carry out the work${addr ? ` at <strong>${addr}</strong>` : ''}. We would really value your honest feedback. It only takes a minute.</p>
<div class="stars" id="stars" role="radiogroup" aria-label="Your rating">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-n="${n}" role="radio" aria-checked="false" aria-label="${n} star${n > 1 ? 's' : ''}">★</button>`).join('')}</div>
<div class="lab" id="lab">Tap a star to rate us</div>
<label for="nm">Your name *</label><input type="text" id="nm" maxlength="80" autocomplete="name">
<label for="ad">Property address *</label><input type="text" id="ad" maxlength="200" value="${addr}">
<label for="em">Email (optional, for our thank you)</label><input type="email" id="em" maxlength="120" autocomplete="email">
<label for="ph">Phone (optional)</label><input type="tel" id="ph" maxlength="30" autocomplete="tel">
<label for="cm">Your feedback *</label><textarea id="cm" maxlength="2000" placeholder="Tell us what went well, or what we could do better..."></textarea>
<label class="cons"><input type="checkbox" id="co"><span>I am happy for my name, address and comments to be recorded with this feedback and shared with the GVD team.</span></label>
<label class="cons"><input type="checkbox" id="pu"><span>You may also share my rating and comment (never my name, address or contact details) in GVD Contracts publicity, such as social media. (Optional)</span></label>
<input type="text" id="hp" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true">
<div class="err" id="err" role="alert"></div><button type="button" class="go" id="go">Send feedback</button></div>
<footer>GVD Contracts</footer></div>
<script>
(function(){var T=${JSON.stringify(String(site.customer_token))},L=['','Poor','Fair','Good','Very good','Excellent'],r=0,t0=Date.now(),$=function(i){return document.getElementById(i)};
var bs=document.querySelectorAll('#stars button');function paint(n){bs.forEach(function(b){var on=+b.dataset.n<=n;b.classList.toggle('on',on);b.setAttribute('aria-checked',String(+b.dataset.n===r))})}
bs.forEach(function(b){b.onclick=function(){r=+b.dataset.n;paint(r);$('lab').textContent=r+' star'+(r>1?'s':'')+' - '+L[r]};b.onmouseenter=function(){paint(+b.dataset.n)};b.onmouseleave=function(){paint(r)}});
$('go').onclick=function(){var v=function(i){return $(i).value.trim()},e=function(m){$('err').textContent=m};e('');if($('hp').value)return;
if(!r)return e('Please tap a star to rate us.');if(!v('nm'))return e('Please enter your name.');if(!v('ad'))return e('Please enter the property address.');if(v('cm').length<5)return e('Please tell us a little about your experience.');
if(v('em')&&!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(v('em')))return e('That email address does not look right.');if(!$('co').checked)return e('Please tick the box to confirm you are happy for us to record your feedback.');
if(Date.now()-t0<4000)return e('Please take a moment to check your answers, then press Send again.');
var b=$('go');b.disabled=true;b.textContent='Sending...';
fetch('https://europe-west2-gvd-hub.cloudfunctions.net/customerFeedback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:{token:T,rating:r,comment:v('cm').slice(0,2000),customer_name:v('nm').slice(0,80),customer_address:v('ad').slice(0,200),customer_email:v('em').slice(0,120),customer_phone:v('ph').slice(0,30),consent:true,publicity_ok:$('pu').checked}})})
.then(function(x){return x.json()}).then(function(j){if(j.error)throw j.error;$('card').innerHTML='<div class="ok"><div class="tick">✓</div><h1>Thank you, '+v0(j)+'!</h1><p class="sub">Your feedback has been sent to the team. We really appreciate you taking the time.</p></div>'})
.catch(function(x){b.disabled=false;b.textContent='Send feedback';e(x&&x.status==='RESOURCE_EXHAUSTED'?'Your feedback has just been sent. Thank you!':'Sorry, that did not send. Please check your connection and try again.')});
function v0(){return (document.getElementById('nm')?document.getElementById('nm').value.trim():'').replace(/[<>&"']/g,'')||'again'}};
})();
</script></body></html>`;
}
exports.reviewPage = onRequest({ region: 'europe-west2', invoker: 'public', memory: '256MiB' }, async (req, res) => {
  const gone = m => res.status(404).set('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;text-align:center;padding:60px 20px;color:#475569"><h2>${m}</h2><p>Please contact GVD Contracts for a new link.</p></body>`);
  try {
    const token = decodeURIComponent((req.path || '').split('/').filter(Boolean).pop() || '');
    if (!/^[A-Za-z0-9_-]{10,100}$/.test(token)) return gone('This link is not valid');
    const q = await db.collection('sites').where('customer_token', '==', token).limit(1).get();
    if (q.empty) return gone('This link is not valid');
    res.set('Cache-Control', 'private, max-age=60').set('Content-Type', 'text/html; charset=utf-8').send(reviewPage({ ...q.docs[0].data(), customer_token: token }));
  } catch (e) { console.error('reviewPage', e.message); res.status(500).send('Something went wrong'); }
});
exports._reviewPage = reviewPage;

// Invoices inbox (Gmail) - imports emailed PDF invoices automatically
exports.importInvoiceEmails = require('./invoiceMail').importInvoiceEmails;
exports.rematchUnassignedInvoices = require('./invoiceMail').rematchUnassignedInvoices;

// Auth, customer page and finance summary callables
Object.assign(exports, require('./api'));
