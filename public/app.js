// GVD LIVE Works Planner - Pure Firebase Firestore Real-Time Engine

// Keep the stylesheet in step with this script, even if an older copy of the page is still held by the browser
(function syncStylesheet() {
  try {
    const v = '34.0';
    const link = document.querySelector('link[rel="stylesheet"][href*="/styles.css"]');
    if (link && !link.href.includes('v=' + v)) link.href = '/styles.css?v=' + v;
  } catch (e) { /* the page still works with whatever styles it has */ }
})();

const firebaseConfig = {
  // Public web identifiers (they ship in every web app); access is controlled by security rules, not by hiding this
  apiKey: "AIzaSyBC6N2wUkVSg3XtSSEMSpMOgCXY4zuIAeE",
  projectId: "gvd-hub",
  authDomain: "gvd-hub.firebaseapp.com",
  storageBucket: "gvd-hub.firebasestorage.app"
};

// Local testing only: ?emulator=1 on localhost uses the demo-gvd emulator project, so it can never touch production data.
const USE_EMULATOR = location.hostname === 'localhost' && new URLSearchParams(location.search).get('emulator') === '1';
if (USE_EMULATOR) firebaseConfig.projectId = 'demo-gvd';

let db = null;
if (typeof firebase !== 'undefined' && firebase.apps) {
  if (!firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
  }
  db = firebase.firestore();
  // Safari, the Mac "GVD Hub" app, iPhone and iPad are all WebKit, where Firestore's streaming connection can stall and hold every save back.
  // Long polling uses ordinary requests instead.
  if (navigator.vendor === 'Apple Computer, Inc.') db.settings({ experimentalForceLongPolling: true, experimentalAutoDetectLongPolling: false, merge: true });
}

// Sign-in is done by the `login` Cloud Function, which returns a Firebase custom token (role claims inside).
let auth = null;
let fns = null;
if (db) {
  auth = firebase.auth();
  fns = firebase.app().functions('europe-west2');
  if (USE_EMULATOR) {
    db.useEmulator('127.0.0.1', 8080);
    auth.useEmulator('http://127.0.0.1:9099');
    fns.useEmulator('127.0.0.1', 5001);
  }
}
let syncStarted = false;
function startSyncOnce() {
  if (syncStarted) return;
  syncStarted = true;
  initFirestoreSync();
}

// Invoice files are served with a short-lived link issued to people allowed to see them; everything else uses the plain address
async function siteFileUrl(f) {
  if (!f || f.file_type !== 'invoice') return `/files/${encodeURIComponent(f.id)}`;
  return (await callFn('fileLink', { id: String(f.id) })).url;
}
async function callFn(name, data) {
  try {
    return (await fns.httpsCallable(name)(data || {})).data;
  } catch (err) {
    const known = ['invalid-argument', 'permission-denied', 'not-found', 'already-exists', 'resource-exhausted', 'unauthenticated'];
    const e = new Error(known.includes(String(err.code).replace('functions/', '')) ? err.message : 'Could not reach the server. Please check your connection and try again.');
    e.code = String(err.code || '').replace('functions/', '');
    throw e;
  }
}

// Signs in with a token from login / register / refreshSession and returns the user record
async function signInWithServerSession(res) {
  await auth.signInWithCustomToken(res.token);
  currentUser = res.user;
  localStorage.setItem('gvd_current_user_id', res.user.id);
  return res.user;
}

// Pending accounts wait here; when an administrator approves them we fetch fresh claims and let them in
let approvalUnsub = null;
function watchApproval(userId) {
  if (approvalUnsub) approvalUnsub();
  approvalUnsub = db.collection('users').doc(String(userId)).onSnapshot(async docSnap => {
    if (!docSnap.exists || docSnap.data().status !== 'Active') return;
    try {
      const res = await callFn('refreshSession');
      if (approvalUnsub) { approvalUnsub(); approvalUnsub = null; }
      await signInWithServerSession(res);
      startSyncOnce();
      onUserAuthenticated();
      showGreenToast('🎉 Account Approved! Welcome to Works Planner.');
    } catch (e) { console.warn('Approval refresh failed', e); }
  }, err => console.warn('Approval watch error:', err));
}

const REST_FALLBACK_URL = 'https://api.restful-api.dev/objects/ff808181a09d98f701a0dea5e03e1f14';

let currentUser = null;
let appSettings = { app_name: 'GVD LIVE', logo_url: '/gvd-logo.png' };

let allUsers = [];
let allSites = [];
let allSiteLogic = {};      // management only: each job's details from GVD Logic, by Live site id
let siteChecklist = {};     // management only: checklist progress per Live site id
let allShifts = [];
let allPhotos = [];
let allPdfs = [];
let activeSiteId = null;
let siteFilterMode = 'active'; // 'active' | 'archived'
let isDraftPlanningMode = false;   // restored for each person when they sign in (see onUserAuthenticated), so closing the app does not switch it back to Live
const draftModeKey = () => 'gvd_draft_mode_' + (currentUser ? currentUser.id : '');

let currentPlannerWeekOffset = 0; // 0 = current week
let plannerShowWeekend = false;   // weekends stay hidden on the desktop planner until you ask for them (remembered on this device)
try { plannerShowWeekend = localStorage.getItem('gvd_planner_weekend') === '1'; } catch (e) {}
let currentLabourWeekOffset = 0;  // 0 = this week: the Labour Sheet always opens on the current week
let selectedMobileDayIndex = (new Date().getDay() + 6) % 7;   // 0 = Monday; opens on today

let knownShiftIds = null;
let currentCustomerToken = null;

// Helper Role Validation Functions
// Deleting a site is for Owners only (everyone else archives). The database rules enforce this too.
function isOwnerRole(user) {
  return !!user && (user.role === 'Owner' || user.email === 'phil@gvdcontracts.com');
}
// Invoices (supplier and operative) are for management only. Nobody else sees any of them, not even their own.
function canSeePdf(p) {
  if (!p || p.file_type !== 'invoice') return true;
  return isManagementUser(currentUser);
}
function isManagementUser(user) {
  if (!user) return false;
  return user.role === 'Owner' || user.role === 'Admin' || user.role === 'Manager' || user.email === 'phil@gvdcontracts.com';
}

// ---- Job scope: managers see their own jobs by default, everyone's on request ----
let jobScope = 'mine';
try { jobScope = localStorage.getItem('gvd_job_scope') === 'all' ? 'all' : 'mine'; } catch (e) {}
function managerUsers() { return allUsers.filter(u => isManagementUser(u)).sort((a, b) => String(a.full_name).localeCompare(String(b.full_name))); }
// ---- Branch view (Stoke / Solihull): management see their own branch unless they switch ----
// '' means both. Owners start on both and their choice is remembered; Admins and Managers start on their own branch every time the app is
// opened, so looking at the other branch is always a deliberate act. A job or person with no branch shows in every view.
// This only changes what is on screen (operatives are never filtered); it is not a permission.
const BRANCHES = ['Stoke', 'Solihull'];
const branchKey = v => String(v || '').trim().toLowerCase();
let branchPick = null;   // { uid, v } once chosen in this session
function branchList() {
  const seen = new Map(BRANCHES.map(b => [branchKey(b), b]));
  allSites.concat(allUsers).forEach(x => { const k = branchKey(x.branch); if (k && !seen.has(k)) seen.set(k, String(x.branch).trim()); });
  return Array.from(seen.values());
}
function branchView() {
  if (!currentUser || !isManagementUser(currentUser)) return '';
  if (branchPick && branchPick.uid === String(currentUser.id)) return branchPick.v;
  if (!isOwnerRole(currentUser)) return String(currentUser.branch || '').trim();
  try { return localStorage.getItem('gvd_branch_view') || ''; } catch (e) { return ''; }
}
function inBranch(item) {
  const view = branchKey(branchView());
  return !view || !item || !branchKey(item.branch) || branchKey(item.branch) === view;
}
function refreshBranchSelect() {
  const sel = document.getElementById('branchViewSelect');
  if (!sel) return;
  if (!currentUser || !isManagementUser(currentUser)) { sel.style.display = 'none'; return; }
  const view = branchView(), own = branchKey(currentUser.branch);
  const list = branchList();
  const match = list.find(b => branchKey(b) === branchKey(view)) || '';
  sel.innerHTML = '<option value="">📍 Both branches</option>' + list.map(b => `<option value="${diaryEsc(b)}">📍 ${diaryEsc(b)}${branchKey(b) === own ? ' (mine)' : ''}</option>`).join('');
  sel.value = match;
  sel.classList.toggle('other-branch', !!own && branchKey(match) !== own);   // highlighted while looking beyond your own branch
  sel.style.display = '';
}
function setBranchView(v) {
  branchPick = { uid: String(currentUser.id), v: String(v || '') };
  if (isOwnerRole(currentUser)) { try { localStorage.setItem('gvd_branch_view', branchPick.v); } catch (e) {} }
  refreshBranchSelect();
  renderActiveView();
}

// Jobs with no manager yet show for everyone until someone takes them, so nothing disappears
function siteInScope(site) {
  if (!site) return true;
  if (!currentUser || !isManagementUser(currentUser)) return true;
  if (!inBranch(site)) return false;
  if (jobScope === 'all') return true;
  return !site.manager_id || String(site.manager_id) === String(currentUser.id);
}
function siteManagerName(site) {
  const u = site && site.manager_id ? allUsers.find(x => String(x.id) === String(site.manager_id)) : null;
  return u ? u.full_name : '';
}
function refreshJobScopeSelects() {
  document.querySelectorAll('.job-scope-select').forEach(sel => {
    sel.innerHTML = '<option value="mine">👤 My jobs</option><option value="all">👥 Everyone\'s jobs</option>';
    sel.value = jobScope;
  });
}
function setJobScope(v) {
  jobScope = v === 'all' ? 'all' : 'mine';
  try { localStorage.setItem('gvd_job_scope', jobScope); } catch (e) {}
  refreshJobScopeSelects();
  renderActiveView();
}

// Managers have the same permissions as Owners and Admins
function isOwnerOrAdminUser(user) {
  if (!user) return false;
  return user.role === 'Owner' || user.role === 'Admin' || user.role === 'Manager' || user.email === 'phil@gvdcontracts.com';
}

function formatSiteId(siteId) {
  // Jobs published from GVD Logic show the Logic reference (e.g. GVD-2026-002) instead of the internal number
  const known = typeof allSites !== 'undefined' && allSites.find(x => parseInt(x.id) === parseInt(siteId));
  if (known && known.logic_ref) return known.logic_ref;
  if (typeof custData !== 'undefined' && custData && custData.site && String(custData.site.id) === String(siteId) && custData.site.logic_ref) return custData.site.logic_ref;
  const idNum = parseInt(siteId);
  if (isNaN(idNum)) return `Site #${siteId}`;
  if (idNum >= 10000) return `Site #${idNum}`;
  const formatted = 74000 + (idNum * 137);
  return `Site #${formatted}`;
}

// -------------------------------------------------------------------
// STANDARD CAMERA-SCANNABLE QR CODE GENERATOR (SVG Matrix + Image Fallback)
// -------------------------------------------------------------------
function generateQRCodeSVG(text) {
  if (!text) {
    return `<div style="text-align: center; color: #ef4444; font-size: 0.85rem; padding: 12px;">QR Code Generating...</div>`;
  }
  try {
    let qr = null;
    if (typeof qrcode === 'function') {
      qr = qrcode(0, 'L');
    } else if (typeof QRCode !== 'undefined') {
      qr = new QRCode(0, 1);
    }
    if (qr) {
      qr.addData(text);
      qr.make();
      var count = qr.getModuleCount();
      var cellSize = 6;
      var margin = 12;
      var size = count * cellSize + margin * 2;

      var svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="max-width: 220px; height: auto; display: block; margin: 0 auto; border-radius: 8px; border: 4px solid #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.15);">`;
      svg += `<rect width="${size}" height="${size}" fill="#ffffff"/>`;
      for (var r = 0; r < count; r++) {
        for (var c = 0; c < count; c++) {
          if (qr.isDark(r, c)) {
            var x = margin + c * cellSize;
            var y = margin + r * cellSize;
            svg += `<rect x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" fill="#0f172a"/>`;
          }
        }
      }
      svg += `</svg>`;
      return svg;
    }
  } catch (e) {
    console.warn('QRCode matrix error, using high-res fallback API:', e);
  }
  const encodedUrl = encodeURIComponent(text);
  return `<img src="https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodedUrl}" alt="Customer QR Code" style="width: 220px; height: 220px; display: block; margin: 0 auto; border-radius: 8px; border: 4px solid #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.15);" />`;
}

function dataURLtoBlob(dataurl) {
  if (!dataurl || typeof dataurl !== 'string') return null;
  try {
    const arr = dataurl.split(',');
    if (arr.length < 2) return null;
    const mimeMatch = arr[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
      u8arr[n] = bstr.charCodeAt(n);
    }
    return new Blob([u8arr], { type: mime });
  } catch (err) {
    console.error('Error converting DataURL to Blob:', err);
    return null;
  }
}

function forceDownloadFile(filename, dataUrlOrBlob, mimeType = 'application/octet-stream') {
  try {
    let blob = null;
    if (dataUrlOrBlob instanceof Blob) {
      blob = dataUrlOrBlob;
    } else if (typeof dataUrlOrBlob === 'string' && dataUrlOrBlob.startsWith('data:')) {
      blob = dataURLtoBlob(dataUrlOrBlob);
    }

    if (!blob) {
      const a = document.createElement('a');
      a.href = dataUrlOrBlob;
      a.download = filename;
      a.target = '_blank';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => document.body.removeChild(a), 1000);
      return;
    }

    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.style.display = 'none';
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    }, 3000);
  } catch (err) {
    console.error('forceDownloadFile failed:', err);
    window.open(dataUrlOrBlob, '_blank');
  }
}

// -------------------------------------------------------------------
// FIRESTORE REAL-TIME LISTENERS & LOCAL STORAGE ENGINE
// -------------------------------------------------------------------
function deduplicateSites() {
  const map = new Map();
  allSites.forEach(s => {
    if (s && s.id != null) {
      map.set(String(s.id), s);
    }
  });
  allSites = Array.from(map.values());
}

function deduplicateShifts() {
  const map = new Map();
  allShifts.forEach(s => {
    if (s && s.id != null) {
      map.set(String(s.id), s);
    }
  });
  allShifts = Array.from(map.values());
}

function deduplicatePhotos() {
  const map = new Map();
  allPhotos.forEach(p => {
    if (p && p.id != null) {
      map.set(String(p.id), p);
    }
  });
  allPhotos = Array.from(map.values());
}

function loadLocalStorageData() {
  try {
    allUsers = (JSON.parse(localStorage.getItem('gvd_users')) || []).map(u => { const c = { ...u }; delete c.password_hash; delete c.temp_password; return c; });
    allSites = JSON.parse(localStorage.getItem('gvd_sites')) || [];
    allShifts = JSON.parse(localStorage.getItem('gvd_shifts')) || [];
    allPhotos = JSON.parse(localStorage.getItem('gvd_photos')) || [];
    allPdfs = (JSON.parse(localStorage.getItem('gvd_pdfs')) || []).filter(canSeePdf);
    deduplicateSites();
    deduplicateShifts();
    const settingsStr = localStorage.getItem('gvd_settings');
    if (settingsStr) appSettings = JSON.parse(settingsStr);
  } catch (e) {
    console.error('Error loading local storage:', e);
  }
}

// The copy kept on the device (it is what lets the app open instantly). Many lists arrive together, so it is written once they settle
// rather than a dozen times over, and without files embedded in records: megabytes that made every save slow and could overfill a phone.
let cacheTimer = null;
function saveLocalStorageData() {
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(writeLocalCache, 700);
}
function flushLocalCache() { if (cacheTimer) { clearTimeout(cacheTimer); writeLocalCache(); } }
window.addEventListener('pagehide', flushLocalCache);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushLocalCache(); });
const withoutFiles = list => list.map(r => (r && r.data_url ? { ...r, data_url: undefined } : r));
function writeLocalCache() {
  cacheTimer = null;
  try {
    deduplicateSites();
    deduplicateShifts();
    localStorage.setItem('gvd_users', JSON.stringify(allUsers));
    localStorage.setItem('gvd_sites', JSON.stringify(allSites));
    localStorage.setItem('gvd_shifts', JSON.stringify(allShifts));
    localStorage.setItem('gvd_photos', JSON.stringify(withoutFiles(allPhotos)));
    localStorage.setItem('gvd_pdfs', JSON.stringify(withoutFiles(allPdfs)));
    localStorage.setItem('gvd_settings', JSON.stringify(appSettings));
  } catch (e) {
    console.error('Error saving local storage:', e);
  }
}

// The live data listeners are started right after sign-in. A refused or dropped listener is NEVER given up on: it used to stop after six
// tries, which left the whole app blank on a phone with nothing said. Each retry first renews the sign-in, and if the main lists still
// will not load the screen says so, with the reason.
const waitingListeners = new Map();   // label -> run the retry now
const CORE_DATA = ['sites', 'shifts'];
function listenWithRetry(label, start) {   // returns a function that stops it, retries included
  let tries = 0, timer = null, unsub = null, stopped = false;
  const go = () => {
    if (stopped) return;
    waitingListeners.delete(label);
    unsub = start(async err => {
      if (stopped) return;
      console.warn('Firestore ' + label + ' error:', err);
      tries++;
      const retry = () => { clearTimeout(timer); timer = null; go(); };
      waitingListeners.set(label, retry);
      if (tries >= 3 && CORE_DATA.includes(label)) showDataProblem(label, err);
      timer = setTimeout(retry, tries <= 6 ? 1200 * tries : tries <= 15 ? 20000 : 60000);
      if (tries === 4 && CORE_DATA.includes(label)) reconnectFirestore();
      if (tries <= 6) await renewSignIn(err);
    });
  };
  go();
  return () => { stopped = true; clearTimeout(timer); waitingListeners.delete(label); if (unsub) unsub(); };
}
let renewing = false, lastRenew = 0;
async function renewSignIn(err) {
  if (renewing || !auth || Date.now() - lastRenew < 8000) return;
  renewing = true; lastRenew = Date.now();
  try {
    if (!auth.currentUser) { if (window.parent !== window) window.parent.postMessage({ type: 'gvd-sso-ready' }, HUB_ORIGIN); }   // ask the Hub to sign us in again
    else if (err && (err.code === 'permission-denied' || err.code === 'unauthenticated')) await auth.currentUser.getIdToken(true);
  } catch (e) { console.warn('Could not renew the sign-in', e); }
  finally { renewing = false; }
}
async function showDataProblem(label, err) {
  let who = 'not signed in';
  try {
    if (auth && auth.currentUser) { const c = (await auth.currentUser.getIdTokenResult()).claims; who = `signed in, active ${c.active === true ? 'yes' : 'no'}, manager ${c.mgmt === true ? 'yes' : 'no'}`; }
  } catch (e) { who = 'sign-in could not be read'; }
  if (!waitingListeners.has(label)) return;   // it loaded while we were looking
  let b = document.getElementById('dataProblem');
  if (!b) {
    b = document.createElement('div'); b.id = 'dataProblem'; b.setAttribute('role', 'alert');
    b.style.cssText = 'position:fixed;left:10px;right:10px;bottom:calc(10px + env(safe-area-inset-bottom));z-index:100001;padding:14px;border-radius:12px;background:#b91c1c;color:#fff;font-size:.88rem;font-weight:600;line-height:1.35;box-shadow:0 8px 30px rgba(0,0,0,.45)';
    b.innerHTML = '<div>Can\u2019t load your jobs yet. Still trying.</div><div id="dataProblemWhy" style="font-weight:400;font-size:.78rem;margin:6px 0 10px;opacity:.9"></div><button type="button" id="dataProblemReload" style="width:100%;padding:10px;border:0;border-radius:8px;background:#fff;color:#7f1d1d;font-weight:700">Try again now</button>';
    document.body.appendChild(b);
    document.getElementById('dataProblemReload').onclick = () => location.reload();
  }
  b.dataset.label = label;
  document.getElementById('dataProblemWhy').textContent = `${label}: ${(err && (err.code || err.message)) || 'unknown'} \u00b7 ${who} \u00b7 ${navigator.onLine ? 'online' : 'offline'} \u00b7 v127`;
}
function dataArrived(label) {
  const b = document.getElementById('dataProblem');
  if (b && CORE_DATA.includes(label) && !CORE_DATA.some(l => waitingListeners.has(l))) b.remove();
}
// a fresh or renewed sign-in: retry anything that is waiting straight away, rather than at its next turn
let lastKick = 0;   // at most once every half minute: renewing the sign-in also counts as a "new" one, and must not go round in circles
if (auth) auth.onIdTokenChanged(u => {
  if (!u || !waitingListeners.size || Date.now() - lastKick < 30000) return;
  lastKick = Date.now();
  setTimeout(() => [...waitingListeners.values()].forEach(retry => retry()), 600);
});

function initFirestoreSync() {
  if (!db) {
    console.warn('Firestore SDK not loaded, using REST fallback');
    fetchRestFallback();
    return;
  }

  // Real-time Users Collection Sync & Auto-Approval Login
  listenWithRetry('users', onErr => db.collection('users').onSnapshot(snapshot => {
    allUsers = snapshot.docs.map(doc => {
      const d = doc.data();
      delete d.password_hash; delete d.temp_password; // never keep credentials in memory or the local cache
      return { ...d, id: d.id || doc.id };
    });

    const storedUserId = localStorage.getItem('gvd_current_user_id');
    const activeUserId = currentUser ? currentUser.id : storedUserId;

    if (activeUserId) {
      const updated = allUsers.find(u => String(u.id) === String(activeUserId));
      if (updated) {
        if (updated.email === 'phil@gvdcontracts.com') {
          updated.role = 'Owner';
          updated.status = 'Active';
        }
        if (updated.status === 'Active') {
          const awaitingApprovalEl = document.getElementById('view-awaiting-approval');
          const isAwaitingView = awaitingApprovalEl && awaitingApprovalEl.style.display !== 'none';
          const wasPending = !currentUser || currentUser.status === 'Pending' || currentUser.status === 'Pending Approval';
          
          if (wasPending || isAwaitingView) {
            currentUser = updated;
            onUserAuthenticated(currentUser);
            showGreenToast('🎉 Account Approved! Welcome to Works Planner.');
          } else {
            currentUser = updated;
          }
        }
      }
    }

    saveLocalStorageData();
    updatePendingUsersBadge();
    renderSoon();
  }, onErr));

  // Real-time Sites Collection Sync (with deduplication)
  listenWithRetry('sites', onErr => db.collection('sites').onSnapshot(snapshot => {
    allSites = snapshot.docs.map(doc => {
      const d = doc.data();
      return { ...d, id: parseInt(d.id || doc.id) };
    });
    deduplicateSites();
    saveLocalStorageData();
    if (currentCustomerToken) {
      loadCustomerPublicView(currentCustomerToken);
      return;
    }
    renderSoon();
    fsMarkReady('sites');
  }, onErr));


  // Real-time Shifts Collection Sync
  listenWithRetry('shifts', onErr => db.collection('shifts').onSnapshot(snapshot => {
    const newShifts = snapshot.docs.map(doc => {
      const d = doc.data();
      return { ...d, id: parseInt(d.id || doc.id) };
    });

    knownShiftIds = new Set(newShifts.map(s => parseInt(s.id)));
    allShifts = newShifts;
    deduplicateShifts();
    saveLocalStorageData();
    if (currentCustomerToken) {
      loadCustomerPublicView(currentCustomerToken);
      return;
    }
    renderSoon();
    if (typeof refreshFinanceViews === 'function') refreshFinanceViews();
    fsMarkReady('shifts');
  }, onErr));

  // Real-time Photos Collection Sync
  listenWithRetry('photos', onErr => db.collection('photos').onSnapshot(snapshot => {
    allPhotos = snapshot.docs.map(doc => {
      const d = doc.data();
      return { ...d, id: String(d.id || doc.id) };
    });
    saveLocalStorageData();
    if (activeSiteId) loadProjectPage(activeSiteId);
  }, onErr));

  // Real-time PDFs Collection Sync.
  // Management reads everything. Everyone else reads plain documents (type pdf/excel) only, never invoices:
  // the database rules refuse anything wider, so invoices cannot be read outside the app either.
  const applyPdfs = docs => {
    allPdfs = docs.map(d => ({ ...d, id: String(d.id) })).filter(canSeePdf);
    saveLocalStorageData();
    if (activeSiteId) loadProjectPage(activeSiteId);
    const invView = document.getElementById('view-invoices');
    if (invView && invView.style.display !== 'none') renderInvoiceRegister();
    fsMarkReady('pdfs');
  };
  if (isManagementUser(currentUser)) {
    listenWithRetry('pdfs', onErr => db.collection('pdfs').onSnapshot(snapshot => {
      applyPdfs(snapshot.docs.map(doc => { const d = doc.data(); return { ...d, id: d.id || doc.id }; }));
    }, onErr));
  } else {
    listenWithRetry('pdfs', onErr => db.collection('pdfs').where('file_type', 'in', ['pdf', 'excel']).onSnapshot(snapshot => {
      applyPdfs(snapshot.docs.map(doc => { const d = doc.data(); return { ...d, id: d.id || doc.id }; }));
    }, onErr));
  }

  // Real-time App Settings Sync
  if (isManagementUser(currentUser)) {
    // the job details Logic keeps for each site (customer, client, scheme, dates) and each job's checklist progress
    listenWithRetry('site_logic', onErr => db.collection('site_logic').onSnapshot(snap => {
      allSiteLogic = {}; snap.docs.forEach(d => { allSiteLogic[d.id] = d.data(); });
      if (document.getElementById('sitesListContainer') && !activeSiteId) renderSitesList();
      else if (activeSiteId) { const st = allSites.find(x => parseInt(x.id) === activeSiteId); if (st) renderProjectLogicInfo(st); }
      const pb = document.getElementById('plannerTableBody');
      if (pb && pb.offsetParent) renderPlannerView();   // start dates show on the planner as soon as Logic changes them
    }, onErr));
    listenWithRetry('checklist_items', onErr => db.collection('checklist_items').onSnapshot(snap => {
      const t = {};
      snap.docs.forEach(d => { const x = d.data(), k = String(x.liveRef || ''); if (!k) return; (t[k] ??= { n: 0, sum: 0, done: 0 }); t[k].n++; t[k].sum += Number(x.status) || 0; if (x.status === 2) t[k].done++; });
      siteChecklist = t;
      if (document.getElementById('sitesListContainer') && !activeSiteId) renderSitesList();
      else if (activeSiteId) { const st = allSites.find(x => parseInt(x.id) === activeSiteId); if (st) renderProjectLogicInfo(st); }
    }, onErr));
  }
  listenWithRetry('settings', onErr => db.collection('settings').doc('app').onSnapshot(doc => {
    if (doc.exists) {
      appSettings = doc.data();
      document.body.classList.toggle('finance-in-logic', appSettings.finance_engine === 'server');   // finance now runs from GVD Logic
      saveLocalStorageData();
      updateBrandingUI();
    }
    fsMarkReady('settings');
  }, onErr));
}

function triggerShiftNotification(shift, customTitle = '🚨 New Shift Assigned!') {
  if (!shift || !shift.operative_id) return;
  const targetUserId = String(shift.operative_id);
  const site = allSites.find(s => parseInt(s.id) === parseInt(shift.site_id));
  const siteName = site ? site.address : `Site #${shift.site_id}`;
  const title = customTitle;
  const msg = `Date: ${shift.shift_date}\nSite: ${siteName}\nTask: ${shift.task}`;

  // Target notification in Firestore so assigned operative phone receives push even in background
  if (db) {
    db.collection('notifications').add({
      target_user_id: targetUserId,
      title: title,
      body: msg,
      shift_id: shift.id,
      site_id: shift.site_id,
      timestamp: firebase.firestore.FieldValue.serverTimestamp()
    }).catch(err => console.warn('Failed to post target notification to Firestore:', err));
  }

  // Only trigger local browser notification if the logged-in user IS the assigned operative
  if (currentUser && String(currentUser.id) === targetUserId) {
    const isMuted = localStorage.getItem('gvd_push_muted') === 'true';
    if (!isMuted && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(title, { body: msg, icon: '/icon-192.png' });
      } catch (e) {}
    }
  }
}

async function fetchRestFallback() {
  try {
    const res = await fetch(REST_FALLBACK_URL);
    if (res.ok) {
      const json = await res.json();
      if (json && json.data) {
        allUsers = json.data.users || [];
        allSites = json.data.sites || [];
        allShifts = json.data.shifts || [];
        allPhotos = json.data.photos || [];
        allPdfs = (json.data.pdfs || []).filter(canSeePdf);
        if (json.data.settings) appSettings = json.data.settings;
        saveLocalStorageData();
        renderActiveView();
      }
    }
  } catch (e) {
    loadLocalStorageData();
  }
}

// ---- GVD Hub single sign-on: when this app is opened inside the Hub, the Hub signs management in once and hands us a
// GVD Live ID token. We swap it for a normal session on the server. Only messages from the Hub itself are accepted.
const HUB_ORIGIN = USE_EMULATOR ? 'http://localhost:5056' : 'https://gvd-hub.web.app';
let ssoBusy = false;
// While the Hub is handing over the sign-in, show a plain splash instead of flashing the login page
let ssoSplashTimer = null, ssoAskTimer = null;
function showSsoSplash() {
  if (document.getElementById('ssoSplash')) return;
  const d = document.createElement('div');
  d.id = 'ssoSplash';
  d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0b1020;color:#8a93b5;display:grid;place-items:center;font:15px -apple-system,BlinkMacSystemFont,sans-serif';
  d.innerHTML = '<div id="ssoText">Signing you in…</div>';
  d.style.alignContent = 'center'; d.style.gap = '16px'; d.style.padding = '24px'; d.style.textAlign = 'center';
  document.body.appendChild(d);
  // keep asking the Hub (a slow signal used to bring up the sign-in box after 6 seconds); offer the box only if it takes a long time
  ssoAskTimer = setInterval(() => { if (!ssoBusy) window.parent.postMessage({ type: 'gvd-sso-ready' }, HUB_ORIGIN); }, 3000);
  ssoSplashTimer = setTimeout(() => {
    const t = document.getElementById('ssoText');
    if (!t) return;
    t.textContent = 'Still connecting. This can take a moment on a weak signal.';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn btn-outline'; b.textContent = 'Sign in here instead'; b.style.width = 'auto'; b.style.justifySelf = 'center';
    b.onclick = hideSsoSplash;
    d.appendChild(b);
  }, 15000);
}
function hideSsoSplash() {
  clearTimeout(ssoSplashTimer);
  clearInterval(ssoAskTimer);
  const d = document.getElementById('ssoSplash');
  if (d) d.remove();
}
// Operatives strip above the planner: one scrolling row by default, "Show all" wraps every name (remembered on this device)
function setupHubSso() {
  if (window.parent === window || !auth) return;
  showSsoSplash();
  window.addEventListener('message', async e => {
    if (e.origin !== HUB_ORIGIN || !e.data) return;
    if (e.data.type === 'gvd-sso-logout') {
      localStorage.removeItem('gvd_current_user_id');
      await auth.signOut().catch(() => {});
      window.location.reload();
      return;
    }
    if (e.data.type === 'gvd-open-shift') {   // a GVD Live alert was tapped on this device: open that shift (and so mark it seen)
      const id = parseInt(e.data.shiftId);
      if (isNaN(id)) return;
      let tries = 0;
      const t = setInterval(() => {
        if (allShifts.some(x => parseInt(x.id) === id)) { clearInterval(t); openShiftDetailModal(id); }
        else if (++tries > 40) clearInterval(t);   // waits up to ~12 s for the shifts to load after signing in
      }, 300);
      return;
    }
    if (e.data.type !== 'gvd-sso' || !e.data.idToken || ssoBusy) return;
    ssoBusy = true;
    try {
      const res = await callFn('liveSsoSession', { idToken: e.data.idToken });
      if (currentUser && String(currentUser.id) === String(res.user.id) && auth.currentUser) { hideSsoSplash(); return; } // already this person
      if (currentUser && String(currentUser.id) !== String(res.user.id)) {   // the Hub is signed in as someone else
        await signInWithServerSession(res);
        window.location.reload();
        return;
      }
      await signInWithServerSession(res);
      startSyncOnce();
      onUserAuthenticated();
    } catch (err) {
      console.warn('Hub sign-in failed:', err.message);
      if (err.code === 'permission-denied') hideSsoSplash();   // a real refusal; anything else (signal, server waking) is tried again
    }
    finally { ssoBusy = false; }
  });
  window.parent.postMessage({ type: 'gvd-sso-ready' }, HUB_ORIGIN);
}

// -------------------------------------------------------------------
// INITIALIZATION & ROUTING
// -------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', async () => {
  loadLocalStorageData();
  setupEventListeners();
  setupFileViewer();
  setupHubSso();
  setupFeedbackListeners();
  setupChatListeners();
  setupCustomerInvoiceListeners();
  registerServiceWorker();

  // Check URL query for customer token (e.g. ?customer=TOKEN). Customers never sign in and never touch the database directly.
  const urlParams = new URLSearchParams(window.location.search);
  const custToken = urlParams.get('customer');
  if (custToken) {
    loadCustomerPublicView(custToken);
    return;
  }

  // Link from the password reset email (?reset=TOKEN): show the new-password form, no sign-in needed
  const resetTok = urlParams.get('reset');
  if (resetTok) {
    document.getElementById('resetToken').value = resetTok;
    showView('view-reset-password');
    return;
  }

  if (!auth) { showView('view-login'); return; }

  // An invite link (?join=1) on a device with nobody signed in. A device already signed in just opens as usual.
  if (urlParams.has('join') && !localStorage.getItem('gvd_current_user_id')) { showJoinForm(); return; }

  // Restore a signed-in session: Firebase keeps the sign-in, and we ask the server for fresh role claims.
  const fbUser = await new Promise(resolve => { const off = auth.onAuthStateChanged(u => { off(); resolve(u); }); });
  const storedUserId = localStorage.getItem('gvd_current_user_id');
  if (currentUser) return;   // the Hub signed us in while we were waiting
  if (fbUser && storedUserId && fbUser.uid === storedUserId) {
    // Open at once with the saved details and lists; the server is asked behind the scenes. (The database rules still decide what
    // can really be read or changed, so nothing is trusted just because it is saved on the device.)
    const known = allUsers.find(u => String(u.id) === String(storedUserId));
    if (known && known.status === 'Active' && !known.must_change_password) {
      currentUser = known;
      startSyncOnce();
      onUserAuthenticated();
      confirmSessionBehind(storedUserId);
      return;
    }
    try {
      const res = await callFn('refreshSession');
      await signInWithServerSession(res);
      if (res.user.status === 'Active') {
        startSyncOnce();
        onUserAuthenticated();
      } else {
        showView('view-awaiting-approval');
        watchApproval(res.user.id);
      }
      return;
    } catch (err) {
      console.warn('Session refresh failed:', err);
      if (err.code === 'unauthenticated' || err.code === 'permission-denied') {
        await auth.signOut().catch(() => {});
        localStorage.removeItem('gvd_current_user_id');
      } else {
        // offline: carry on with the cached record; the data listeners resume when the connection returns
        const cached = allUsers.find(u => String(u.id) === String(storedUserId));
        if (cached && cached.status === 'Active') {
          currentUser = cached;
          startSyncOnce();
          onUserAuthenticated();
          return;
        }
      }
    }
  } else if (storedUserId) {
    localStorage.removeItem('gvd_current_user_id'); // saved before sign-in moved to the server: sign in once more
  }

  showView('view-login');
});

// The check that used to hold the app back on every opening: a fresh sign-in with up-to-date permissions, without making anyone wait
async function confirmSessionBehind(userId, attempt = 0) {
  try {
    const res = await callFn('refreshSession');
    if (!currentUser || String(currentUser.id) !== String(userId)) return;   // signed out, or someone else, meanwhile
    const before = currentUser;
    await signInWithServerSession(res);
    currentUser = { ...before, ...res.user };
    if (res.user.status !== 'Active' || res.user.role !== before.role || res.must_change_password) {   // something real changed: start again properly
      // the saved copy must say so before reloading, or the next opening would "discover" the same change again, over and over
      allUsers = allUsers.map(u => (String(u.id) === String(userId) ? { ...u, ...res.user, must_change_password: !!res.must_change_password } : u));
      saveLocalStorageData(); flushLocalCache();
      window.location.reload();
    }
  } catch (err) {
    console.warn('Session check:', err.message);
    if (err.code === 'unauthenticated' || err.code === 'permission-denied') {
      await auth.signOut().catch(() => {});
      localStorage.removeItem('gvd_current_user_id');
      window.location.reload();
    } else if (attempt < 5) setTimeout(() => confirmSessionBehind(userId, attempt + 1), 5000 * (attempt + 1));   // no signal yet
  }
}

function onUserAuthenticated() {
  if (!currentUser) return;
  requestAnimationFrame(() => requestAnimationFrame(hideSsoSplash));   // lift the splash only once the signed-in screen has painted

  if (currentUser.must_change_password) {
    document.getElementById('appHeader').style.display = 'none';
    showView('view-reset-password');
    return;
  }

  touchLastActive();

  localStorage.setItem('gvd_current_user_id', currentUser.id);
  // remember the Draft / Live choice: it used to reset to Live every time the app was closed and reopened
  try { isDraftPlanningMode = localStorage.getItem(draftModeKey()) === 'true'; } catch (e) {}
  try { updatePlanningModeToggleUI(); } catch (e) {}
  restorePushState();
  if (isDraftPlanningMode) setTimeout(() => showGreenToast('🛠️ Draft Mode is still on: shift notifications are paused'), 1500);
  document.getElementById('appHeader').style.display = 'flex';
  document.getElementById('userNameText').textContent = currentUser.full_name;
  const nameEl = document.getElementById('userNameText');
  nameEl.style.cursor = 'pointer'; nameEl.title = 'My invoice and details';
  nameEl.onclick = () => { activeSiteId = null; showView('view-my-invoice'); };

  if ('Notification' in window && Notification.permission === 'granted') {
    const dot = document.getElementById('bellStatusDot');
    if (dot) dot.classList.add('active');
  }

  if (currentUser.email === 'phil@gvdcontracts.com') {
    currentUser.role = 'Owner';
    currentUser.status = 'Active';
  }

  const roleBadge = document.getElementById('userRoleBadge');
  roleBadge.textContent = currentUser.role;
  roleBadge.className = `badge-role ${currentUser.role.toLowerCase()}`;

  const isOwnerOrAdmin = isOwnerOrAdminUser(currentUser);
  const isManagerOrHigher = isManagementUser(currentUser);
  document.getElementById('appHeader').classList.toggle('nav-collapsible', isManagerOrHigher);

  // Role permissions UI visibility
  // Tab panels are shown/hidden by the tab buttons, so only ever force-hide them here
  const applyRoleVisibility = (el, allowed) => {
    if (allowed && el.classList.contains('project-tab-content')) return;
    el.style.display = allowed ? '' : 'none';
  };
  document.querySelectorAll('.admin-only').forEach(el => applyRoleVisibility(el, isOwnerOrAdmin));
  document.querySelectorAll('.manager-admin-only').forEach(el => applyRoleVisibility(el, isManagerOrHigher));
  document.querySelectorAll('.op-only').forEach(el => {
    el.style.display = (!isManagerOrHigher) ? '' : 'none';
  });

  // Tell the phone menu how many boxes this role has, so each row fills the full width
  const navMenuEl = document.getElementById('navMenu');
  navMenuEl.dataset.count = Array.from(navMenuEl.querySelectorAll('.nav-item')).filter(b => b.style.display !== 'none').length;

  updateBrandingUI();
  updatePendingUsersBadge();
  refreshBranchSelect();
  registerDevicePushSubscription(false);
  updateCleanPushUI();
  if (isManagerOrHigher) startLeaveSync();
  startPOSync();
  startFeedbackSync();
  startChatSync();
  if (isManagerOrHigher) startFinanceSync();
  if (typeof startMyInvoiceSync === 'function' && true) startMyInvoiceSync();

  const wantView = new URLSearchParams(window.location.search).get('view');   // a planner / labour sheet opened in its own window
  if (isManagerOrHigher) {
    showView(wantView === 'labour-sheet' ? 'view-labour-sheet' : 'view-planner');
  } else {
    showView('view-my-shifts');
  }

  // Check URL query parameters for notification tap target (e.g. ?openShift=101)
  const urlParams = new URLSearchParams(window.location.search);
  const openShiftId = urlParams.get('openShift');
  if (openShiftId) {
    const sId = parseInt(openShiftId);
    if (!isNaN(sId)) {
      setTimeout(() => openShiftDetailModal(sId), 300);
    }
  }
}

async function performVersionedResetMigration() {
  const RESET_VERSION = 'gvd_pwa_reset_v5';
  if (localStorage.getItem(RESET_VERSION) === 'completed') return;

  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const reg of registrations) {
        try {
          const sub = await reg.pushManager.getSubscription();
          if (sub) await sub.unsubscribe().catch(() => null);
        } catch (e) {}
        await reg.unregister().catch(() => null);
      }
    }
    localStorage.removeItem('gvd_push_subscribed');
    localStorage.removeItem('gvd_push_muted');
  } catch (err) {
    console.warn('Migration cleanup error:', err);
  }

  localStorage.setItem(RESET_VERSION, 'completed');
  console.log('Cleaned legacy PWA service workers and subscriptions (v4 reset)');
}

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    await performVersionedResetMigration();
    navigator.serviceWorker.register('/sw.js').catch(err => console.warn('SW failed:', err));
  }
}

function updateBrandingUI() {
  const appName = appSettings.app_name || 'GVD LIVE';
  document.title = appName;
  document.getElementById('appTitleText').textContent = appName;
  document.getElementById('loginTitleText').textContent = appName;
  document.getElementById('printAppName').textContent = appName;

  const logoUrl = appSettings.logo_url || '/gvd-logo.png';
  const logoImg = document.getElementById('appLogoImg');
  if (logoImg) logoImg.src = logoUrl;

  const printLogo = document.getElementById('printLogoImg');
  if (printLogo) printLogo.src = logoUrl;

  const custPubLogo = document.getElementById('custPubLogoImg');
  if (custPubLogo) custPubLogo.src = logoUrl;
}

// -------------------------------------------------------------------
// VIEW NAVIGATION
// -------------------------------------------------------------------
function showView(viewId) {
  document.querySelectorAll('.app-view, .auth-wrapper').forEach(el => {
    el.style.display = 'none';
  });

  const targetView = document.getElementById(viewId);
  if (targetView) targetView.style.display = 'block';
  if (viewId === 'view-my-shifts') myShiftsTab = 'today';
  if (viewId === 'view-labour-sheet') currentLabourWeekOffset = 0;   // always open on the current week
  updateMobileMenuLabel(viewId);

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.target === viewId || ((viewId === 'view-invoices' || viewId === 'view-reports') && btn.dataset.target === 'view-finance'));
  });

  renderActiveView();
}

function updateMobileMenuLabel(viewId) {
  const btn = document.getElementById('btnMobileMenu');
  if (!btn) return;
  const navBtn = Array.from(document.querySelectorAll('.nav-item')).find(b => b.dataset.target === viewId && b.offsetParent !== null) ||
    Array.from(document.querySelectorAll('.nav-item')).find(b => b.dataset.target === viewId);
  const lblEl = navBtn ? navBtn.querySelector('.nav-lbl') : null;
  const label = lblEl ? lblEl.textContent.trim() : '';
  btn.textContent = label ? `☰ ${label}` : '☰ Menu';
  document.getElementById('appHeader').classList.remove('menu-open');
}

// ---- Accident Book report form, shown inside GVD Live and signed in with the person's Live login ----
const ACCIDENT_ORIGIN = location.hostname === 'localhost' ? 'http://localhost:5099' : 'https://gvd-accident.web.app';
async function sendAccidentToken() {
  const f = document.getElementById('accidentFrame');
  if (!f || !f.contentWindow || !auth || !auth.currentUser) return;
  try { f.contentWindow.postMessage({ type: 'gvd-sso', idToken: await auth.currentUser.getIdToken() }, ACCIDENT_ORIGIN); } catch (e) { console.warn('Accident Book sign-in hand-over failed', e); }
}
function ensureAccidentFrame() {
  const f = document.getElementById('accidentFrame');
  if (!f) return;
  if (!f.getAttribute('src')) { f.onload = sendAccidentToken; f.src = ACCIDENT_ORIGIN + '/#/report'; }
  else sendAccidentToken();
}
window.addEventListener('message', ev => { if (ev.origin === ACCIDENT_ORIGIN && ev.data && ev.data.type === 'gvd-sso-ready') sendAccidentToken(); });

// Several lists arrive within moments of each other on opening: draw the screen once for the lot
let renderQueued = null;
function renderSoon() {
  if (renderQueued) return;
  renderQueued = setTimeout(() => { renderQueued = null; renderActiveView(); }, 60);
}

function renderActiveView() {
  const activeViewEl = document.querySelector('.app-view:not([style*="display: none"])');
  if (!activeViewEl) return;

  const viewId = activeViewEl.id;
  refreshBranchSelect();
  if (viewId === 'view-planner') {
    renderPlannerView();
  } else if (viewId === 'view-my-shifts') {
    renderMyShiftsView();
  } else if (viewId === 'view-projects' || viewId === 'view-my-projects') {
    renderSitesList();
  } else if (viewId === 'view-labour-sheet') {
    renderLabourSheetView();
  } else if (viewId === 'view-accident') {
    ensureAccidentFrame();
  } else if (viewId === 'view-admin') {
    renderAdminSettingsView();
  } else if (viewId === 'view-invoices') {
    renderInvoicesView();
  } else if (viewId === 'view-finance') {
    renderFinanceView();
  } else if (viewId === 'view-reports') {
    renderReportsView();
  } else if (viewId === 'view-my-invoice') {
    if (typeof renderMyInvoiceView === 'function') renderMyInvoiceView();
  } else if (viewId === 'view-feedback') {
    renderFeedbackView();
  } else if (viewId === 'view-chat') {
    renderChatView(true);
  }
}

// Helper: Calculate Date Range
function getWeekDays(weekOffset = 0) {
  const now = new Date();
  const dayOfWeek = now.getDay();
  const diffToMon = (dayOfWeek === 0 ? -6 : 1 - dayOfWeek) + (weekOffset * 7);

  const monday = new Date(now);
  monday.setDate(now.getDate() + diffToMon);

  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    days.push(d);
  }
  return days;
}

const USER_COLOR_PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#84cc16', '#06b6d4', '#a855f7', '#eab308'];

// Colour chosen by an admin, otherwise a stable automatic one so everyone is distinguishable
function userColor(userOrId) {
  const u = typeof userOrId === 'object' && userOrId ? userOrId : allUsers.find(x => String(x.id) === String(userOrId));
  if (u && /^#[0-9a-fA-F]{6}$/.test(u.color || '')) return u.color;
  const key = String(u ? u.id : userOrId || '');
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return USER_COLOR_PALETTE[h % USER_COLOR_PALETTE.length];
}

const SITE_INFO_FIELDS = [
  ['info_tiling', 'Tiling', '🔲'],
  ['info_flooring', 'Flooring', '🪵'],
  ['info_paint', 'Paint', '🎨']
];

// Read-only info boxes (only the ones that have been filled in) shown to operatives
function siteInfoHtml(site) {
  if (!site) return '';
  const rows = SITE_INFO_FIELDS.filter(([key]) => (site[key] || '').trim())
    .map(([key, label, icon]) => `<div style="padding: 10px 12px; border-radius: var(--radius-sm); border: 1px solid var(--primary); border-left: 5px solid var(--primary); background-color: rgba(59, 130, 246, 0.08); margin-bottom: 8px;">
      <strong style="font-size: 0.85rem; color: var(--primary);">${icon} ${label.toUpperCase()}</strong>
      <div style="font-size: 1rem; margin-top: 3px; white-space: pre-wrap;">${diaryEsc(site[key])}</div>
    </div>`).join('');
  return rows ? `<div style="margin: 4px 0 12px;">${rows}</div>` : '';
}

// Editable info boxes in the planner's site column (managers/admins)
let adminOpsOpen = false;
const siteInfoOpen = new Set();   // sites whose notes boxes are unfolded, so a redraw does not fold them while someone types
document.addEventListener('toggle', e => {
  const d = e.target;
  if (d && d.classList && d.classList.contains('site-info-details')) { d.open ? siteInfoOpen.add(d.dataset.siteId) : siteInfoOpen.delete(d.dataset.siteId); }
}, true);
function siteInfoEditorHtml(site) {
  const filled = SITE_INFO_FIELDS.filter(([key]) => (site[key] || '').trim()).length;
  return `<details class="site-info-details" data-site-id="${site.id}" ${siteInfoOpen.has(String(site.id)) ? 'open' : ''}><summary>Site info${filled ? ` (${filled} set)` : ''}</summary><div class="site-info-editor" style="margin-top: 6px;">${SITE_INFO_FIELDS.map(([key, label, icon]) => `
    <label style="display: block; font-size: 0.7rem; font-weight: 700; color: var(--text-muted); margin-top: 6px;">${icon} ${label.toUpperCase()}</label>
    <textarea class="form-control site-info-input" data-site-id="${site.id}" data-field="${key}" rows="2" placeholder="Not set" style="font-size: 0.8rem; padding: 4px 6px; min-height: 0; resize: vertical;">${diaryEsc(site[key] || '')}</textarea>`).join('')}</div></details>`;
}

async function saveSiteInfo(siteId, field, value) {
  const site = allSites.find(s => parseInt(s.id) === parseInt(siteId));
  if (!site || (site[field] || '') === value) return;
  site[field] = value;
  if (db) await db.collection('sites').doc(String(site.id)).update({ [field]: value }).catch(err => alert('Could not save: ' + err.message));
  saveLocalStorageData();
  showGreenToast(value ? 'Site info saved - operatives can now see it' : 'Site info cleared');
}

// Rolling 7-day window starting today (offset moves it 7 days at a time)
// A fixed calendar week, Monday to Sunday, so the columns do not slide along as the days pass. offset 0 = this week.
function getRollingDays(offset = 0) {
  const start = new Date();
  start.setHours(12, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7) + offset * 7);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return d;
  });
}

function isWeekendDay(d) {
  return d.getDay() === 0 || d.getDay() === 6;
}

function formatDateISO(d) {
  return d.toISOString().split('T')[0];
}

function formatUKDate(dateInput) {
  if (!dateInput) return '';
  let d;
  if (dateInput instanceof Date) {
    d = dateInput;
  } else if (typeof dateInput === 'string') {
    if (dateInput.includes('T')) {
      d = new Date(dateInput);
    } else {
      const parts = dateInput.split('-');
      if (parts.length === 3) {
        const year = parseInt(parts[0]);
        const month = parseInt(parts[1]) - 1;
        const day = parseInt(parts[2]);
        d = new Date(year, month, day);
      } else {
        d = new Date(dateInput);
      }
    }
  } else {
    d = new Date(dateInput);
  }

  if (isNaN(d.getTime())) return String(dateInput);

  const dayStr = String(d.getDate()).padStart(2, '0');
  const monthStr = String(d.getMonth() + 1).padStart(2, '0');
  const yearStr = String(d.getFullYear());
  return `${dayStr}/${monthStr}/${yearStr}`;
}

// Status from GVD Logic (Confirmed, WIP, On hold...): shown for jobs published from Logic
const JOB_STATUS_STYLE = { approved: '#dcfce7;color:#166534', wip: '#dbeafe;color:#1e40af', on_hold: '#fef3c7;color:#92400e', awaiting_certs: '#fef3c7;color:#92400e', completed: '#e2e8f0;color:#334155' };
function jobStatusBadgeHtml(site) {
  if (!site || !site.job_status) return '';
  return `<span class="site-type-badge" style="background:${JOB_STATUS_STYLE[site.job_status_key] || '#e2e8f0;color:#334155'}">${diaryEsc(site.job_status)}</span>`;
}
function siteTypeBadgeHtml(site) {
  return (site.construction_type ? `<span class="site-type-badge ${site.construction_type.toLowerCase()}">${site.construction_type}</span>` : '') + jobStatusBadgeHtml(site);
}

function formatShortUKDayDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return formatDateShort(new Date(y, m - 1, d));
}

function formatDateShort(d) {
  const dayName = d.toLocaleDateString('en-GB', { weekday: 'short' });
  return `${dayName} ${formatUKDate(d)}`;
}

function formatUKDateTime(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

// -------------------------------------------------------------------
// SYNC ALL & SITE PLANNING PUBLISH ENGINE
// -------------------------------------------------------------------
function showGreenToast(msg) {
  let toast = document.getElementById('greenToastNotification');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'greenToastNotification';
    toast.style.position = 'fixed';
    toast.style.bottom = '24px';
    toast.style.right = '24px';
    toast.style.backgroundColor = '#10b981';
    toast.style.color = '#ffffff';
    toast.style.padding = '12px 20px';
    toast.style.borderRadius = '8px';
    toast.style.fontWeight = '700';
    toast.style.fontSize = '0.9rem';
    toast.style.boxShadow = '0 10px 25px -5px rgba(16, 185, 129, 0.4)';
    toast.style.zIndex = '99999';
    toast.style.transition = 'all 0.3s ease';
    toast.style.display = 'flex';
    toast.style.alignItems = 'center';
    toast.style.gap = '8px';
    document.body.appendChild(toast);
  }
  toast.innerHTML = msg;
  toast.style.opacity = '1';
  toast.style.transform = 'translateY(0)';

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
  }, 2200);
}

// -------------------------------------------------------------------
// LIVE CLOUD PLANNING VS DRAFT LOGISTICS TOGGLE ENGINE
// -------------------------------------------------------------------
function updatePlanningModeToggleUI() {
  const btn = document.getElementById('btnTogglePlanningMode');
  if (!btn) return;

  if (isDraftPlanningMode) {
    btn.innerHTML = '🛠️ Draft Mode (Notifications Paused)';
    btn.className = 'btn btn-sm manager-admin-only';
    btn.style.background = 'linear-gradient(135deg, #f59e0b, #d97706)';
    btn.style.borderColor = '#f59e0b';
    btn.style.color = '#ffffff';
    btn.style.boxShadow = '0 4px 12px rgba(245, 158, 11, 0.35)';
  } else {
    btn.innerHTML = '⚡ Live Mode (Push Notifications ON)';
    btn.className = 'btn btn-sm manager-admin-only';
    btn.style.background = 'linear-gradient(135deg, #10b981, #059669)';
    btn.style.borderColor = '#10b981';
    btn.style.color = '#ffffff';
    btn.style.boxShadow = '0 4px 12px rgba(16, 185, 129, 0.35)';
  }
}

async function handleTogglePlanningMode() {
  isDraftPlanningMode = !isDraftPlanningMode;
  try { localStorage.setItem(draftModeKey(), isDraftPlanningMode ? 'true' : 'false'); } catch (e) {}
  updatePlanningModeToggleUI();

  if (isDraftPlanningMode) {
    showGreenToast('🛠️ Draft Mode Active — Notifications Paused while logistically planning');
  } else {
    // Live mode activated! Push notifications for all pending/modified draft shifts
    const todayStr = new Date().toISOString().split('T')[0];
    const pendingShifts = allShifts.filter(s => s.draft_pending === true && s.shift_date >= todayStr);

    for (const shift of pendingShifts) {
      await triggerShiftNotification(shift, '📢 Works Schedule Updated', `Shift on ${shift.shift_date}: ${shift.task}`, true);
      shift.draft_pending = false;
      if (db) {
        try {
          await db.collection('shifts').doc(String(shift.id)).update({ draft_pending: false });
        } catch (e) {
          console.warn('Error clearing draft_pending in Firestore:', e);
        }
      }
    }

    saveLocalStorageData();
    renderActiveView();

    if (pendingShifts.length > 0) {
      showGreenToast(`✅ Live Mode Active — Notifications Sent for ${pendingShifts.length} Shift(s)!`);
    } else {
      showGreenToast('✅ Live Mode Active — Automatic Notifications ON!');
    }
  }
}

// The "alerts are on" flag lives in browser storage, which a phone can clear when the app is fully closed (and the Hub frame is the worst for it).
// So on every sign-in work out the real answer again: the device's own push subscription, or (inside the Hub) the record the Hub saved for this device.
async function restorePushState() {
  try {
    if (!currentUser) return;
    let on = false;
    if (window.parent === window) {
      if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Notification.permission === 'granted') {
        const reg = await navigator.serviceWorker.ready;
        on = !!(await reg.pushManager.getSubscription());
      }
    } else if (db) {
      const snap = await db.collection('users').doc(String(currentUser.id)).collection('subscriptions').get();
      on = snap.docs.some(d => d.data().user_agent === navigator.userAgent);
    }
    if (on) { try { localStorage.setItem('gvd_push_subscribed', 'true'); } catch (e) {} }
    updateHeaderBellUI();
    if (typeof updateCleanPushUI === 'function') updateCleanPushUI();
  } catch (e) { console.warn('Could not re-check alerts', e); }
}

function updateHeaderBellUI() {
  const dot = document.getElementById('bellStatusDot');
  if (!dot) return;
  const isSubscribed = localStorage.getItem('gvd_push_subscribed') === 'true';
  const perm = ('Notification' in window) ? Notification.permission : 'unsupported';

  // inside the Hub the permission belongs to the Hub page, so the saved flag is what counts
  if ((perm === 'granted' || window.parent !== window) && isSubscribed) {
    dot.className = 'bell-dot active';
    dot.title = 'Push Notifications Active';
  } else if (perm === 'denied') {
    dot.className = 'bell-dot';
    dot.title = 'Push Permission Denied in Settings';
  } else {
    dot.className = 'bell-dot';
    dot.title = 'Tap to Enable Push Notifications';
  }
}

const VAPID_PUBLIC_KEY = 'BAxW9LYu7tAuFQvd30x8Gw1adQDV27hFKnf3DikRxr9SajdzXNUwKrzaMgZk32Qwta7YGr4qAVf7b6qAkShifPM';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function getOrCreateDeviceId() {
  let devId = localStorage.getItem('gvd_device_id');
  if (!devId) {
    devId = 'dev_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now();
    localStorage.setItem('gvd_device_id', devId);
  }
  return devId;
}

const HUB_ORIGINS = ['https://gvd-hub.web.app', 'http://localhost:5099'];
// Asks the Hub page around us to turn on alerts; resolves {status:'ok'|'no-hub'|'fail', msg}
function askHubForPush(type = 'gvd-push-request') {
  return new Promise(resolve => {
    let acked = false, done = false;
    const finish = r => { if (done) return; done = true; window.removeEventListener('message', onMsg); resolve(r); };
    const onMsg = e => {
      if (!HUB_ORIGINS.includes(e.origin) || !e.data) return;
      if (e.data.type === 'gvd-push-ack') acked = true;
      if (e.data.type === 'gvd-push-result') finish(e.data.ok ? { status: 'ok' } : { status: 'fail', msg: e.data.msg });
    };
    window.addEventListener('message', onMsg);
    HUB_ORIGINS.forEach(o => { try { window.parent.postMessage({ type }, o); } catch (x) { /* not that parent */ } });
    setTimeout(() => { if (!acked) finish({ status: 'no-hub' }); }, 2500);   // an older Hub page never answers
    setTimeout(() => finish({ status: 'fail', msg: 'No answer from the Hub' }), 5 * 60 * 1000);
  });
}

async function registerDevicePushSubscription(forceInteractive = false) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    updatePushDiagnosticsUI('Not Supported', 'Browser does not support WebPush', 'Failed');
    return null;
  }

  if (Notification.permission === 'denied') {
    updatePushDiagnosticsUI('Denied', 'Blocked in Settings', 'Failed');
    const guideEl = document.getElementById('iosRecoveryGuidePanel');
    if (guideEl && forceInteractive) guideEl.style.display = 'block';
    return null;
  }

  // Browsers refuse to show the notification prompt to a page that is embedded in another one (as GVD Live is inside the GVD Hub),
  // so inside the Hub we ask the Hub, which is the top-level page, to turn alerts on for this device.
  if (forceInteractive && window.parent !== window && Notification.permission !== 'granted') {
    updatePushDiagnosticsUI('Asking the Hub', 'Waiting for the Hub', 'Pending');
    const r = await askHubForPush();
    if (r.status === 'ok') {
      localStorage.setItem('gvd_push_subscribed', 'true');
      updatePushDiagnosticsUI('Granted (via the Hub)', 'Registered', 'Success');
      updateHeaderBellUI();
      updateCleanPushUI();
      showGreenToast('🔔 Alerts turned on for this device (through the Hub)');
    } else if (r.status === 'no-hub') {
      updatePushDiagnosticsUI('Open in own tab', 'Browsers block the alerts prompt in a frame', 'Failed');
      if (confirm('Your browser will not ask for notification permission here.\n\nOpen GVD LIVE in its own tab now? Turn alerts on there (it only needs doing once on this device).')) {
        window.open('https://gvd-live.web.app/', '_blank', 'noopener');
      }
    } else {
      updatePushDiagnosticsUI('Not turned on', r.msg || 'Cancelled', 'Failed');
    }
    return null;
  }

  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();

    // A subscription made with a different (old) VAPID key can never be delivered to: drop it and re-subscribe.
    if (sub && sub.options && sub.options.applicationServerKey) {
      const current = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
      const existing = new Uint8Array(sub.options.applicationServerKey);
      const same = existing.length === current.length && existing.every((b, i) => b === current[i]);
      if (!same) {
        await sub.unsubscribe().catch(() => null);
        sub = null;
      }
    }

    if (!sub && (Notification.permission === 'granted' || forceInteractive)) {
      if (Notification.permission !== 'granted') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          updatePushDiagnosticsUI('Denied', 'Permission Denied', 'Failed');
          const guideEl = document.getElementById('iosRecoveryGuidePanel');
          if (guideEl) guideEl.style.display = 'block';
          return null;
        }
      }
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
    }

    if (sub && currentUser) {
      const devId = getOrCreateDeviceId();
      const subJson = sub.toJSON();
      const deviceDoc = {
        device_id: devId,
        user_id: String(currentUser.id),
        user_name: currentUser.full_name,
        endpoint: subJson.endpoint,
        keys: subJson.keys,
        user_agent: navigator.userAgent,
        updated_at: new Date().toISOString()
      };

      if (db) {
        // Prune old / duplicate subscription documents for this user endpoint
        const existingSubsSnap = await db.collection('users').doc(String(currentUser.id)).collection('subscriptions').get();
        for (const doc of existingSubsSnap.docs) {
          const d = doc.data();
          if (doc.id !== devId && (d.endpoint === subJson.endpoint || d.device_id === devId)) {
            await db.collection('users').doc(String(currentUser.id)).collection('subscriptions').doc(doc.id).delete().catch(console.warn);
          }
        }
        await db.collection('users').doc(String(currentUser.id)).collection('subscriptions').doc(devId).set(deviceDoc);
      }

      localStorage.setItem('gvd_push_subscribed', 'true');
      updateHeaderBellUI();
      updateCleanPushUI();
      if (forceInteractive) showGreenToast('🔔 Device push subscription registered successfully!');
      return sub;
    }
  } catch (err) {
    console.warn('Push subscription error:', err);
    updateCleanPushUI();
  }
  return null;
}

async function unsubscribeDevicePushSubscription() {
  // alerts turned on from inside the Hub belong to the Hub page, which has to switch them off
  if (window.parent !== window) await askHubForPush('gvd-push-off');
  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await sub.unsubscribe();
      }
    }
    if (db && currentUser) {
      const devId = getOrCreateDeviceId();
      await db.collection('users').doc(String(currentUser.id)).collection('subscriptions').doc(devId).delete().catch(console.warn);
    }
  } catch (e) {
    console.warn('Error unsubscribing:', e);
  }
  localStorage.removeItem('gvd_push_subscribed');
  updateHeaderBellUI();
  showGreenToast('🔕 Push Notifications Disabled');
}

function updateCleanPushUI() {
  const badgeEl = document.getElementById('cleanPushStatusBadge');
  const isSubscribed = localStorage.getItem('gvd_push_subscribed') === 'true';
  const perm = ('Notification' in window) ? Notification.permission : 'unsupported';

  if (badgeEl) {
    if ((perm === 'granted' || window.parent !== window) && isSubscribed) {
      badgeEl.innerHTML = '🟢 <span style="color: #10b981;">Push Notifications Active & Subscribed</span>';
    } else if (perm === 'denied') {
      badgeEl.innerHTML = '🔴 <span style="color: #ef4444;">Push Notifications Blocked in Settings</span>';
    } else {
      badgeEl.innerHTML = '🟡 <span style="color: #f59e0b;">Push Permission Pending</span>';
    }
  }

  const toggleBtn = document.getElementById('btnToggleCleanPush');
  if (toggleBtn) {
    toggleBtn.onclick = async () => {
      toggleBtn.disabled = true;
      toggleBtn.textContent = '⏳ Updating...';
      await registerDevicePushSubscription(true);
      updateCleanPushUI();
      toggleBtn.disabled = false;
      toggleBtn.textContent = '🔔 Enable / Re-sync Push Notifications';
    };
  }
}

function updatePushDiagnosticsUI(permStatus = null, devStatus = null, lastResult = null) {
  const permEl = document.getElementById('diagPermissionStatus');
  const devEl = document.getElementById('diagDeviceStatus');
  const resultEl = document.getElementById('diagLastTestResult');
  const guideEl = document.getElementById('iosRecoveryGuidePanel');

  if (permEl) {
    const perm = permStatus || (('Notification' in window) ? Notification.permission : 'not_supported');
    if (perm === 'granted') {
      permEl.innerHTML = '✅ <span style="color:#10b981;">Granted (Push Active)</span>';
      if (guideEl) guideEl.style.display = 'none';
    } else if (perm === 'denied') {
      permEl.innerHTML = '❌ <span style="color:#ef4444;">Denied (Blocked in Settings)</span>';
      if (guideEl) guideEl.style.display = 'block';
    } else {
      permEl.innerHTML = '⚠️ <span style="color:#f59e0b;">Not Requested (Tap 🔔 or Re-register to prompt)</span>';
      if (guideEl) guideEl.style.display = 'none';
    }
  }

  if (devEl) {
    const isSubscribed = localStorage.getItem('gvd_push_subscribed') === 'true';
    if (devStatus) {
      devEl.textContent = devStatus;
    } else if (isSubscribed) {
      devEl.innerHTML = '✅ <span style="color:#10b981;">Device Registered in Firestore</span>';
    } else {
      devEl.innerHTML = '⚠️ <span style="color:#64748b;">Not Registered</span>';
    }
  }

  if (resultEl && lastResult) {
    resultEl.textContent = lastResult;
  }
}

async function sendTestPushNotification() {
  if (!currentUser) return;
  const resultEl = document.getElementById('diagLastTestResult');
  if (resultEl) resultEl.textContent = '⏳ Backend 10s Timer Active... Lock phone screen now!';

  showGreenToast('⏳ 10-Second Push Timer Started! Lock your phone screen now.');

  const logId = 'log_' + Date.now();
  const eventId = 'evt_' + Math.random().toString(36).substring(2, 8);

  const logDoc = {
    id: logId,
    event_id: eventId,
    event_type: 'TEST_PUSH',
    target_user_id: String(currentUser.id),
    target_user_name: currentUser.full_name,
    title: '🔔 GVD LIVE Test Notification',
    body: 'Genuine server push delivered! (10s backend timer)',
    status: 'queued',
    attempts: 1,
    provider_response: 'Queued on backend timer',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  if (db) {
    await db.collection('notification_logs').doc(logId).set(logDoc).catch(console.warn);
  }

  setTimeout(async () => {
    const result = await dispatchServerPush({
      logId: logId,
      targetUserId: String(currentUser.id),
      title: '🔔 GVD LIVE Test Notification',
      body: 'Server push delivered to your device! (10s backend timer test)',
      url: '/'
    });

    if (resultEl) {
      resultEl.innerHTML = result.success ? `✅ Accepted by Push Service (${result.acceptedCount} device(s))` : `❌ Delivery Failed: ${result.error}`;
    }
  }, 10000);
}

async function dispatchServerPush({ logId = null, targetUserId, title, body, shiftId = null, siteId = null, url = '/', queueViaFirestore = true }) {
  if (!db) return { success: false, error: 'Firestore not loaded' };

  const correlationId = 'corr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
  const targetOp = allUsers.find(u => String(u.id) === String(targetUserId));
  const targetName = targetOp ? targetOp.full_name : 'User #' + targetUserId;

  try {
    const subsSnap = await db.collection('users').doc(String(targetUserId)).collection('subscriptions').get();
    const subs = subsSnap.docs.map(doc => doc.data());

    if (subs.length === 0) {
      if (logId) {
        await db.collection('notification_logs').doc(logId).set({
          id: logId,
          correlation_id: correlationId,
          target_user_id: String(targetUserId),
          target_user_name: targetName,
          title: title,
          body: body,
          status: 'failed',
          provider_response: 'No registered device subscriptions found for target user',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).catch(console.warn);
      }
      renderAdminPushLogs();
      return { success: false, error: 'No device subscriptions found for target user' };
    }

    let apiSuccess = false;
    let providerRespText = '';
    let acceptedCount = 0;

    // 1. Attempt backend push endpoint (if running Node server API)
    try {
      const resp = await fetch('/api/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetUserId: String(targetUserId),
          title: title,
          body: body,
          shiftId: shiftId,
          siteId: siteId,
          correlationId: correlationId,
          subscriptions: subs
        })
      });

      if (resp.ok) {
        const contentType = resp.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = await resp.json();
          apiSuccess = data.success;
          acceptedCount = data.acceptedCount || subs.length;
          providerRespText = data.providerResponse || 'Accepted by Push Service (201 Created)';
        }
      }
    } catch (apiErr) {
      console.warn('Backend /api/push/send fetch error:', apiErr);
    }

    // 2. No Node backend (e.g. Firebase Hosting rewrites /api/* to index.html): hand off to the
    // Firestore `notifications` trigger (Cloud Function / push_worker.js), which does the real
    // encrypted Web Push. Browsers cannot push directly (CORS + payload encryption + private key).
    let queued = false;
    if (!apiSuccess) {
      if (queueViaFirestore) {
        await db.collection('notifications').add({
          target_user_id: String(targetUserId),
          title,
          body,
          site_id: siteId,
          shift_id: shiftId,
          created_at: new Date().toISOString()
        });
      }
      queued = true;
      acceptedCount = subs.length;
      providerRespText = 'Queued for server push via Firestore trigger (delivery not yet confirmed)';
    }

    if (logId) {
      await db.collection('notification_logs').doc(logId).set({
        id: logId,
        correlation_id: correlationId,
        target_user_id: String(targetUserId),
        target_user_name: targetName,
        title: title,
        body: body,
        status: apiSuccess ? 'accepted by push service' : (queued ? 'queued' : 'failed'),
        provider_response: providerRespText || (apiSuccess ? 'Accepted by Push Service (201 Created)' : 'Push Endpoint Failed'),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }).catch(console.warn);
    }

    updateCleanPushUI();
    return { success: apiSuccess || queued, queued, acceptedCount, error: (apiSuccess || queued) ? null : providerRespText };
  } catch (e) {
    console.error('Error dispatching server push:', e);
    return { success: false, error: e.message };
  }
}

async function renderAdminPushLogs() {
  const tableBody = document.getElementById('adminPushLogTableBody');
  if (!tableBody || !db) return;

  try {
    const snap = await db.collection('notification_logs').get();
    const logs = snap.docs.map(d => d.data());
    logs.sort((a, b) => b.created_at.localeCompare(a.created_at));

    if (logs.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 20px;">No push logs recorded yet. Click 'Send Test Notification' above to run diagnostics.</td></tr>`;
      return;
    }

    tableBody.innerHTML = logs.slice(0, 15).map(l => {
      const statusColor = l.status === 'accepted by push service' ? '#10b981' : (l.status === 'queued' ? '#f59e0b' : '#ef4444');
      const timeStr = formatUKDateTime(l.created_at);
      return `
        <tr>
          <td style="font-size: 0.85rem; font-weight: 600; white-space: nowrap;">${timeStr}</td>
          <td style="font-weight: 600;">👤 ${l.target_user_name || 'User #' + l.target_user_id}</td>
          <td><strong style="color: #0284c7;">${l.title}</strong></td>
          <td><span style="background: ${statusColor}22; color: ${statusColor}; padding: 2px 8px; border-radius: 9999px; font-weight: 700; font-size: 0.8rem; text-transform: uppercase;">${l.status}</span></td>
          <td style="font-size: 0.85rem; color: var(--text-muted);">${l.provider_response || '—'}</td>
        </tr>
      `;
    }).join('');
  } catch (e) {
    console.warn('Error loading push logs:', e);
  }
}

async function toggleHeaderNotificationBell() {
  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  const isStandalone = window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches;

  if (isIos && !isStandalone) {
    alert('To receive push notifications on iPhone, tap the Safari Share button (box with arrow), select "Add to Home Screen", then open GVD LIVE from your home screen.');
    return;
  }

  if (!('Notification' in window)) {
    alert('This browser does not support push notifications.');
    return;
  }

  if (Notification.permission === 'denied') {
    alert('Push notifications are blocked in your browser or phone settings. Please allow notifications in Settings for GVD LIVE.');
    updateHeaderBellUI();
    return;
  }

  const isSubscribed = localStorage.getItem('gvd_push_subscribed') === 'true';
  if (isSubscribed) {
    await unsubscribeDevicePushSubscription();
  } else {
    const sub = await registerDevicePushSubscription(true);
    if (sub) {
      showGreenToast('🔔 Push Notifications Enabled & Active');
    }
  }
}

async function triggerShiftNotification(shift, title, body = null, forcePublish = false) {
  if (!shift || !shift.operative_id) return;

  if (isDraftPlanningMode && !forcePublish) {
    shift.draft_pending = true;
    if (db) {
      db.collection('shifts').doc(String(shift.id)).update({ draft_pending: true }).catch(console.warn);
    }
    console.log(`[DRAFT MODE] Shift #${shift.id} marked as draft_pending. Notification suppressed.`);
    return;
  }
  const op = allUsers.find(u => String(u.id) === String(shift.operative_id));
  const site = allSites.find(s => parseInt(s.id) === parseInt(shift.site_id));
  const opName = op ? op.full_name : 'Operative';
  const siteAddress = site ? site.address : formatSiteId(shift.site_id);
  const ukDate = formatUKDate(shift.shift_date);
  const periodStr = shift.shift_period === 'am' ? '🌅 AM' : (shift.shift_period === 'pm' ? '🌙 PM' : '☀️ All Day');

  const messageBody = body || `${opName}: ${shift.task} at ${siteAddress} (${ukDate} - ${periodStr})`;
  const logId = 'log_' + Date.now();

  // 1. Post real-time cloud notification payload to Firestore for targeted operative
  if (db) {
    try {
      // the record that sends the phone alert: same safety net as the shift itself, with a fixed id so it can never be sent twice
      const alertRef = db.collection('notifications').doc();
      const alertData = { target_user_id: String(shift.operative_id), title: title, body: messageBody, site_id: shift.site_id, shift_id: shift.id, created_at: new Date().toISOString() };
      await trackWrite(liveWrite(() => alertRef.set(alertData)), 'alert to ' + opName, () => {}, [{ col: 'notifications', id: alertRef.id, data: alertData }]);

      db.collection('notification_logs').doc(logId).set({
        id: logId,
        event_id: 'shift_evt_' + shift.id,
        shift_id: shift.id,
        target_user_id: String(shift.operative_id),
        target_user_name: opName,
        title: title,
        body: messageBody,
        status: 'queued',
        attempts: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }).catch(console.warn);
    } catch (e) {
      console.warn('Error pushing notification payload to Firestore:', e);
    }
  }

  // 2. Dispatch genuine server push to target operative's registered devices
  await dispatchServerPush({
    logId: logId,
    targetUserId: String(shift.operative_id),
    title: title,
    body: messageBody,
    shiftId: shift.id,
    siteId: shift.site_id,
    url: '/',
    queueViaFirestore: false
  });

  shift.last_notified_at = new Date().toISOString();
  shift.draft_pending = false;
  if (db) {
    db.collection('shifts').doc(String(shift.id)).update({
      last_notified_at: shift.last_notified_at,
      draft_pending: false
    }).catch(console.warn);
  }
}

// -------------------------------------------------------------------
// SITE FINISH DATE + PLANNER ORDERING
// Finish = the last Fixtures & Fittings shift, or the Decoration shift that falls the day after
// a Fixtures & Fittings shift. Sites with no such ending shift have no finish date.
// -------------------------------------------------------------------
// Typo-tolerant: "Fictures and Fittings", "fixtures/fitting", "F&F" and "Decorating" all count
function editDistance(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[m][n];
}

function hasWordLike(text, targets, maxDist) {
  return String(text || '').toLowerCase().split(/[^a-z]+/).some(w => w.length >= 4 && targets.some(t => editDistance(w, t) <= maxDist));
}

function isFixturesShift(task) {
  const t = String(task || '');
  return /\bf\s*(&|and|\/|\+)\s*f\b/i.test(t) || (hasWordLike(t, ['fixtures', 'fixture'], 2) && hasWordLike(t, ['fittings', 'fitting'], 2));
}

function isDecorationShift(task) {
  return hasWordLike(task, ['decoration', 'decorating', 'decorate', 'decorations'], 2);
}

function addDaysISO(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return diaryDateKey(new Date(y, m - 1, d + n));
}

function getSiteFinish(siteId) {
  const shifts = allShifts.filter(sh => parseInt(sh.site_id) === parseInt(siteId));
  const fixtures = shifts.filter(sh => sh.is_finish || isFixturesShift(sh.task)).map(sh => sh.shift_date).filter(Boolean);
  if (fixtures.length === 0) return null;
  const decorations = new Set(shifts.filter(sh => isDecorationShift(sh.task)).map(sh => sh.shift_date));
  const candidates = [...fixtures];
  fixtures.forEach(f => { const next = addDaysISO(f, 1); if (decorations.has(next)) candidates.push(next); });
  const date = candidates.sort().pop();
  return { date, completed: date < diaryDateKey(new Date()) };
}

// Sites finishing soonest first, then sites with no finish date yet, then completed sites last
// Planner status filter (WIP, Confirmed - ready to start, ...) - remembered on this device
let plannerStatusFilter = '';
try { plannerStatusFilter = localStorage.getItem('gvd_planner_status') || ''; } catch (e) {}
const plannerStatusOf = site => site.job_status_key || '__none';
function plannerScopeSites() {
  return allSites.filter(site => !site.is_archived && (!currentUser || !isManagementUser(currentUser) || siteInScope(site)));
}
function refreshPlannerStatusFilter() {
  const sel = document.getElementById('plannerStatusFilter');
  if (!sel) return;
  const counts = new Map();
  plannerScopeSites().forEach(site => { const k = plannerStatusOf(site); const c = counts.get(k) || { label: site.job_status || 'No status', n: 0 }; c.n++; counts.set(k, c); });
  if (plannerStatusFilter && !counts.has(plannerStatusFilter)) plannerStatusFilter = '';
  sel.innerHTML = `<option value="">All statuses</option>` + Array.from(counts.entries()).sort((a, b) => b[1].n - a[1].n).map(([k, c]) => `<option value="${diaryEsc(k)}">${diaryEsc(c.label)} (${c.n})</option>`).join('');
  sel.value = plannerStatusFilter;
  if (!sel.dataset.bound) {
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      plannerStatusFilter = sel.value;
      try { localStorage.setItem('gvd_planner_status', plannerStatusFilter); } catch (e) {}
      renderPlannerView();
    });
  }
}
// Tick-box filter on client, scheme and type of work (from GVD Logic). Ticks are remembered on this device.
const PF_GROUPS = [['client', 'Client'], ['scheme', 'Scheme'], ['workType', 'Type of work']];
let plannerPicks = { client: [], scheme: [], workType: [] };
try { const v = JSON.parse(localStorage.getItem('gvd_planner_picks') || 'null'); if (v) PF_GROUPS.forEach(([k]) => { plannerPicks[k] = Array.isArray(v[k]) ? v[k] : []; }); } catch (e) {}
const pfValue = (site, k) => String(((allSiteLogic[String(site.id)] || {})[k]) || '').trim() || '(none)';
const pfActive = () => PF_GROUPS.reduce((n, [k]) => n + plannerPicks[k].length, 0);
function pfSave() { try { localStorage.setItem('gvd_planner_picks', JSON.stringify(plannerPicks)); } catch (e) {} }
function plannerPassesPicks(site) {
  return PF_GROUPS.every(([k]) => !plannerPicks[k].length || plannerPicks[k].includes(pfValue(site, k)));
}
function renderPlannerFilterPanel() {
  const btn = document.getElementById('plannerFilterBtn'), panel = document.getElementById('plannerFilterPanel');
  if (!btn || !panel) return;
  const n = pfActive();
  btn.textContent = n ? `☑ Filter (${n})` : '☑ Filter';
  btn.classList.toggle('btn-secondary', !!n);
  if (!btn.dataset.bound) {
    btn.dataset.bound = '1';
    btn.addEventListener('click', e => { e.stopPropagation(); panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; if (panel.style.display === 'block') renderPlannerFilterPanel(); });
    document.addEventListener('click', e => { if (!panel.contains(e.target) && e.target !== btn) panel.style.display = 'none'; });
    panel.addEventListener('change', e => {
      const c = e.target.closest('input[data-pf]'); if (!c) return;
      const k = c.dataset.pf, v = c.dataset.val, a = plannerPicks[k];
      if (c.checked) { if (!a.includes(v)) a.push(v); } else plannerPicks[k] = a.filter(x => x !== v);
      pfSave(); renderPlannerView(); renderPlannerFilterPanel();
    });
    panel.addEventListener('click', e => { if (e.target.id === 'pfClear') { PF_GROUPS.forEach(([k]) => { plannerPicks[k] = []; }); pfSave(); renderPlannerView(); renderPlannerFilterPanel(); } });
  }
  if (panel.style.display === 'none') return;
  const sites = plannerScopeSites().filter(site => !plannerStatusFilter || plannerStatusOf(site) === plannerStatusFilter);
  panel.innerHTML = PF_GROUPS.map(([k, label]) => {
    const counts = new Map(); sites.forEach(site => { const v = pfValue(site, k); counts.set(v, (counts.get(v) || 0) + 1); });
    plannerPicks[k].forEach(v => { if (!counts.has(v)) counts.set(v, 0); });
    const rows = [...counts.entries()].sort((a, b) => (a[0] === '(none)') - (b[0] === '(none)') || a[0].localeCompare(b[0]))
      .map(([v, c]) => `<label class="pf-row"><input type="checkbox" data-pf="${k}" data-val="${diaryEsc(v)}" ${plannerPicks[k].includes(v) ? 'checked' : ''}> <span>${diaryEsc(v)}</span> <small>${c}</small></label>`).join('');
    return `<div class="pf-group"><div class="pf-title">${label}</div>${rows || '<div class="pf-none">None yet</div>'}</div>`;
  }).join('') + `<div class="pf-foot"><span>Nothing ticked in a list = show all of it.</span><button class="btn btn-outline btn-sm" id="pfClear">Clear all</button></div>`;
}
function getPlannerSites() {
  // In order of start date (the date set in GVD Logic), earliest first; sites with no start date follow, by site number.
  // It depends only on those dates, so rows do not jump about when you change week, book a shift or finish a site.
  const startOf = site => { const d = (allSiteLogic[String(site.id)] || {}).startDate; return /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : ''; };
  return plannerScopeSites().filter(site => (!plannerStatusFilter || plannerStatusOf(site) === plannerStatusFilter) && plannerPassesPicks(site))
    .sort((x, y) => { const a = startOf(x), b = startOf(y); return (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b) || (Number(x.id) || 0) - (Number(y.id) || 0) || String(x.id).localeCompare(String(y.id)); });
}

// -------------------------------------------------------------------
// DESKTOP & PHONE PLANNER VIEWS
// -------------------------------------------------------------------
function getAssignableOperatives() {
  const includeManagement = appSettings.include_management_in_planning === true;
  const activeUsers = allUsers.filter(u => u.status === 'Active' && inBranch(u));
  if (includeManagement) {
    return activeUsers;
  }
  return activeUsers.filter(u => u.role === 'Operative');
}

// e.g. "Stoke: Tue, Wed": days this week someone is booked on a job outside the branch being looked at (so not on screen)
function otherBranchNote(opId, weekDays) {
  if (!branchView()) return '';
  const byBranch = new Map();
  weekDays.forEach(d => {
    const key = formatDateISO(d);
    allShifts.filter(s => s.shift_date === key && !s.is_drying_day && String(s.operative_id) === String(opId)).forEach(s => {
      const site = allSites.find(x => parseInt(x.id) === parseInt(s.site_id));
      if (!site || inBranch(site)) return;
      const b = String(site.branch).trim();
      if (!byBranch.has(b)) byBranch.set(b, new Set());
      byBranch.get(b).add(d.toLocaleDateString('en-GB', { weekday: 'short' }));
    });
  });
  return Array.from(byBranch, ([b, days]) => `${b}: ${Array.from(days).join(', ')}`).join(' · ');
}

function renderPlannerView() {
  if (isTypingIn('plannerTableBody')) { uiRefreshPending = true; return; }
  const weekDays = getRollingDays(currentPlannerWeekOffset);
  const startDateStr = formatDateShort(weekDays[0]);
  const endDateStr = formatDateShort(plannerShowWeekend ? weekDays[6] : weekDays[4]);
  document.getElementById('plannerWeekRangeLabel').textContent = `${startDateStr} — ${endDateStr}`;

  const dock = document.getElementById('activeOperativesDock');
  const activeStaff = getAssignableOperatives();

  dock.innerHTML = `<div class="op-chip drying-chip" draggable="true" data-blank="1" title="Drag onto a job and day to plan the work first; tag a person later" style="border-left: 6px solid #94a3b8;">➕ Blank shift</div><div class="op-chip drying-chip" draggable="true" data-drying="1" style="border-left: 6px solid #f59e0b;">⏳ Drying Day</div><div class="op-chip drying-chip" draggable="true" data-drying="third_party" style="border-left: 6px solid #64748b;">🏗️ Work by 3rd Party</div>` + activeStaff.map(op => `
    <div class="op-chip" draggable="true" data-op-id="${op.id}" data-op-name="${op.full_name}" style="border-left: 6px solid ${userColor(op)};">
      👤 ${op.full_name}${op.role && op.role !== 'Operative' ? ` (${op.role})` : ''}${(n => n ? ` <small class="op-away">${diaryEsc(n)}</small>` : '')(otherBranchNote(op.id, weekDays))}
    </div>
  `).join('');

  dock.querySelectorAll('.op-chip').forEach(chip => {
    chip.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('type', chip.dataset.blank ? 'NEW_BLANK_SHIFT' : chip.dataset.drying === 'third_party' ? 'NEW_THIRD_PARTY' : chip.dataset.drying ? 'NEW_DRYING_DAY' : 'NEW_OPERATIVE');
      e.dataTransfer.setData('opId', chip.dataset.opId || '');
      chip.classList.add('dragging');
    });
    chip.addEventListener('dragend', () => chip.classList.remove('dragging'));
  });

  refreshPlannerStatusFilter(); renderPlannerFilterPanel();
  const todayISO = formatDateISO(new Date());

  // Weekend days stay thin unless someone is working that day
  const activeSiteIds = new Set(allSites.filter(site => !site.is_archived && inBranch(site)).map(site => parseInt(site.id)));
  const isNarrowWeekendDay = () => false;   // a weekend column is either hidden or shown at full width
  const colDays = plannerShowWeekend ? weekDays : weekDays.filter(d => !isWeekendDay(d));
  const weekendShiftCount = allShifts.filter(sh => weekDays.some(d => isWeekendDay(d) && formatDateISO(d) === sh.shift_date) && activeSiteIds.has(parseInt(sh.site_id))).length;
  const wkBtn = document.getElementById('plannerWeekendBtn');
  if (wkBtn) wkBtn.textContent = plannerShowWeekend ? 'Hide weekend' : `Show weekend${weekendShiftCount ? ` (${weekendShiftCount} shift${weekendShiftCount === 1 ? '' : 's'})` : ''}`;

  const headerRow = document.getElementById('plannerTableHeaderRow');
  headerRow.innerHTML = `
    <th class="site-col">Site / Property</th>
    ${colDays.map(d => {
      const dStr = formatDateISO(d);
      const isToday = dStr === todayISO;
      const narrow = isNarrowWeekendDay(d);
      const label = narrow ? `${d.toLocaleDateString('en-GB', { weekday: 'short' })}<br>${formatUKDate(d).slice(0, 5)}` : formatDateShort(d);
      return `<th class="date-col ${isWeekendDay(d) ? 'weekend-col-header' : ''} ${narrow ? 'weekend-narrow' : ''} ${isToday ? 'today-col-header' : ''}">${label}</th>`;
    }).join('')}
  `;

  const tbody = document.getElementById('plannerTableBody');
  const activeSites = getPlannerSites();
  tbody.closest('table')?.classList.toggle('five-day', !plannerShowWeekend);
  if (activeSites.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; color: var(--text-muted); padding: 30px;">No active sites available. Go to Sites & Projects to create a site.</td></tr>`;
    return;
  }

  updatePlanningModeToggleUI();

  tbody.innerHTML = activeSites.map(site => {
    // The start date set in GVD Logic (management only, as Logic details are): the day's box goes green, and the site shows when it starts
    const lgStart = isManagementUser(currentUser) ? ((allSiteLogic[String(site.id)] || {}).startDate || '') : '';
    const startISO = /^\d{4}-\d{2}-\d{2}$/.test(lgStart) ? lgStart : '';
    const daysToStart = startISO ? Math.round((new Date(startISO + 'T00:00:00Z') - new Date(todayISO + 'T00:00:00Z')) / 86400000) : null;
    const startHtml = startISO && daysToStart >= 0
      ? `<div class="site-start-badge ${daysToStart <= 1 ? 'soon' : ''}">▶ Starts ${daysToStart === 0 ? 'TODAY' : formatShortUKDayDate(startISO) + (daysToStart === 1 ? ' (tomorrow)' : ' (in ' + daysToStart + ' days)')}</div>` : '';
    const cellsHtml = colDays.map(day => {
      const dateStr = formatDateISO(day);
      const isToday = dateStr === todayISO;
      const dayShifts = allShifts.filter(s => parseInt(s.site_id) === parseInt(site.id) && s.shift_date === dateStr);
      const isStart = startISO !== '' && startISO === dateStr;   // the start date set in GVD Logic

      const cardsHtml = dayShifts.map(s => {
        const op = allUsers.find(u => String(u.id) === String(s.operative_id));
        const opName = op ? op.full_name : (s.operative_id ? 'Operative' : '➕ Not assigned yet');
        const seenText = s.seen_at ? `Seen — ${formatUKDateTime(s.seen_at)}` : 'Not seen';

        const periodBadge = formatShiftPeriodBadge(s.shift_period);
        if (s.is_drying_day) return dryingCardHtml(s);
        return `
          <div class="shift-card compact${s.operative_id ? '' : ' blank-shift'}" draggable="true" data-shift-id="${s.id}" title="${s.operative_id ? 'Click to edit' : 'Not assigned yet: click to choose who does it'}" style="${s.operative_id ? `border-left-color: ${userColor(s.operative_id)}; background-color: ${userColor(s.operative_id)}30;` : 'border: 2px dashed #94a3b8; background-color: rgba(148,163,184,0.12);'}">
            <div class="sc-top">
              <span class="sc-name">${opName}</span>
              ${s.shift_period === 'am' || s.shift_period === 'pm' ? `<span class="sc-per ${s.shift_period}">${s.shift_period.toUpperCase()}</span>` : ''}
              <span class="sc-seen ${s.seen_at ? 'seen' : 'not-seen'}" title="${seenText}">${s.seen_at ? '✓' : '○'}</span>
            </div>
            <div class="sc-task">${s.task}</div>
            ${alsoBookedNote(s)}
          </div>
        `;
      }).join('');

      return `
        <td class="planner-day-cell ${isWeekendDay(day) ? 'weekend-day-cell' : ''} ${isNarrowWeekendDay(day) ? 'weekend-narrow' : ''} ${isToday ? 'today-day-cell' : ''} ${isStart ? 'start-day-cell' : ''}" data-site-id="${site.id}" data-date="${dateStr}">
          ${isStart ? '<div class="start-flag" title="Start date from GVD Logic">▶ START</div>' : ''}${cardsHtml}
        </td>
      `;
    }).join('');

    const finish = getSiteFinish(site.id);
    const finishHtml = finish
      ? (finish.completed
        ? `<div class="site-completed-badge">✅ COMPLETED - finished ${formatShortUKDayDate(finish.date)}</div>${isOwnerOrAdminUser(currentUser) ? `<button type="button" class="btn btn-outline btn-sm archive-site-btn" data-site-id="${site.id}" style="margin-top: 4px;">📦 Archive site</button>` : ''}`
        : `<div class="site-finish-badge">🏁 Finishes ${formatShortUKDayDate(finish.date)}</div>`)
      : '';
    return `
      <tr class="site-row ${finish && finish.completed ? 'site-completed' : ''}">
        <td class="site-cell-header">
          <div class="site-cell-inner">
            <span class="site-badge">${formatSiteId(site.id)}</span>
            <strong>${mapsAnchor(site.address)}</strong>
            ${startHtml}
            ${finishHtml}
            ${siteTypeBadgeHtml(site)}
            ${siteInfoEditorHtml(site)}
          </div>
        </td>
        ${cellsHtml}
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.archive-site-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (confirm('Archive this completed site? It will move to the archive list.')) handleArchiveSite(parseInt(btn.dataset.siteId));
    });
  });

  tbody.querySelectorAll('.site-info-input').forEach(input => {
    const save = () => saveSiteInfo(input.dataset.siteId, input.dataset.field, input.value.trim());
    input.addEventListener('change', save);
    // Also save a moment after typing stops, so nothing is lost if the page refreshes
    input.addEventListener('input', () => { clearTimeout(input._saveTimer); input._saveTimer = setTimeout(save, 800); });
  });

  setupPlannerTableDragAndDrop();
  setupPlannerClickHandlers();
  renderMobilePlannerView(weekDays);
}

function setupPlannerTableDragAndDrop() {
  document.querySelectorAll('.shift-card').forEach(card => {
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('type', 'EXISTING_SHIFT');
      e.dataTransfer.setData('shiftId', card.dataset.shiftId);
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
  });

  document.querySelectorAll('.planner-day-cell').forEach(cell => {
    cell.addEventListener('dragover', (e) => {
      e.preventDefault();
      cell.classList.add('drag-over');
    });
    cell.addEventListener('dragleave', () => cell.classList.remove('drag-over'));
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.classList.remove('drag-over');

      const targetSiteId = parseInt(cell.dataset.siteId);
      const targetDate = cell.dataset.date;
      const type = e.dataTransfer.getData('type');

      if (type === 'NEW_DRYING_DAY') {
        await createDryingDay(targetSiteId, targetDate);
      } else if (type === 'NEW_THIRD_PARTY') {
        await createDryingDay(targetSiteId, targetDate, 'third_party');
      } else if (type === 'NEW_BLANK_SHIFT') {
        openCreateShiftModal(targetSiteId, null, targetDate, true);
      } else if (type === 'NEW_OPERATIVE') {
        const opId = e.dataTransfer.getData('opId');
        openCreateShiftModal(targetSiteId, opId, targetDate);
      } else if (type === 'EXISTING_SHIFT') {
        const shiftId = parseInt(e.dataTransfer.getData('shiftId'));
        const shift = allShifts.find(s => parseInt(s.id) === shiftId);
        if (shift && !(parseInt(shift.site_id) === targetSiteId && shift.shift_date === targetDate)) {
          openShiftDropChoice(shift, targetSiteId, targetDate);
        }
      }
    });
  });
}

let pendingShiftDrop = null;

function openShiftDropChoice(shift, siteId, date) {
  pendingShiftDrop = { shiftId: shift.id, siteId, date };
  const fromSite = allSites.find(x => parseInt(x.id) === parseInt(shift.site_id));
  const toSite = allSites.find(x => parseInt(x.id) === parseInt(siteId));
  const op = allUsers.find(u => String(u.id) === String(shift.operative_id));
  const who = shift.is_drying_day ? blockLabel(shift) : (op ? op.full_name : 'Operative');
  document.getElementById('shiftDropSummary').innerHTML =
    `<strong>${diaryEsc(who)}</strong>${shift.task && !shift.is_drying_day ? ' - ' + diaryEsc(shift.task) : ''}<br>` +
    `From: ${diaryEsc(fromSite ? fromSite.address : 'site')}, ${diaryEsc(formatUKDate(shift.shift_date))}<br>` +
    `To: <strong>${diaryEsc(toSite ? toSite.address : 'site')}, ${diaryEsc(formatUKDate(date))}</strong>` +
    (parseInt(shift.site_id) !== parseInt(siteId) ? '<br><span style="color: var(--text-muted);">It takes on the new site.</span>' : '');
  openModal('modalShiftDrop');
}

async function applyShiftDrop(mode) {
  const drop = pendingShiftDrop;
  pendingShiftDrop = null;
  closeModal('modalShiftDrop');
  if (!drop) return;
  const shift = allShifts.find(s => parseInt(s.id) === parseInt(drop.shiftId));
  if (!shift) return;
  const awayRec = shift.operative_id ? leaveBlock(shift.operative_id, drop.date, shift.shift_period) : null;
  if (awayRec) { alert(leaveClashMessage(shift.operative_id, [{ date: drop.date, rec: awayRec }]).replace('NOT SAVED', 'NOT MOVED')); return; }
  const todayStr = diaryDateKey(new Date());
  let target = shift;

  if (mode === 'copy') {
    const newId = newShiftId();
    target = { ...shift, id: newId, site_id: drop.siteId, shift_date: drop.date, seen_at: null, last_notified_at: null,
      draft_pending: isDraftPlanningMode, created_at: new Date().toISOString() };
    allShifts.push(target);
  } else {
    shift.site_id = drop.siteId;
    shift.shift_date = drop.date;
    shift.seen_at = null; // Reset seen status
    shift.draft_pending = isDraftPlanningMode;
  }

  const saved = { ...target };
  const write = db ? liveWrite(() => db.collection('shifts').doc(String(saved.id)).set({ ...saved })) : Promise.resolve();
  deduplicateShifts();
  saveLocalStorageData();
  renderActiveView();

  const draft = isDraftPlanningMode;
  const verb = mode === 'copy' ? 'Duplicated' : 'Moved';
  trackWrite(write, mode === 'copy' ? 'copied shift' : 'moved shift', () => {
    if (drop.date >= todayStr && target.operative_id) {
      if (draft) {
        showGreenToast(`🛠️ Shift ${verb} (Draft Mode - Notifications Paused)`);
      } else {
        triggerShiftNotification(target, mode === 'copy' ? '⚡ Live Shift Assigned' : `📅 Shift Date Changed to ${drop.date}`);
        showGreenToast(`⚡ Shift ${verb} - Operative Notified!`);
      }
    } else {
      showGreenToast(target.is_drying_day ? `${blockLabel(target)} ${verb}` : `Shift ${verb}`);
    }
  }, [{ id: saved.id, data: saved }]);
}

/* A "block" on the planner that has no operative: a Drying Day, or Work by 3rd Party (someone else is on site). Both are stored as is_drying_day
   (so every report, finance and notification rule that skips drying days skips these too) with block_kind telling them apart. */
const isThirdParty = s => !!s && s.block_kind === 'third_party';
const blockLabel = s => isThirdParty(s) ? '🏗️ Work by 3rd Party' : '⏳ Drying Day';

function dryingCardHtml(s) {
  return `<div class="shift-card drying-card${isThirdParty(s) ? ' third-party-card' : ''}" draggable="true" data-shift-id="${s.id}">
    <div class="shift-op-name">${blockLabel(s)}</div>
    <div class="shift-card-actions no-print">
      <button class="btn btn-outline btn-sm remove-drying-btn" data-shift-id="${s.id}" style="padding: 2px 6px; font-size: 0.7rem;">Remove</button>
    </div>
  </div>`;
}

async function createDryingDay(siteId, dateStr, kind) {
  const id = newShiftId();
  const shift = {
    id, site_id: siteId, operative_id: null, shift_date: dateStr,
    task: kind === 'third_party' ? '🏗️ Work by 3rd Party' : '⏳ Drying Day', shift_period: 'all_day', is_drying_day: true, block_kind: kind === 'third_party' ? 'third_party' : '',
    seen_at: null, draft_pending: false, created_at: new Date().toISOString()
  };
  allShifts.push(shift);
  const saved = { ...shift };
  const write = db ? liveWrite(() => db.collection('shifts').doc(String(id)).set({ ...saved })) : Promise.resolve();
  deduplicateShifts();
  saveLocalStorageData();
  renderActiveView();
  trackWrite(write, kind === 'third_party' ? '3rd party work' : 'drying day', () => showGreenToast(blockLabel(shift) + ' added'), [{ id, data: saved }]);
}

async function removeDryingDay(shiftId) {
  const blk = allShifts.find(x => parseInt(x.id) === parseInt(shiftId));
  if (!confirm(isThirdParty(blk) ? 'Remove this 3rd party work?' : 'Remove this drying day?')) return;
  const write = db ? liveWrite(() => db.collection('shifts').doc(String(shiftId)).delete()) : Promise.resolve();
  allShifts = allShifts.filter(x => parseInt(x.id) !== parseInt(shiftId));
  saveLocalStorageData();
  renderActiveView();
  trackWrite(write, 'removed drying day', null, [{ id: shiftId, data: null }]);
}

function setupPlannerClickHandlers() {
  document.querySelectorAll('.remove-drying-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeDryingDay(btn.dataset.shiftId);
    });
  });

  document.querySelectorAll('.edit-shift-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditShiftModal(parseInt(btn.dataset.shiftId));
    });
  });

  // Click (or tap) anywhere on a shift to edit it
  document.querySelectorAll('#plannerTableBody .shift-card.compact').forEach(card => {
    card.addEventListener('click', () => openEditShiftModal(parseInt(card.dataset.shiftId)));
  });
}

function renderMobilePlannerView(weekDays) {
  const selector = document.getElementById('mobileDaySelector');
  selector.innerHTML = weekDays.map((d, index) => `
    <button class="mobile-day-btn ${isWeekendDay(d) ? 'weekend' : ''} ${index === selectedMobileDayIndex ? 'active' : ''}" data-day-index="${index}">
      ${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' })}
    </button>
  `).join('');

  selector.querySelectorAll('.mobile-day-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedMobileDayIndex = parseInt(btn.dataset.dayIndex);
      renderMobilePlannerView(weekDays);
    });
  });

  const selectedDay = weekDays[selectedMobileDayIndex];
  const dateStr = formatDateISO(selectedDay);
  const container = document.getElementById('mobilePlannerContainer');
  const dayShifts = allShifts.filter(s => s.shift_date === dateStr);

  const activeSites = getPlannerSites();
  let html = `<h3 style="margin-bottom: 16px;">Schedule for ${formatDateShort(selectedDay)}</h3>`;

  if (activeSites.length === 0) {
    html += `<p style="color: var(--text-muted);">No active sites found.</p>`;
  } else {
    html += activeSites.map(site => {
      const siteShifts = dayShifts.filter(s => parseInt(s.site_id) === parseInt(site.id));

      return `
        <div class="site-card" style="margin-bottom: 16px;">
          <div class="site-card-header">
            <div>
              <span class="site-badge">${formatSiteId(site.id)}</span>
              <strong style="display: block; margin-top: 4px;">${mapsAnchor(site.address)}</strong>
              ${(() => { const f = getSiteFinish(site.id); return f ? `<div class="${f.completed ? 'site-completed-badge' : 'site-finish-badge'}">${f.completed ? '✅ COMPLETED' : '🏁 Finishes'} ${formatShortUKDayDate(f.date)}</div>` : ''; })()}
            </div>
            <div>
              <button class="btn btn-primary btn-sm mobile-add-shift-btn" data-site-id="${site.id}" data-date="${dateStr}">+ Shift</button>
            </div>
          </div>
          <div>
            ${siteShifts.length === 0 ? `<p style="font-size: 0.85rem; color: var(--text-muted);">No operatives assigned on this day.</p>` : ''}
            ${siteShifts.map(s => {
              const op = allUsers.find(u => String(u.id) === String(s.operative_id));
              const seenText = s.seen_at ? `Seen — ${formatUKDateTime(s.seen_at)}` : 'Not seen';
              const periodBadge = formatShiftPeriodBadge(s.shift_period);
              if (s.is_drying_day) return dryingCardHtml(s);
              return `
                <div class="shift-card" style="margin-top: 8px; border-left-color: ${userColor(s.operative_id)}; background-color: ${userColor(s.operative_id)}30;">
                  <div class="shift-op-name" style="display:flex; justify-content:space-between; align-items:center;">
                    <span>${op ? '👤 ' + op.full_name : (s.operative_id ? '👤 Operative' : '➕ Not assigned yet')}</span>
                    ${periodBadge}
                  </div>
                  <div class="shift-task-desc">${s.task}</div>
                  ${alsoBookedNote(s)}
                  <div class="shift-seen-status ${s.seen_at ? 'seen' : 'not-seen'}">${seenText}</div>
                  <div style="margin-top: 8px; display: flex; gap: 8px;">
                    <button class="btn btn-outline btn-sm edit-shift-btn" data-shift-id="${s.id}">Edit / Move</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }).join('');
  }

  container.innerHTML = html;

  container.querySelectorAll('.mobile-add-shift-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      openCreateShiftModal(parseInt(btn.dataset.siteId), null, btn.dataset.date);
    });
  });

  container.querySelectorAll('.edit-shift-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      openEditShiftModal(parseInt(btn.dataset.shiftId));
    });
  });
}

function formatShiftPeriodBadge(period) {
  if (period === 'am') {
    return `<span class="badge-period am" style="background:#f59e0b; color:#ffffff; font-size:0.75rem; font-weight:700; padding:2px 6px; border-radius:4px; margin-left:4px;">🌅 AM</span>`;
  } else if (period === 'pm') {
    return `<span class="badge-period pm" style="background:#8b5cf6; color:#ffffff; font-size:0.75rem; font-weight:700; padding:2px 6px; border-radius:4px; margin-left:4px;">🌙 PM</span>`;
  }
  return `<span class="badge-period allday" style="background:#0284c7; color:#ffffff; font-size:0.75rem; font-weight:700; padding:2px 6px; border-radius:4px; margin-left:4px;">☀️ All Day</span>`;
}

// -------------------------------------------------------------------
// OPERATIVE "MY SHIFTS" VIEW & AUTOMATIC SEEN TIMESTAMP ON APP OPEN
// -------------------------------------------------------------------
let myShiftsTab = 'today'; // always starts on today's work
const SHIFT_GRACE_DAYS = 3; // operatives keep access to a job (e.g. to attach photos) for this many days after the shift

// "Today" screen helpers: a nudge when last week's invoice has not been sent, and a look at tomorrow
function invoiceBannerHtml() {
  try {
    if (!currentUser || typeof miLastSunday !== 'function' || (typeof myInvLoaded !== 'undefined' && !myInvLoaded) || (typeof isDirectPay === 'function' && isDirectPay(currentUser.id))) return '';
    const wk = miLastSunday();
    const lines = miPlannerLines(currentUser.id, wk);
    if (!lines.length) return '';
    const sent = (typeof operativeInvoices !== 'undefined' ? operativeInvoices : []).some(i => String(i.user_id) === String(currentUser.id) && i.week_end === wk && (i.status === 'submitted' || i.status === 'approved'));
    if (sent) return '';
    const days = lines.reduce((t, l) => t + (l.days || l.qty || 0), 0);
    return `<div class="site-card" style="grid-column: 1 / -1; border-left: 5px solid var(--warning); display: flex; gap: 12px; align-items: center; flex-wrap: wrap;">
      <div style="flex: 1; min-width: 200px;"><strong>🧾 Your invoice for the week ending ${formatShortUKDayDate(wk)} has not been sent</strong><div style="color: var(--text-muted); font-size: 0.85rem;">It is already filled in from the planner${days ? ` (${days} day${days === 1 ? '' : 's'})` : ''}. Check it and send it - it takes a minute.</div></div>
      <button type="button" class="btn btn-primary btn-sm" id="todayInvoiceBtn">Send my invoice →</button></div>`;
  } catch (e) { return ''; }
}
function tomorrowStripHtml(upcoming, todayKey) {
  const next = upcoming.filter(s => s.shift_date > todayKey).map(s => s.shift_date).sort()[0];
  if (!next) return '';
  const list = upcoming.filter(s => s.shift_date === next);
  return `<div style="grid-column: 1 / -1; margin-top: 8px;"><h3 style="margin: 8px 0;">Next: ${next === addDaysISO(todayKey, 1) ? 'Tomorrow' : formatShortUKDayDate(next)}</h3>${list.map(s => {
    const st = allSites.find(x => parseInt(x.id) === parseInt(s.site_id));
    return `<div class="site-card" style="margin-bottom: 8px;"><strong>${st ? diaryEsc(st.address) : 'Site'}</strong> ${formatShiftPeriodBadge(s.shift_period)}<div style="color: var(--text-muted); font-size: 0.9rem;">${diaryEsc(s.task || '')}</div></div>`; }).join('')}</div>`;
}

function renderMyShiftsView() {
  const container = document.getElementById('myShiftsContainer');
  if (!currentUser) return;
  const todayKey = diaryDateKey(new Date());
  const periodRank = { am: 0, all_day: 1, pm: 2 };
  const graceKey = addDaysISO(todayKey, -SHIFT_GRACE_DAYS);
  const upcoming = allShifts
    .filter(s => String(s.operative_id) === String(currentUser.id) && (s.shift_date || '') >= graceKey)
    .sort((a, b) => (a.shift_date || '').localeCompare(b.shift_date || '') || (periodRank[a.shift_period] ?? 1) - (periodRank[b.shift_period] ?? 1));
  const myShifts = myShiftsTab === 'today' ? upcoming.filter(s => s.shift_date === todayKey) : upcoming;

  // Tabs + headings
  document.querySelectorAll('.my-shifts-tab').forEach(btn => {
    const active = btn.dataset.tab === myShiftsTab;
    btn.className = `btn ${active ? 'btn-primary' : 'btn-outline'} my-shifts-tab`;
    btn.onclick = () => { myShiftsTab = btn.dataset.tab; renderMyShiftsView(); };
  });
  document.getElementById('myShiftsTitle').textContent = myShiftsTab === 'today' ? "Today's Work" : 'All My Jobs';
  document.getElementById('myShiftsSubtitle').textContent = myShiftsTab === 'today'
    ? formatDateShort(new Date()) : `${upcoming.length} upcoming shift${upcoming.length === 1 ? '' : 's'} in date order`;

  // Opening the app marks all their upcoming shifts as SEEN, including ones on the other tab (they are one tap away and they were told about them)
  const nowIso = new Date().toISOString();
  upcoming.forEach(async (s) => {
    if (!s.seen_at || (s.updated_at && s.seen_at < s.updated_at)) {
      s.seen_at = nowIso;
      if (db) {
        await db.collection('shifts').doc(String(s.id)).update({ seen_at: nowIso }).catch(console.warn);
      }
    }
  });
  saveLocalStorageData();

  if (myShifts.length === 0) {
    container.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--text-muted);" class="site-card">
        <h3>${myShiftsTab === 'today' ? 'No work scheduled for today' : 'No Upcoming Shifts'}</h3>
        <p>${myShiftsTab === 'today' ? (upcoming.length ? `You have ${upcoming.length} upcoming shift${upcoming.length === 1 ? '' : 's'}. Tap All My Jobs to see them.` : 'You have no assigned shifts at this time.') : 'You have no assigned shifts at this time.'}</p>
      </div>
    `;
  } else {
    let lastDate = null;
    container.innerHTML = invoiceBannerHtml() + myShifts.map(s => {
      let heading = '';
      if (myShiftsTab === 'all' && s.shift_date !== lastDate) {
        lastDate = s.shift_date;
        const label = s.shift_date < todayKey ? 'Recent' : s.shift_date === todayKey ? 'Today' : s.shift_date === addDaysISO(todayKey, 1) ? 'Tomorrow' : '';
        heading = `<h3 style="grid-column: 1 / -1; margin: 8px 0 -4px;">${label ? label + ' - ' : ''}${formatShortUKDayDate(s.shift_date)}</h3>`;
      }
      const site = allSites.find(st => parseInt(st.id) === parseInt(s.site_id));
      const periodBadge = formatShiftPeriodBadge(s.shift_period);
      const isSeen = s.seen_at && s.updated_at && s.seen_at >= s.updated_at;
      return heading + `
        <div class="site-card shift-op-card" data-shift-id="${s.id}" data-site-id="${s.site_id}" style="cursor: pointer;">
          <div class="site-card-header">
            <div>
              <span class="site-badge">${formatSiteId(s.site_id)}</span>
              ${periodBadge}
            </div>
          </div>
          <h3 style="font-size: 1.1rem; font-weight: 700; margin-bottom: 6px;">${site ? mapsAnchor(site.address) : 'Site Address'}</h3>
          <p style="color: var(--primary); font-weight: 600; font-size: 0.95rem; margin-bottom: 10px;">📅 ${formatUKDate(s.shift_date)}</p>
          ${siteInfoHtml(site)}
          <div style="background-color: var(--bg-primary); padding: 10px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); margin-bottom: 10px;">
            <strong style="font-size: 0.8rem; color: var(--text-muted);">TASK:</strong>
            <p style="margin-top: 2px; font-size: 0.9rem;">${s.task}</p>
          </div>
          ${site && !s.is_drying_day ? `<div style="display: flex; gap: 8px; margin-bottom: 8px;">
            <a class="btn btn-primary btn-sm nav-btn" href="${diaryEsc(mapsHref(site.address))}" target="_blank" rel="noopener" style="flex: 1; text-align: center; text-decoration: none;">🧭 Navigate</a>
            <label class="btn btn-secondary btn-sm quick-photo" style="flex: 1; text-align: center; cursor: pointer; margin: 0;">📸 Add photos<input type="file" accept="image/*" multiple data-quick-photo="${s.site_id}" style="display: none;"></label>
          </div>` : ''}
          <button class="btn btn-primary btn-sm po-request-btn" data-site-id="${s.site_id}" style="width: 100%; margin-bottom: 8px;">🧾 Request PO number</button>
          <button class="btn btn-secondary btn-sm" style="width: 100%;">View Shift Details & Site Documents →</button>
        </div>
      `;
    }).join('') + (myShiftsTab === 'today' ? tomorrowStripHtml(upcoming, todayKey) : '');
  }
  if (myShifts.length === 0 && myShiftsTab === 'today') container.innerHTML = invoiceBannerHtml() + container.innerHTML + tomorrowStripHtml(upcoming, todayKey);

  container.querySelectorAll('[data-quick-photo]').forEach(inp => {
    inp.addEventListener('click', ev => ev.stopPropagation());
    inp.addEventListener('change', async () => {
      const files = Array.from(inp.files || []); inp.value = '';
      if (!files.length) return;
      try { for (let i = 0; i < files.length; i++) await uploadOnePhoto(files[i], i, inp.dataset.quickPhoto); showGreenToast(`${files.length} photo${files.length === 1 ? '' : 's'} added to the job`); }
      catch (err) { alert('Could not add the photo: ' + err.message); }
    });
  });
  container.querySelectorAll('.quick-photo, .nav-btn').forEach(el => el.addEventListener('click', ev => ev.stopPropagation()));
  const invBtn = container.querySelector('#todayInvoiceBtn');
  if (invBtn) invBtn.addEventListener('click', () => showView('view-my-invoice'));

  const toggleBtn = document.getElementById('btnMyShiftsPushToggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      toggleBtn.textContent = '⏳ Registering Device...';
      await registerDevicePushSubscription(true);
      renderMyShiftsView();
    });
  }

  container.querySelectorAll('.po-request-btn').forEach(btn => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openPOModal(parseInt(btn.dataset.siteId));
    });
  });

  container.querySelectorAll('.shift-op-card').forEach(card => {
    card.addEventListener('click', () => {
      const shiftId = parseInt(card.dataset.shiftId);
      openShiftDetailModal(shiftId);
    });
  });
}

// ---- Job checklist (set up in GVD Logic): the operative ticks off the items for their trade on this job ----
let myTradesCache = null;
async function loadMyTrades() {
  if (myTradesCache) return myTradesCache;
  try { myTradesCache = ((await callFn('myTrades')).trades || []).map(t => String(t).toLowerCase()); } catch (e) { myTradesCache = []; }
  return myTradesCache;
}
const CHECKLIST_STATES = [['○', 'Not started', '#e0524d'], ['◐', 'Part done', '#f0a21c'], ['●', 'Complete', '#2fa04f']];
async function renderShiftChecklist(shift) {
  const box = document.getElementById('detailChecklist');
  if (!box) return;
  box.innerHTML = '';
  if (!db || !shift || shift.is_drying_day) return;
  let items;
  try {
    const snap = await db.collection('checklist_items').where('liveRef', '==', String(shift.site_id)).get();
    items = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order || 0) - (b.order || 0));
  } catch (e) { console.warn('Checklist unavailable:', e.message); return; }
  if (!items.length) return;
  const mgmt = isManagementUser(currentUser);
  const trades = mgmt ? [] : await loadMyTrades();
  const mine = mgmt ? items : items.filter(i => trades.includes(String(i.trade || '').toLowerCase()));
  if (document.getElementById('detailChecklist') !== box) return;
  if (!mine.length) { box.innerHTML = '<div style="margin-bottom:16px;color:var(--text-muted);font-size:0.85rem;">No checklist items for your trade on this job.</div>'; return; }
  const draw = () => {
    const done = mine.filter(i => i.status === 2).length;
    box.innerHTML = `<div style="margin-bottom:16px;">
      <strong style="font-size:0.85rem;color:var(--text-muted);">Checklist${mgmt ? '' : ' (your trade)'}: ${done} of ${mine.length} complete</strong>
      <div style="margin-top:6px;">${mine.map(i => {
        const s = Number(i.status) || 0;
        return `<div style="padding:8px 0;border-bottom:1px solid var(--border-color);">
          <div style="font-size:0.92rem;${s === 2 ? 'text-decoration:line-through;color:var(--text-muted);' : ''}">${diaryEsc(i.text)}${mgmt && i.trade ? ` <span style="color:var(--text-muted);font-size:0.78rem;">· ${diaryEsc(i.trade)}</span>` : ''}</div>
          <div style="display:flex;gap:6px;margin-top:6px;">${CHECKLIST_STATES.map((c, n) => `<button type="button" data-cl="${i.id}" data-s="${n}" style="flex:1;padding:10px 4px;border-radius:8px;border:2px solid ${s === n ? c[2] : 'var(--border-color)'};background:${s === n ? c[2] : 'transparent'};color:${s === n ? '#fff' : 'inherit'};font-size:0.8rem;font-weight:600;cursor:pointer;">${c[0]} ${c[1]}</button>`).join('')}</div></div>`;
      }).join('')}</div></div>`;
    box.querySelectorAll('button[data-cl]').forEach(btn => btn.onclick = async () => {
      const it = mine.find(x => x.id === btn.dataset.cl), n = parseInt(btn.dataset.s);
      if (!it || it.status === n) return;
      const prev = it.status;
      it.status = n; draw();
      try {
        await db.collection('checklist_items').doc(it.id).update({ status: n, statusBy: String(currentUser.id), statusByName: currentUser.full_name || '', statusAt: firebase.firestore.FieldValue.serverTimestamp() });
        showGreenToast(`✔ ${CHECKLIST_STATES[n][1]}`);
      } catch (e) { it.status = prev; draw(); alert('Could not save that tick: ' + e.message); }
    });
  };
  draw();
}

async function openShiftDetailModal(shiftId) {
  const shift = allShifts.find(s => parseInt(s.id) === shiftId);
  if (!shift) return;

  const site = allSites.find(st => parseInt(st.id) === parseInt(shift.site_id));

  document.getElementById('detailSiteId').textContent = formatSiteId(shift.site_id);
  document.getElementById('detailAddress').innerHTML = site ? mapsAnchor(site.address) : 'Site Address';
  document.getElementById('detailDate').textContent = `Date: ${formatUKDate(shift.shift_date)}`;
  document.getElementById('detailTask').textContent = shift.task;
  document.getElementById('detailSiteInfo').innerHTML = siteInfoHtml(site);

  renderShiftChecklist(shift);

  // Only set seen_at when the authenticated operative explicitly opens and views details
  const isOperativeOwner = currentUser && String(shift.operative_id) === String(currentUser.id);   // whoever the shift is for (any role) has now seen it
  if (isOperativeOwner) {
    const nowIso = new Date().toISOString();
    shift.seen_at = nowIso;
    if (db) {
      await db.collection('shifts').doc(String(shift.id)).update({ seen_at: nowIso }).catch(console.warn);
    }
    saveLocalStorageData();
  }

  const seenBadge = document.getElementById('detailSeenBadge');
  if (seenBadge) {
    if (isManagementUser(currentUser)) {
      const isSeen = shift.seen_at && shift.updated_at && shift.seen_at >= shift.updated_at;
      const seenText = isSeen ? `Seen — ${formatUKDateTime(shift.seen_at)}` : 'Not seen';
      seenBadge.textContent = seenText;
      seenBadge.className = `shift-seen-status ${isSeen ? 'seen' : 'not-seen'}`;
      seenBadge.style.display = 'inline-block';
    } else {
      seenBadge.style.display = 'none';
    }
  }

  const btnPO = document.getElementById('btnRequestPOFromShift');
  if (btnPO) {
    btnPO.onclick = () => {
      closeModal('modalShiftDetail');
      openPOModal(parseInt(shift.site_id));
    };
  }

  const btnProjPage = document.getElementById('btnGoToProjectPage');
  if (btnProjPage) {
    btnProjPage.onclick = () => {
      closeModal('modalShiftDetail');
      showView('view-projects');
      loadProjectPage(parseInt(shift.site_id));
    };
  }

  openModal('modalShiftDetail');
}

// -------------------------------------------------------------------
// SITES LIST & PROJECT PAGE
// -------------------------------------------------------------------
function updateAssignUnassignedBtn() {
  const btn = document.getElementById('btnAssignUnassignedSites');
  if (!btn) return;
  const n = allSites.filter(s => !s.is_archived && !s.manager_id).length;
  btn.style.display = n && currentUser && isManagementUser(currentUser) ? '' : 'none';
  btn.textContent = `Assign ${n} unassigned to me`;
}
async function assignUnassignedToMe() {
  const todo = allSites.filter(s => !s.is_archived && !s.manager_id);
  if (!todo.length || !confirm(`Assign ${todo.length} active job${todo.length > 1 ? 's' : ''} with no manager to ${currentUser.full_name}?`)) return;
  try {
    for (const s of todo) { await db.collection('sites').doc(String(s.id)).update({ manager_id: String(currentUser.id) }); s.manager_id = String(currentUser.id); }
    showGreenToast(`${todo.length} job${todo.length > 1 ? 's' : ''} assigned to you`);
  } catch (err) { alert('Could not assign: ' + err.message); }
  renderSitesList();
}

// Sites list: search box and order (job number, or house number). The chosen order is remembered on this device.
let siteSearchText = '', siteSortMode = 'ref';
try { if (localStorage.getItem('gvd_site_sort') === 'house') siteSortMode = 'house'; } catch (e) {}
const siteSquash = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function siteMatches(site, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean), hay = `${site.address || ''} ${formatSiteId(site.id)}`.toLowerCase();
  return words.every(w => hay.includes(w)) || (!!siteSquash(q) && siteSquash(hay).includes(siteSquash(q)));   // a postcode typed without its space still finds it
}
function siteOrder(a, b) {
  const az = String(a.address || '').localeCompare(String(b.address || ''), 'en', { numeric: true });
  if (siteSortMode === 'house') {   // the first number in the address (not the postcode); addresses with no number follow, A to Z
    const no = x => { const m = String(x.address || '').replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, '').match(/\d+/); return m ? Number(m[0]) : Infinity; };
    return (no(a) - no(b)) || az;
  }
  const ra = String(a.logic_ref || ''), rb = String(b.logic_ref || '');   // jobs with a GVD number first, in number order
  return (ra ? 0 : 1) - (rb ? 0 : 1) || ra.localeCompare(rb, 'en', { numeric: true }) || az;
}
document.addEventListener('input', e => { if (e.target && e.target.id === 'siteSearch') { siteSearchText = e.target.value.trim(); renderSitesList(); } });
document.addEventListener('change', e => {
  if (!e.target || e.target.id !== 'siteSort') return;
  siteSortMode = e.target.value === 'house' ? 'house' : 'ref';
  try { localStorage.setItem('gvd_site_sort', siteSortMode); } catch (x) {}
  renderSitesList();
});
document.addEventListener('click', e => {
  if (!e.target || e.target.id !== 'siteSearchClear') return;
  const box = document.getElementById('siteSearch');
  siteSearchText = ''; box.value = ''; renderSitesList(); box.focus();
});

function renderSitesList() {
  updateAssignUnassignedBtn();
  const container = document.getElementById('sitesListContainer');
  const projectPage = document.getElementById('projectPageContainer');

  if (activeSiteId) {
    container.style.display = 'none';
    projectPage.style.display = 'block';
    return;
  }

  container.style.display = 'grid';
  projectPage.style.display = 'none';

  // Toggle filter button styles
  const btnActive = document.getElementById('btnFilterActiveSites');
  const btnArchived = document.getElementById('btnFilterArchivedSites');
  if (btnActive && btnArchived) {
    if (siteFilterMode === 'active') {
      btnActive.className = 'btn btn-primary btn-sm';
      btnArchived.className = 'btn btn-outline btn-sm';
    } else {
      btnActive.className = 'btn btn-outline btn-sm';
      btnArchived.className = 'btn btn-primary btn-sm';
    }
  }

  // Filter sites by archived state
  let sitesToDisplay = allSites;
  if (siteFilterMode === 'archived') {
    sitesToDisplay = sitesToDisplay.filter(st => st.is_archived === true);
  } else {
    sitesToDisplay = sitesToDisplay.filter(st => !st.is_archived);
  }

  // Managers see their own jobs (plus any not yet given a manager) unless they pick everyone's
  if (isManagementUser(currentUser)) sitesToDisplay = sitesToDisplay.filter(siteInScope);
  // Management roles see all filtered sites; operatives see assigned sites
  if (!isManagementUser(currentUser)) {
    const assignedSiteIds = allShifts.filter(s => String(s.operative_id) === String(currentUser.id)).map(s => parseInt(s.site_id));
    sitesToDisplay = sitesToDisplay.filter(st => assignedSiteIds.includes(parseInt(st.id)));
  }

  const sortSel = document.getElementById('siteSort'), clearBtn = document.getElementById('siteSearchClear');
  if (sortSel) sortSel.value = siteSortMode;
  if (clearBtn) clearBtn.style.display = siteSearchText ? '' : 'none';
  const beforeSearch = sitesToDisplay.length;
  if (siteSearchText) sitesToDisplay = sitesToDisplay.filter(st => siteMatches(st, siteSearchText));
  sitesToDisplay = [...sitesToDisplay].sort(siteOrder);

  if (sitesToDisplay.length === 0 && siteSearchText && beforeSearch) {
    container.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 40px;" class="site-card"><h3>Nothing matches “${diaryEsc(siteSearchText)}”</h3><p style="color: var(--text-muted);">Check the spelling, or try Archived Sites.</p></div>`;
    return;
  }

  if (sitesToDisplay.length === 0) {
    const emptyTitle = siteFilterMode === 'archived' ? 'No Archived Sites' : 'No Sites Available';
    const emptyDesc = siteFilterMode === 'archived'
      ? 'No archived projects found in database.'
      : 'Create a site to start managing project tasks, photos and documents.';
    container.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 40px;" class="site-card">
        <h3>${emptyTitle}</h3>
        <p style="color: var(--text-muted); margin-bottom: 16px;">${emptyDesc}</p>
      </div>
    `;
    return;
  }

  const isMgmt = isManagementUser(currentUser);

  container.innerHTML = sitesToDisplay.map(site => {
    const archiveBtn = site.is_archived
      ? `<button class="btn btn-secondary btn-sm restore-site-card-btn" data-site-id="${site.id}" style="flex: 1; justify-content: center; font-size: 0.85rem; padding: 8px 12px; display: inline-flex; align-items: center; gap: 6px;">↩️ Restore</button>`
      : `<button class="btn btn-warning btn-sm archive-site-card-btn" data-site-id="${site.id}" style="flex: 1; justify-content: center; font-size: 0.85rem; padding: 8px 12px; background-color: rgba(245, 158, 11, 0.2); border: 1px solid rgba(245, 158, 11, 0.5); color: #fbbf24; display: inline-flex; align-items: center; gap: 6px;">📦 Archive</button>`;

    const deleteBtn = !isOwnerRole(currentUser) ? '' : `<button class="btn btn-danger btn-sm delete-site-card-btn" data-site-id="${site.id}" style="flex: 1; justify-content: center; font-size: 0.85rem; padding: 8px 12px; display: inline-flex; align-items: center; gap: 6px;">🗑️ Delete</button>`;

    return `
      <div class="site-card" data-site-id="${site.id}">
        <div>
          <div class="site-card-header">
            <span class="site-badge">${formatSiteId(site.id)} ${site.is_archived ? '(Archived)' : ''}</span>
            ${siteTypeBadgeHtml(site)}
          </div>
          <h3 class="site-card-address">${site.address}</h3>
        </div>
        ${isMgmt ? `
          <div style="margin-top: 18px; display: flex; gap: 10px; width: 100%;" class="no-print">
            ${archiveBtn}
            ${deleteBtn}
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  container.querySelectorAll('.site-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.site-manager-select') || e.target.closest('.site-branch-select')) return;
      if (e.target.closest('.archive-site-card-btn') || e.target.closest('.restore-site-card-btn') || e.target.closest('.delete-site-card-btn')) {
        return;
      }
      activeSiteId = parseInt(card.dataset.siteId);
      loadProjectPage(activeSiteId);
    });
  });

  container.querySelectorAll('.site-manager-select').forEach(sel => {
    sel.addEventListener('click', e => e.stopPropagation());
    sel.addEventListener('change', async () => {
      const site = allSites.find(x => String(x.id) === String(sel.dataset.siteId));
      if (!site) return;
      site.manager_id = sel.value || null;
      try { await db.collection('sites').doc(String(site.id)).update({ manager_id: site.manager_id }); showGreenToast(site.manager_id ? `Job assigned to ${siteManagerName(site)}` : 'Manager cleared'); }
      catch (err) { alert('Could not save: ' + err.message); }
      renderSitesList();
    });
  });

  container.querySelectorAll('.site-branch-select').forEach(sel => {
    sel.addEventListener('click', e => e.stopPropagation());
    sel.addEventListener('change', async () => {
      const site = allSites.find(x => String(x.id) === String(sel.dataset.siteId));
      if (!site) return;
      let v = sel.value;
      if (v === '__new__') { v = (prompt('Name of the new branch / department (e.g. Stoke):') || '').trim(); if (!v) { renderSitesList(); return; } }
      site.branch = v || null;
      try { await db.collection('sites').doc(String(site.id)).update({ branch: site.branch }); showGreenToast(v ? `Branch set to ${v}` : 'Branch cleared'); }
      catch (err) { alert('Could not save: ' + err.message); }
      renderSitesList();
    });
  });

  container.querySelectorAll('.archive-site-card-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleArchiveSite(parseInt(btn.dataset.siteId));
    });
  });

  container.querySelectorAll('.restore-site-card-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleRestoreSite(parseInt(btn.dataset.siteId));
    });
  });

  container.querySelectorAll('.delete-site-card-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleDeleteSite(parseInt(btn.dataset.siteId));
    });
  });
}

// The job's details from GVD Logic, shown at the top of an opened site (management only; Logic is where they are edited)
function customerPhonesHtml(lg) {
  const list = [...phoneNumbersIn(lg.customerPhone).map((n, i) => ({ label: i === 0 ? lg.customerPhoneLabel || '' : '', number: n })), ...(lg.customerPhones || [])];
  return list.filter(p => p.number).map(p => `<div>${p.label ? `<small style="color: var(--text-muted);">${diaryEsc(p.label)}</small> ` : ''}${telLinkHtml(p.number)}</div>`).join('');
}

function renderProjectLogicInfo(site) {
  const box = document.getElementById('projLogicInfo');
  if (!box) return;
  box.innerHTML = '';
  if (!isManagementUser(currentUser)) { box.style.display = 'none'; return; }
  const lg = allSiteLogic[String(site.id)];
  if (!lg) { box.style.display = 'none'; return; }
  const ukd = d => (d && /^\d{4}-\d{2}-\d{2}/.test(d)) ? formatUKDate(d) : '';
  const mgr = managerUsers().find(u => String(u.id) === String(site.manager_id));
  const cl = siteChecklist[String(site.id)], pct = cl && cl.n ? Math.round(cl.sum / (2 * cl.n) * 100) : null;
  const items = [['Job', lg.title], ['Reference', lg.ref], ['Status', site.job_status], ['Customer', lg.customerName], ['Customer phone', { h: customerPhonesHtml(lg) }], ['Address', { h: mapsLinkHtml(lg.customerAddress || site.address) }],
    ['Client / scheme', [lg.client, lg.scheme].filter(Boolean).join(' / ')], ['Work type', lg.workType], ['Manager', mgr ? mgr.full_name : ''], ['Branch', site.branch],
    ['Start', ukd(lg.startDate)], ['Target completion', ukd(lg.targetCompletion)]].filter(x => x[1] && (x[1].h === undefined || x[1].h));
  box.style.display = '';
  box.innerHTML = `<div class="site-card" style="margin-bottom: 16px; cursor: default;">
    <div style="font-size:0.75rem;font-weight:700;color:var(--text-muted);margin-bottom:10px;">JOB DETAILS FROM GVD LOGIC</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px 18px;">${items.map(([k, v]) => `<div><div style="font-size:0.68rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:.4px;">${k}</div><div style="font-size:0.92rem;font-weight:600;word-break:break-word;">${v && v.h !== undefined ? v.h : diaryEsc(v)}</div></div>`).join('')}</div>
    ${pct === null ? '' : `<div style="margin-top:12px;display:flex;align-items:center;gap:10px;"><span style="font-size:0.75rem;color:var(--text-muted);">Checklist</span><div style="flex:1;height:10px;border-radius:5px;background:rgba(255,255,255,0.12);overflow:hidden;"><i style="display:block;height:100%;width:${pct}%;background:${pct >= 100 ? '#2fa04f' : pct > 0 ? '#f0a21c' : '#e0524d'}"></i></div><b style="font-size:0.85rem;">${pct}% · ${cl.done} of ${cl.n} complete</b></div>`}
  </div>`;
}


// Tap to navigate / tap to call. iPhone opens Apple Maps; Android and computers open Google Maps.
const isAppleDevice = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function mapsHref(addr) { const q = encodeURIComponent(addr); return isAppleDevice() ? `https://maps.apple.com/?q=${q}` : `https://www.google.com/maps/search/?api=1&query=${q}`; }
// a map link never also triggers the card or chip it sits inside
document.addEventListener('click', e => { if (e.target.closest && e.target.closest('a.map-link')) e.stopPropagation(); }, true);
function mapsAnchor(addr) { return addr ? `<a href="${diaryEsc(mapsHref(addr))}" target="_blank" rel="noopener" class="map-link" title="Open in Maps" style="color: inherit; text-decoration: underline; text-decoration-style: dotted;">${diaryEsc(addr)}</a>` : ''; }
function mapsLinkHtml(addr) { return addr ? `<a href="${diaryEsc(mapsHref(addr))}" target="_blank" rel="noopener" style="color: inherit; text-decoration: underline; text-decoration-style: dotted;">📍 ${diaryEsc(addr)}</a>` : ''; }
function phoneNumbersIn(text) { return String(text || '').match(/\+?\d[\d\s().-]{7,}\d/g) || []; }
function telLinkHtml(num) { return `<a href="tel:${diaryEsc(String(num).replace(/[^\d+]/g, ''))}" style="color: var(--primary);">📞 ${diaryEsc(String(num).trim())}</a>`; }

function loadProjectPage(siteId) {
  activeSiteId = siteId;
  const site = allSites.find(s => parseInt(s.id) === siteId);
  if (!site) return;

  document.getElementById('sitesListContainer').style.display = 'none';
  document.getElementById('projectPageContainer').style.display = 'block';

  document.getElementById('projSiteIdBadge').textContent = `${formatSiteId(site.id)}${site.is_archived ? ' (Archived)' : ''}`;
  document.getElementById('projSiteAddress').innerHTML = mapsLinkHtml(site.address) || diaryEsc(site.address || '');
  renderProjectLogicInfo(site);
  const projTypeBadge = document.getElementById('projSiteTypeBadge');
  const canEditType = isManagementUser(currentUser);
  projTypeBadge.textContent = site.construction_type || (canEditType ? '+ Set type' : '');
  projTypeBadge.className = `site-type-badge ${(site.construction_type || '').toLowerCase()}`;
  projTypeBadge.style.display = (site.construction_type || canEditType) ? '' : 'none';
  projTypeBadge.style.cursor = canEditType ? 'pointer' : '';
  projTypeBadge.title = canEditType ? 'Click to change: Concrete, Timber or none' : '';
  projTypeBadge.onclick = canEditType ? async () => {
    const order = ['', 'Concrete', 'Timber'];
    site.construction_type = order[(order.indexOf(site.construction_type || '') + 1) % order.length];
    if (db) await db.collection('sites').doc(String(site.id)).update({ construction_type: site.construction_type }).catch(console.warn);
    saveLocalStorageData();
    loadProjectPage(parseInt(site.id));
  } : null;

  const actionsContainer = document.getElementById('projectPageActions');
  if (actionsContainer) {
    if (isManagementUser(currentUser)) {
      const archiveRestoreHtml = site.is_archived
        ? `<button class="btn btn-secondary btn-sm" id="btnRestoreProject">↩️ Restore Project</button>`
        : `<button class="btn btn-warning btn-sm" id="btnArchiveProject" style="background-color: rgba(245, 158, 11, 0.2); border: 1px solid rgba(245, 158, 11, 0.5); color: #fbbf24;">📦 Archive Project</button>`;

      const reportBtnHtml = isOwnerOrAdminUser(currentUser) ? `<button class="btn btn-primary btn-sm" id="btnJobReport">📄 Completed Job Report</button> ` : '';
      actionsContainer.innerHTML = `${reportBtnHtml}${archiveRestoreHtml} ${isOwnerRole(currentUser) ? '<button class="btn btn-danger btn-sm" id="btnDeleteProject">🗑️ Delete Project</button>' : ''}`;
      actionsContainer.style.display = 'flex';

      const repBtn = document.getElementById('btnJobReport');
      if (repBtn) repBtn.onclick = () => downloadJobReport(site, repBtn);

      const arcBtn = document.getElementById('btnArchiveProject');
      if (arcBtn) arcBtn.onclick = () => handleArchiveSite(site.id);

      const resBtn = document.getElementById('btnRestoreProject');
      if (resBtn) resBtn.onclick = () => handleRestoreSite(site.id);

      const delBtn = document.getElementById('btnDeleteProject');
      if (delBtn) delBtn.onclick = () => handleDeleteSite(site.id);
    } else {
      actionsContainer.style.display = 'none';
    }
  }

  const infoHost = document.getElementById('projSiteAddress').parentElement;
  let infoEl = document.getElementById('projSiteInfo');
  if (!infoEl) {
    infoEl = document.createElement('div');
    infoEl.id = 'projSiteInfo';
    infoEl.style.marginTop = '12px';
    infoHost.appendChild(infoEl);
  }
  infoEl.innerHTML = siteInfoHtml(site);

  renderProjectTabContent(site);
  renderPOTab(site);
  renderSiteFinance(site);
}


// -------------------------------------------------------------------
// COMPLETED JOB REPORT (Owner / Admin): full PDF of a job incl. photos, for the completion folder
// -------------------------------------------------------------------
// Loads a photo (URL or data URL) and returns a downscaled JPEG data URL, or null if it can't be read
async function jobReportPhoto(photo) {
  // Same-origin /files/<id> first (the browser blocks cross-origin reads of the Storage URL), then fall back
  const sources = [];
  if (photo.id && String(photo.id).startsWith('photo_') && photo.storage_path) sources.push(`/files/${encodeURIComponent(photo.id)}`);
  if (photo.data_url) sources.push(photo.data_url);
  if (photo.file_url) sources.push(photo.file_url);
  for (const src of sources) {
    const r = await jobReportPhotoFrom(src);
    if (r) return r;
  }
  return null;
}

async function jobReportPhotoFrom(src) {
  if (!src) return null;
  try {
    let blobUrl = src, made = false;
    if (!src.startsWith('data:')) {
      const res = await fetch(src);
      if (!res.ok) return null;
      blobUrl = URL.createObjectURL(await res.blob()); made = true;
    }
    const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = blobUrl; });
    const max = 1000, sc = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * sc); c.height = Math.round(img.naturalHeight * sc);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    if (made) URL.revokeObjectURL(blobUrl);
    return { data: c.toDataURL('image/jpeg', 0.78), w: c.width, h: c.height };
  } catch (e) { console.warn('Report photo skipped', e); return null; }
}

async function downloadJobReport(site, btn) {
  if (!isOwnerOrAdminUser(currentUser)) return;
  if (typeof window.jspdf === 'undefined' || typeof window.jspdf.jsPDF === 'undefined') { alert('The PDF library is still loading, please try again.'); return; }
  const original = btn ? btn.textContent : '';
  const setBtn = t => { if (btn) { btn.textContent = t; btn.disabled = t !== original; } };
  try {
    setBtn('⏳ Building report...');
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const navy = [15, 23, 42], grey = [100, 116, 139], line = [203, 213, 225];
    const W = 210, M = 15, R = W - M;
    const nowStr = new Date().toLocaleString('en-GB');
    let y = 0;

    const siteShifts = allShifts.filter(s => parseInt(s.site_id) === parseInt(site.id))
      .sort((a, b) => (a.shift_date || '').localeCompare(b.shift_date || ''));
    const workShifts = siteShifts.filter(s => !s.is_drying_day);
    const finishShift = siteShifts.filter(s => s.is_finish).pop();
    const dates = siteShifts.map(s => s.shift_date).filter(Boolean);
    const sitePhotos = allPhotos.filter(p => String(p.site_id) === String(site.id))
      .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
    const sitePdfs = allPdfs.filter(p => String(p.site_id) === String(site.id));
    const sitePOs = allPOs.filter(p => String(p.site_id) === String(site.id));
    const operatives = [...new Set(workShifts.map(s => (allUsers.find(u => String(u.id) === String(s.operative_id)) || {}).full_name).filter(Boolean))];
    const contactIds = Array.isArray(site.customer_contacts) ? site.customer_contacts.map(String) : [];
    const contacts = allUsers.filter(u => contactIds.includes(String(u.id)));

    // ---- header ----
    doc.setFillColor(...navy); doc.rect(0, 0, W, 5, 'F');
    const logo = await getLogoBase64();
    if (logo) {
      const sz = await ciImageSize(logo);
      let w = 50, h = 22;
      if (sz && sz.w && sz.h) { const ar = sz.w / sz.h; if (ar > 50 / 22) { w = 50; h = 50 / ar; } else { h = 22; w = 22 * ar; } }
      try { doc.addImage(logo, 'PNG', M, 12, w, h, undefined, 'FAST'); } catch (e) { /* logo optional */ }
    }
    doc.setTextColor(...navy); doc.setFont('helvetica', 'bold'); doc.setFontSize(20);
    doc.text('JOB COMPLETION REPORT', R, 22, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...grey);
    doc.text(`Generated ${nowStr} by ${currentUser.full_name || 'Admin'}`, R, 28, { align: 'right' });
    doc.setDrawColor(...line); doc.setLineWidth(0.4); doc.line(M, 37, R, 37);

    doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...navy);
    const addrLines = doc.splitTextToSize(site.address || '', R - M);
    doc.text(addrLines, M, 46);
    y = 46 + addrLines.length * 6;

    const first = dates[0], last = dates[dates.length - 1];
    const summary = [
      ['Site reference', formatSiteId(site.id)],
      ['Construction type', site.construction_type || '-'],
      ...(site.job_status ? [['Job status (from GVD Logic)', site.job_status]] : []),
      ['Status', site.is_archived ? 'Archived' : (finishShift ? 'Completed' : 'Active')],
      ['First shift', first ? formatUKDate(first) : '-'],
      ['Completed / last shift', finishShift ? formatUKDate(finishShift.shift_date) : (last ? formatUKDate(last) : '-')],
      ['Shifts worked', String(workShifts.length)],
      ['Operatives', operatives.join(', ') || '-'],
      ['Photos on file', String(sitePhotos.length)]
    ];
    if (contacts.length) summary.push(['Customer contact', contacts.map(c => c.full_name + (c.phone ? ' (' + c.phone + ')' : '')).join(', ')]);
    SITE_INFO_FIELDS.forEach(([key, label]) => { if ((site[key] || '').trim()) summary.push([label, site[key].trim()]); });
    doc.autoTable({
      startY: y + 2, body: summary, theme: 'plain', margin: { left: M, right: M },
      styles: { fontSize: 10, cellPadding: 1.8, textColor: [30, 41, 59], overflow: 'linebreak' },
      columnStyles: { 0: { cellWidth: 48, textColor: grey, fontStyle: 'bold' } }
    });
    y = doc.lastAutoTable.finalY + 8;

    // ---- shift history ----
    const section = (title) => {
      if (y > 250) { doc.addPage(); y = 20; }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...navy);
      doc.text(title, M, y);
      y += 3;
    };
    const tableStyle = {
      theme: 'grid', margin: { left: M, right: M },
      headStyles: { fillColor: navy, textColor: [255, 255, 255], fontSize: 9 },
      styles: { fontSize: 9, cellPadding: 2.5, textColor: [30, 41, 59], lineColor: [226, 232, 240], lineWidth: 0.2, overflow: 'linebreak' }
    };
    section('Shift history');
    if (siteShifts.length) {
      doc.autoTable({
        ...tableStyle, startY: y,
        head: [['Date', 'Period', 'Operative', 'Task']],
        body: siteShifts.map(s => {
          const op = allUsers.find(u => String(u.id) === String(s.operative_id));
          const per = s.is_drying_day ? '-' : (s.shift_period === 'am' ? 'AM' : s.shift_period === 'pm' ? 'PM' : 'All day');
          return [formatUKDate(s.shift_date), per, s.is_drying_day ? '-' : (op ? op.full_name : 'Unassigned'), (s.is_drying_day ? (isThirdParty(s) ? 'Work by 3rd Party' : 'Drying day') : (s.task || '')) + (s.is_finish ? '  [FINISH]' : '')];
        })
      });
      y = doc.lastAutoTable.finalY + 8;
    } else { doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(...grey); doc.text('No shifts recorded.', M, y + 5); y += 12; }

    // ---- documents & POs ----
    if (sitePdfs.length || sitePOs.length) {
      section('Documents & purchase orders');
      const rows = [
        ...sitePdfs.map(p => ['Document', p.filename || p.name || 'PDF', p.uploader_name || '', formatUKDate(p.created_at)]),
        ...sitePOs.map(p => ['Purchase order', p.po_number || '', p.requested_by_name || p.requested_by || '', formatUKDate(p.created_at || p.requested_at)])
      ];
      doc.autoTable({ ...tableStyle, startY: y, head: [['Type', 'Reference / file', 'By', 'Date']], body: rows });
      y = doc.lastAutoTable.finalY + 8;
    }

    // ---- photos ----
    doc.addPage(); y = 20;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...navy);
    doc.text(`Photos (${sitePhotos.length})`, M, y); y += 6;
    if (!sitePhotos.length) {
      doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(...grey);
      doc.text('No photos were uploaded for this job.', M, y + 4);
    }
    const colW = (R - M - 6) / 2, cellH = 78;
    let col = 0, skipped = 0;
    for (let i = 0; i < sitePhotos.length; i++) {
      setBtn(`⏳ Photos ${i + 1}/${sitePhotos.length}...`);
      const p = sitePhotos[i];
      const img = await jobReportPhoto(p);
      if (col === 0 && y + cellH > 280) { doc.addPage(); y = 20; }
      const x = M + col * (colW + 6);
      if (img) {
        const ar = img.w / img.h;
        let w = colW, h = colW / ar;
        if (h > cellH - 10) { h = cellH - 10; w = h * ar; }
        try { doc.addImage(img.data, 'JPEG', x + (colW - w) / 2, y, w, h, undefined, 'FAST'); } catch (e) { skipped++; }
      } else {
        skipped++;
        doc.setDrawColor(...line); doc.rect(x, y, colW, cellH - 10);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...grey);
        doc.text('Photo could not be loaded', x + colW / 2, y + (cellH - 10) / 2, { align: 'center' });
      }
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...grey);
      doc.text(`${i + 1}. ${p.uploader_name || 'Operative'} - ${formatUKDate(p.created_at)}`, x, y + cellH - 4);
      if (col === 1) { col = 0; y += cellH; } else col = 1;
    }
    if (skipped) console.warn(`${skipped} photo(s) could not be added to the report`);

    // ---- footer page numbers ----
    const pages = doc.getNumberOfPages();
    for (let i = 1; i <= pages; i++) {
      doc.setPage(i); doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...grey);
      doc.text(`${formatSiteId(site.id)} - ${site.address || ''}`.slice(0, 90), M, 289);
      doc.text(`Page ${i} of ${pages}`, R, 289, { align: 'right' });
    }

    const safe = (site.address || 'job').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 50);
    doc.save(`Completion-Report-${formatSiteId(site.id)}-${safe}.pdf`);
    showGreenToast(skipped ? `📄 Report saved (${skipped} photo${skipped > 1 ? 's' : ''} could not be loaded)` : '📄 Completion report saved');
  } catch (err) {
    console.error('Job report error:', err);
    alert('Could not build the report: ' + err.message);
  } finally {
    setBtn(original);
  }
}

async function handleArchiveSite(siteId) {
  const site = allSites.find(s => parseInt(s.id) === parseInt(siteId));
  if (!site) return;

  site.is_archived = true;
  if (db) {
    try {
      await db.collection('sites').doc(String(site.id)).update({ is_archived: true });
    } catch (e) {
      console.error('Error archiving site in Firestore:', e);
    }
  }
  saveLocalStorageData();
  showGreenToast(`📦 Site #${site.id} moved to database archive`);
  if (activeSiteId === siteId) {
    activeSiteId = null;
  }
  renderActiveView();
}

async function handleRestoreSite(siteId) {
  const site = allSites.find(s => parseInt(s.id) === parseInt(siteId));
  if (!site) return;

  site.is_archived = false;
  if (db) {
    try {
      await db.collection('sites').doc(String(site.id)).update({ is_archived: false });
    } catch (e) {
      console.error('Error restoring site in Firestore:', e);
    }
  }
  saveLocalStorageData();
  showGreenToast(`↩️ Site #${site.id} restored to active projects`);
  renderActiveView();
}

async function handleDeleteSite(siteId) {
  const site = allSites.find(s => parseInt(s.id) === parseInt(siteId));
  if (!site) return;
  if (!isOwnerRole(currentUser)) { alert('Only an Owner can delete a site. You can archive it instead.'); return; }

  if (!confirm(`Are you sure you want to PERMANENTLY DELETE Site #${site.id} (${site.address})?\n\nThis will remove the site and all its associated shifts, photos and documents from the database. This action cannot be undone.`)) {
    return;
  }

  const wantRef = formatSiteId(site.id);
  const typed = prompt(`Type the site reference (${wantRef}) to confirm the permanent delete:`);
  if (typed === null || typed.trim().toLowerCase() !== String(wantRef).trim().toLowerCase()) {
    if (typed !== null) alert('That did not match, so nothing was deleted.');
    return;
  }

  if (db) {
    try {
      await db.collection('sites').doc(String(site.id)).delete();

      const relatedShifts = allShifts.filter(s => parseInt(s.site_id) === parseInt(site.id));
      for (const s of relatedShifts) {
        await db.collection('shifts').doc(String(s.id)).delete();
      }

      const relatedPhotos = allPhotos.filter(p => parseInt(p.site_id) === parseInt(site.id));
      for (const p of relatedPhotos) {
        await db.collection('photos').doc(String(p.id)).delete();
      }

      const relatedPdfs = allPdfs.filter(pdf => parseInt(pdf.site_id) === parseInt(site.id));
      for (const pdf of relatedPdfs) {
        await db.collection('pdfs').doc(String(pdf.id)).delete();
      }
    } catch (e) {
      console.error('Error deleting site and records from Firestore:', e);
    }
  }

  allSites = allSites.filter(s => parseInt(s.id) !== parseInt(siteId));
  allShifts = allShifts.filter(s => parseInt(s.site_id) !== parseInt(siteId));
  allPhotos = allPhotos.filter(p => parseInt(p.site_id) !== parseInt(siteId));
  allPdfs = allPdfs.filter(p => parseInt(p.site_id) !== parseInt(siteId));

  saveLocalStorageData();
  showGreenToast(`🗑️ Site #${siteId} permanently deleted`);
  if (activeSiteId === siteId) {
    activeSiteId = null;
  }
  renderActiveView();
}

// Where to show a photo from. Photos taken in Live carry their own address; ones sent across from GVD Logic only say where the file is
// stored, so they are shown through /files/<id> (these used to appear as empty boxes).
function photoSrc(p) {
  return p.file_url || p.data_url || (p.storage_path ? `/files/${encodeURIComponent(p.id)}` : '');
}

// A job's photos, newest first: the grid and the arrows in the viewer use the same order
const photosForSite = siteId => allPhotos.filter(p => String(p.site_id) === String(siteId))
  .sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0) || String(a.id).localeCompare(String(b.id)));
let lightboxPhotoId = null;
function stepPhoto(by) {
  const now = allPhotos.find(p => String(p.id) === lightboxPhotoId);
  if (!now) return;
  const list = photosForSite(now.site_id), i = list.findIndex(p => String(p.id) === lightboxPhotoId);
  if (list.length > 1 && i >= 0) openPhotoLightbox(list[(i + by + list.length) % list.length]);
}
document.addEventListener('click', e => { const b = e.target.closest && e.target.closest('[data-photostep]'); if (b) stepPhoto(Number(b.dataset.photostep)); });
document.addEventListener('keydown', e => {
  const m = document.getElementById('modalPhotoLightbox');
  if (!m || getComputedStyle(m).display === 'none') return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepPhoto(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); stepPhoto(1); }
});
let photoTouchX = null;   // swipe left or right on a phone
document.addEventListener('touchstart', e => { photoTouchX = e.target && e.target.id === 'lightboxImg' && e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
document.addEventListener('touchend', e => {
  if (photoTouchX === null) return;
  const dx = e.changedTouches[0].clientX - photoTouchX; photoTouchX = null;
  if (Math.abs(dx) > 50) stepPhoto(dx < 0 ? 1 : -1);
}, { passive: true });

function openPhotoLightbox(photo) {
  if (!photo) return;
  lightboxPhotoId = String(photo.id);
  const list = photosForSite(photo.site_id), at = list.findIndex(p => String(p.id) === lightboxPhotoId);
  document.getElementById('lightboxTitle').textContent = list.length > 1 ? `📷 Photo ${at + 1} of ${list.length}` : '📷 Site Photo Preview';
  document.querySelectorAll('[data-photostep]').forEach(b => { b.style.display = list.length > 1 ? '' : 'none'; });

  const imgEl = document.getElementById('lightboxImg');
  const metaEl = document.getElementById('lightboxMeta');
  const dlBtn = document.getElementById('lightboxDownloadBtn');
  const delBtn = document.getElementById('lightboxDeleteBtn');

  imgEl.src = photoSrc(photo);
  const filename = photo.original_name || photo.filename || `Site_Photo_${photo.id}.png`;
  
  dlBtn.onclick = (e) => {
    e.preventDefault();
    if (photo.storage_path) {
      const link = document.createElement('a');
      link.href = `/files/${encodeURIComponent(photo.id)}?dl=1`;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      setTimeout(() => link.remove(), 1000);
    } else {
      forceDownloadFile(filename, photo.data_url, 'image/png');
    }
  };

  metaEl.innerHTML = `Uploaded by <strong>${photo.uploader_name || 'Operative'}</strong> on ${formatUKDate(photo.created_at)}`;

  const canDelete = isManagementUser(currentUser) || String(photo.uploader_id) === String(currentUser.id);
  if (canDelete) {
    delBtn.style.display = 'inline-flex';
    delBtn.onclick = async () => {
      if (confirm('Delete this photo permanently?')) {
        closeModal('modalPhotoLightbox');
        if (photo.storage_path && typeof firebase.storage === 'function') {
          await getStorageForBucket(photo.storage_bucket || STORAGE_BUCKETS[0]).ref(photo.storage_path).delete().catch(console.warn);
        }
        if (db) await db.collection('photos').doc(String(photo.id)).delete();
        allPhotos = allPhotos.filter(p => String(p.id) !== String(photo.id));
        deduplicatePhotos();
        saveLocalStorageData();
        if (activeSiteId) loadProjectPage(activeSiteId);
      }
    };
  } else {
    delBtn.style.display = 'none';
  }

  openModal('modalPhotoLightbox');
}

function renderProjectTabContent(site) {
  // Tab 1: Shifts
  const siteShifts = allShifts.filter(s => parseInt(s.site_id) === parseInt(site.id));
  const plannerContainer = document.getElementById('sitePlannerShiftsList');
  if (siteShifts.length === 0) {
    plannerContainer.innerHTML = `<p style="color: var(--text-muted); grid-column: 1 / -1;">No shifts assigned for this site.</p>`;
  } else {
    plannerContainer.innerHTML = siteShifts.map(s => {
      const op = allUsers.find(u => String(u.id) === String(s.operative_id));
      if (s.is_drying_day) {
        return `<div class="site-card"><div class="site-card-header"><strong>${blockLabel(s)}</strong></div><p style="color: var(--primary); font-weight: 600;">📅 ${formatUKDate(s.shift_date)}</p></div>`;
      }
      const seenText = s.seen_at ? `Seen — ${formatUKDateTime(s.seen_at)}` : 'Not seen';
      const seenBadgeHtml = isManagementUser(currentUser) ? `<span class="shift-seen-status ${s.seen_at ? 'seen' : 'not-seen'}">${seenText}</span>` : '';
      return `
        <div class="site-card">
          <div class="site-card-header">
            <strong>👤 ${op ? op.full_name : 'Operative'}</strong>
            ${seenBadgeHtml}
          </div>
          <p style="color: var(--primary); font-weight: 600; margin-bottom: 8px;">📅 ${formatUKDate(s.shift_date)}</p>
          <p style="font-size: 0.9rem;">${s.task}</p>
        </div>
      `;
    }).join('');
  }

  // Tab 2: Photos Gallery
  deduplicatePhotos();
  const sitePhotos = photosForSite(site.id);
  const gallery = document.getElementById('photoGalleryContainer');
  if (sitePhotos.length === 0) {
    gallery.innerHTML = `<p style="color: var(--text-muted); grid-column: 1 / -1;">No photos uploaded yet.</p>`;
  } else {
    gallery.innerHTML = sitePhotos.map(p => {
      const canDelete = isManagementUser(currentUser) || String(p.uploader_id) === String(currentUser.id);
      return `
        <div class="photo-card" data-photo-id="${p.id}" style="cursor: pointer;">
          <img src="${photoSrc(p)}" class="photo-img" loading="lazy" alt="Project Photo" title="Click to enlarge & download">
          <div class="photo-meta">
            <div>
              <strong>${p.uploader_name || 'Operative'}</strong><br>
              <span style="font-size: 0.75rem;">${formatUKDate(p.created_at)}</span>
            </div>
            ${canDelete ? `<button class="btn btn-danger btn-sm delete-photo-btn" data-photo-id="${p.id}" style="padding: 2px 8px; font-size: 0.75rem;">Delete</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    gallery.querySelectorAll('.photo-card').forEach(card => {
      const photoId = String(card.dataset.photoId);
      const photo = allPhotos.find(p => String(p.id) === photoId);
      if (!photo) return;

      card.querySelector('.photo-img').addEventListener('click', (e) => {
        e.stopPropagation();
        openPhotoLightbox(photo);
      });

      const delBtn = card.querySelector('.delete-photo-btn');
      if (delBtn) {
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (confirm('Delete this photo permanently?')) {
            if (photo.storage_path && typeof firebase.storage === 'function') {
              await getStorageForBucket(photo.storage_bucket || STORAGE_BUCKETS[0]).ref(photo.storage_path).delete().catch(console.warn);
            }
            if (db) await db.collection('photos').doc(photoId).delete();
            allPhotos = allPhotos.filter(p => String(p.id) !== photoId);
            deduplicatePhotos();
            saveLocalStorageData();
            loadProjectPage(site.id);
          }
        });
      }
    });
  }

  // Tab 3: PDF Files
  const sitePdfs = allPdfs.filter(pdf => String(pdf.site_id) === String(site.id) && pdf.file_type !== 'invoice');   // invoices live in the invoice and purchase-order screens, not in this list
  const pdfList = document.getElementById('pdfListContainer');
  if (sitePdfs.length === 0) {
    pdfList.innerHTML = `<p style="color: var(--text-muted);">No PDF documents uploaded yet.</p>`;
  } else {
    pdfList.innerHTML = sitePdfs.map(pdf => {
      const canDelete = isManagementUser(currentUser) || String(pdf.uploader_id) === String(currentUser.id);
      const isExcelFile = pdf.file_type === 'excel' || /\.(xlsx|xlsm|xls|csv)$/i.test(pdf.filename || '');
      return `
        <div class="pdf-item">
          <div class="pdf-info">
            <span class="pdf-icon">${isExcelFile ? '📊' : '📄'}</span>
            <div>
              <div class="pdf-name">${pdf.filename}</div>
              <div class="pdf-meta-details">Uploaded by ${pdf.uploader_name || 'Staff'} on ${formatUKDate(pdf.created_at)}${pdf.invoice_net != null && isManagementUser(currentUser) ? ` · Invoice ${diaryEsc(pdf.po_number || '')} ${diaryEsc(formatPounds(pdf.invoice_net))} ex VAT` : ''}</div>
            </div>
          </div>
          <div style="display: flex; gap: 8px;">
            <button class="btn btn-secondary btn-sm download-pdf-btn" data-pdf-id="${pdf.id}">${isExcelFile ? 'Download Excel' : 'View / Download PDF'}</button>
            ${canDelete ? `<button class="btn btn-danger btn-sm delete-pdf-btn" data-pdf-id="${pdf.id}">Delete</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    pdfList.querySelectorAll('.download-pdf-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pdfId = String(btn.dataset.pdfId);
        const pdf = allPdfs.find(p => String(p.id) === pdfId);
        if (pdf && pdf.storage_path) {
          // Served from our own domain via the siteFile function so phones download it normally
          const fileHref = await siteFileUrl(pdf).catch(err => { alert(err.message || 'Could not open that file.'); return null; });
          if (!fileHref) return;
          if (fileViewerKind(pdf.filename) === 'pdf') {
            openFileViewer(fileHref, pdf.filename);
          } else {
            const link = document.createElement('a');
            link.href = fileHref;
            link.download = pdf.filename || 'file';
            document.body.appendChild(link);
            link.click();
            setTimeout(() => link.remove(), 1000);
          }
        } else if (pdf && pdf.file_url) {
          const win = window.open(pdf.file_url, '_blank');
          if (!win) window.location.href = pdf.file_url;
        } else if (pdf) {
          forceDownloadFile(pdf.filename, pdf.data_url, /\.pdf$/i.test(pdf.filename || '') ? 'application/pdf' : 'application/octet-stream');
        }
      });
    });

    pdfList.querySelectorAll('.delete-pdf-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (confirm('Delete this file?')) {
          const pdfId = String(btn.dataset.pdfId);
          const doomed = allPdfs.find(p => String(p.id) === pdfId);
          if (doomed && doomed.storage_path && typeof firebase.storage === 'function') {
            await getStorageForBucket(doomed.storage_bucket || STORAGE_BUCKETS[0]).ref(doomed.storage_path).delete().catch(console.warn);
          }
          if (db) await db.collection('pdfs').doc(pdfId).delete();
          allPdfs = allPdfs.filter(pdf => String(pdf.id) !== pdfId);
          saveLocalStorageData();
          loadProjectPage(site.id);
        }
      });
    });
  }

  // Tab 4: Customer Tab (Management roles)
  if (isManagementUser(currentUser)) {
    // Ensure site has a customer_token
    if (!site.customer_token) {
      site.customer_token = 'token_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);
      if (db) db.collection('sites').doc(String(site.id)).update({ customer_token: site.customer_token });
      saveLocalStorageData();
    }

    const activeAdmins = allUsers.filter(u => isManagementUser(u) && (!u.status || u.status.toLowerCase() === 'active'));
    let contactIds = [];
    if (Array.isArray(site.customer_contacts)) {
      contactIds = site.customer_contacts.map(String);
    } else if (Array.isArray(appSettings.default_customer_contacts)) {
      contactIds = appSettings.default_customer_contacts.map(String);
    } else {
      contactIds = activeAdmins.map(a => String(a.id));
    }

    const checklist = document.getElementById('adminContactsChecklist');
    if (checklist) {
      checklist.innerHTML = activeAdmins.map(admin => {
        const title = admin.job_title || (admin.email === 'phil@gvdcontracts.com' ? 'Managing Director' : admin.role);
        return `
          <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 0.9rem;">
            <input type="checkbox" class="admin-contact-chk" value="${admin.id}" ${contactIds.map(String).includes(String(admin.id)) ? 'checked' : ''}>
            <strong>${admin.full_name}</strong> (${title}) — ${admin.phone || admin.email}
          </label>
        `;
      }).join('');

      checklist.querySelectorAll('.admin-contact-chk').forEach(chk => {
        chk.addEventListener('change', async () => {
          const selectedIds = Array.from(checklist.querySelectorAll('.admin-contact-chk:checked')).map(c => c.value);
          site.customer_contacts = selectedIds;
          if (db) await db.collection('sites').doc(String(site.id)).update({ customer_contacts: selectedIds });
          saveLocalStorageData();
          loadProjectPage(site.id);
        });
      });
    }

    const printBadge = document.getElementById('printSiteIdBadge');
    if (printBadge) printBadge.textContent = formatSiteId(site.id);
    document.getElementById('printSiteAddress').textContent = site.address;
    const printAppNameEl = document.getElementById('printAppName');
    if (printAppNameEl) printAppNameEl.textContent = appSettings.app_name || 'GVD LIVE';
    if (appSettings.logo_url) {
      const printLogo = document.getElementById('printLogoImg');
      if (printLogo) printLogo.src = appSettings.logo_url;
    }

    // Direct Camera-Scannable Live URL
    const customerUrl = `https://gvd-live.web.app/?customer=${site.customer_token}`;
    document.getElementById('qrCodeContainer').innerHTML = generateQRCodeSVG(customerUrl);

    // Per-property review link (for a customer who has lost the QR code)
    {
      const url = `https://gvd-live.web.app/review/${site.customer_token}`;
      const msg = `Hello, thank you for allowing GVD Contracts to carry out the work at ${site.address}. We would really appreciate your feedback. It only takes a minute: ${url}`;
      document.getElementById('reviewLink').value = url;
      document.getElementById('reviewWhatsApp').href = `https://wa.me/?text=${encodeURIComponent(msg)}`;
      document.getElementById('reviewSms').href = `sms:?&body=${encodeURIComponent(msg)}`;
      document.getElementById('reviewEmail').href = `mailto:?subject=${encodeURIComponent('How did we do? Your feedback for GVD Contracts')}&body=${encodeURIComponent(msg)}`;
      const sh = document.getElementById('reviewShare');
      sh.style.display = navigator.share ? '' : 'none';
      const copy = async () => {
        try { await navigator.clipboard.writeText(msg); showGreenToast('📋 Message copied'); }
        catch (e) { const box = document.getElementById('reviewLink'); box.focus(); box.select(); showGreenToast('Press and hold the link to copy it'); }
      };
      document.getElementById('reviewCopy').onclick = copy;
      sh.onclick = async () => {
        try { await navigator.share({ title: 'Review GVD Contracts', text: msg, url }); }
        catch (e) { if (e.name !== 'AbortError') copy(); }
      };
    }

    const printContactsGrid = document.getElementById('printContactsGrid');
    const selectedContacts = activeAdmins.filter(a => contactIds.map(String).includes(String(a.id)));
    if (selectedContacts.length === 0) {
      printContactsGrid.innerHTML = `<p style="color: #64748b; font-size: 0.85rem;">No contact assigned.</p>`;
    } else {
      printContactsGrid.innerHTML = selectedContacts.map(c => {
        const jobTitle = c.job_title || (c.email === 'phil@gvdcontracts.com' ? 'Managing Director' : c.role);
        return `
          <div class="print-contact-card">
            <div class="print-contact-name">${c.full_name} (${jobTitle})</div>
            <div class="print-contact-details">📞 ${c.phone || 'N/A'}</div>
            <div class="print-contact-details">✉️ ${c.email}</div>
          </div>
        `;
      }).join('');
    }
  }
}

// -------------------------------------------------------------------
// LABOUR SHEET VIEW (MANAGEMENT ROLES)
// -------------------------------------------------------------------
function renderLabourSheetView() {
  const weekDays = getWeekDays(currentLabourWeekOffset);
  document.getElementById('labourWeekRangeLabel').textContent = `${formatDateShort(weekDays[0])} — ${formatDateShort(weekDays[6])}`;
  const todayKey = formatDateISO(new Date());
  const dayKeys = weekDays.map(d => formatDateISO(d));

  // everyone booked this week on a real job (drying days have no operative)
  const branchShift = s => {
    if (!branchView()) return true;
    const site = allSites.find(st => parseInt(st.id) === parseInt(s.site_id));
    const op = allUsers.find(u => String(u.id) === String(s.operative_id));
    const own = branchKey(branchView());
    return !site || !branchKey(site.branch) || branchKey(site.branch) === own || branchKey(op && op.branch) === own;
  };
  const weekShifts = allShifts.filter(s => s.operative_id && !s.is_drying_day && dayKeys.includes(s.shift_date) && branchShift(s));
  // Saturday and Sunday only show when someone is working them
  const cols = weekDays.map((d, i) => ({ d, key: dayKeys[i], weekend: isWeekendDay(d) })).filter(c => !c.weekend || weekShifts.some(s => s.shift_date === c.key));

  const showMiles = canSeeMiles();
  const mileBtn = document.getElementById('labourMileageReportBtn'); if (mileBtn) mileBtn.style.display = showMiles ? '' : 'none';
  const headerRow = document.getElementById('labourHeaderRow');
  headerRow.innerHTML = `
    <th class="op-name-col">Operative</th>
    ${cols.map(c => `<th class="lb-dayhead${c.key === todayKey ? ' lb-today' : ''}" style="text-align: center;"><span>${c.d.toLocaleDateString('en-GB', { weekday: 'short' })}</span><b>${c.d.getDate()}</b></th>`).join('')}
    ${showMiles ? `<th class="lb-dayhead" style="text-align: center;" title="Road miles from home to site and back. Tap a number for the daily breakdown."><span>Miles</span><b>mi</b></th>` : `<th class="lb-dayhead" style="text-align: center;"><span>Days</span><b>&Sigma;</b></th>`}
  `;
  const tbody = document.getElementById('labourTableBody');
  if (showMiles) loadMiles(dayKeys[0]);

  if (weekShifts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${cols.length + 2}" style="text-align: center; color: var(--text-muted); padding: 30px;">Nobody is booked on a job this week.</td></tr>`;
    return;
  }

  // sectionalise by the manager of the job: Phil's jobs, Dave's jobs, ...  (an operative appears under each manager whose jobs they are on)
  const mgrOf = shift => {
    const site = allSites.find(st => parseInt(st.id) === parseInt(shift.site_id));
    const m = site && site.manager_id ? allUsers.find(u => String(u.id) === String(site.manager_id)) : null;
    return m ? { id: String(m.id), name: m.full_name, user: m } : { id: 'none', name: 'No manager assigned', user: null };
  };
  const groups = new Map();
  weekShifts.forEach(sh => {
    const m = mgrOf(sh);
    if (!groups.has(m.id)) groups.set(m.id, { ...m, byOp: new Map() });
    const g = groups.get(m.id);
    if (!g.byOp.has(String(sh.operative_id))) g.byOp.set(String(sh.operative_id), []);
    g.byOp.get(String(sh.operative_id)).push(sh);
  });
  const dayFrac = sh => (sh.shift_period === 'am' || sh.shift_period === 'pm') ? 0.5 : 1;
  const fmtDays = n => (Math.round(n * 2) / 2).toString();
  const meId = currentUser ? String(currentUser.id) : '';
  const order = Array.from(groups.values()).sort((a, b) => (a.id === meId ? -1 : b.id === meId ? 1 : a.id === 'none' ? 1 : b.id === 'none' ? -1 : a.name.localeCompare(b.name)));

  tbody.innerHTML = order.map(g => {
    const ops = Array.from(g.byOp.entries()).map(([opId, shifts]) => ({ op: allUsers.find(u => String(u.id) === opId), shifts })).filter(x => x.op)
      .sort((a, b) => a.op.full_name.localeCompare(b.op.full_name));
    const allG = ops.flatMap(x => x.shifts);
    const head = `<tr class="labour-section"><td colspan="${cols.length + 2}"><span class="lb-mgr-dot" style="background: ${g.user ? userColor(g.user) : '#64748b'};"></span><strong>${g.name}</strong>${g.id === meId ? ' <span class="lb-me">your jobs</span>' : ''}<span class="lb-sum">${ops.length} ${ops.length === 1 ? 'person' : 'people'} &middot; ${allG.length} shift${allG.length === 1 ? '' : 's'} &middot; ${fmtDays(allG.reduce((t, sh) => t + dayFrac(sh), 0))} ${fmtDays(allG.reduce((t, sh) => t + dayFrac(sh), 0)) === '1' ? 'day' : 'days'}</span></td></tr>`;
    const rows = ops.map(({ op, shifts }) => {
      const cells = cols.map(c => {
        const dayShifts = shifts.filter(sh => sh.shift_date === c.key);
        const badges = dayShifts.map(sh => {
          const site = allSites.find(st => parseInt(st.id) === parseInt(sh.site_id));
          const full = site ? site.address : 'Site #' + sh.site_id;
          return `<div class="labour-assignment-badge" style="border-left-color: ${userColor(op)};" title="${(full + ' - ' + (sh.task || '')).replace(/"/g, '&quot;')}">
            <div class="lb-addr">${full.split(',')[0]}${site && !inBranch(site) ? ` <span class="branch-tag">${diaryEsc(site.branch)}</span>` : ''}</div>
            <div class="lb-task">${sh.shift_period === 'am' || sh.shift_period === 'pm' ? `<span class="sc-per ${sh.shift_period}">${sh.shift_period.toUpperCase()}</span> ` : ''}${sh.task || ''}</div>
          </div>`;
        }).join('');
        return `<td class="labour-cell${dayShifts.length ? '' : ' empty-cell'}${c.key === todayKey ? ' lb-today-cell' : ''}" data-label="${c.d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' })}">${badges || '<span style="color: var(--border-color); font-size: 0.75rem;">&mdash;</span>'}</td>`;
      }).join('');
      return `<tr class="labour-row"><td class="labour-name" style="font-weight: 700;"><span class="lb-op-dot" style="background: ${userColor(op)};"></span>${op.full_name}${op.role && op.role !== 'Operative' ? ` <span style="font-size: 0.75rem; color: var(--text-muted);">(${op.role})</span>` : ''}</td>${cells}${showMiles ? milesCell(dayKeys[0], String(op.id)) : `<td class="labour-cell lb-total" data-label="Days"><b>${fmtDays(shifts.reduce((t, sh) => t + dayFrac(sh), 0))}</b></td>`}</tr>`;
    }).join('');
    return head + rows;
  }).join('');
}

// -------------------------------------------------------------------
// MILEAGE IN THE LABOUR SHEET (Owner / Admin). Road miles from each person's home to their sites and back, worked out by the
// Hub's mileage function (the same one the old Mileage app used). Tap a number for the daily breakdown; the report covers everyone.
// -------------------------------------------------------------------
const MILES = { weeks: new Map(), loading: new Set() };   // Monday date -> result from the server, or { error }
function canSeeMiles() {
  return !!(currentUser && auth && (currentUser.role === 'Owner' || currentUser.role === 'Admin' || String(currentUser.email || '').toLowerCase() === 'phil@gvdcontracts.com'));
}
async function loadMiles(weekStart, force) {
  if (!canSeeMiles() || !auth.currentUser) return;
  if (!force && (MILES.weeks.has(weekStart) || MILES.loading.has(weekStart))) return;
  MILES.loading.add(weekStart);
  if (force) MILES.weeks.delete(weekStart);
  refreshMilesViews();
  try {
    const idToken = await auth.currentUser.getIdToken();
    const r = (await firebase.app().functions('europe-west2').httpsCallable('mlWeek', { timeout: 300000 })({ idToken, date: weekStart })).data;
    MILES.weeks.set(weekStart, r);
  } catch (err) {
    const code = String(err.code || '').replace('functions/', '');
    MILES.weeks.set(weekStart, { error: ['permission-denied', 'invalid-argument'].includes(code) ? err.message : 'Could not work out the miles just now. Try again in a moment.' });
  }
  MILES.loading.delete(weekStart);
  refreshMilesViews();
}
function refreshMilesViews() {
  const lab = document.getElementById('view-labour-sheet');
  if (lab && lab.style.display !== 'none') renderLabourSheetView();
  const m = document.getElementById('modalMiles');
  if (m && m.classList.contains('active') && MILES.open) MILES.open();
}
const milesPerson = (week, uid) => { const r = MILES.weeks.get(week); return r && r.people ? r.people.find(o => String(o.uid) === String(uid)) || null : null; };
function milesCell(week, uid) {
  const r = MILES.weeks.get(week), loading = MILES.loading.has(week) || !r;
  let txt = '…', title = 'Working out the road miles…', cls = '';
  if (!loading) {
    const o = milesPerson(week, uid);
    if (r.error) { txt = '—'; title = r.error; }
    else if (!o || o.hidden) { txt = '—'; title = o ? 'Removed from the mileage list' : 'No mileage for this person'; }
    else if (o.problem) { txt = '⚠'; title = o.problem; cls = ' lb-miles-warn'; }
    else { txt = o.miles.toFixed(1) + (o.incomplete ? ' ⚠' : ''); title = 'Tap for the daily breakdown'; cls = o.incomplete ? ' lb-miles-warn' : ''; }
  }
  return `<td class="labour-cell lb-total lb-miles${cls}" data-label="Miles" data-miles-uid="${diaryEsc(uid)}" data-miles-week="${week}" title="${diaryEsc(title)}"><b>${txt}</b></td>`;
}
const ukDay = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
const ukDate = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const miFmt = n => (Math.round((Number(n) || 0) * 10) / 10).toFixed(1);

function personMilesHtml(o) {
  const home = o.homePostcode || 'home';
  const rows = o.days.map(d => `<tr><td>${diaryEsc(ukDay(d.date))}</td><td>${diaryEsc([home, ...d.sites, home].join(' → '))}${d.error ? `<div class="lb-mi-err">${diaryEsc(d.error)}</div>` : ''}</td><td class="r"><b>${d.miles != null ? miFmt(d.miles) : '—'}</b></td></tr>`).join('');
  return (o.problem ? `<p class="lb-mi-err" style="margin-bottom:8px;">${diaryEsc(o.problem)}</p>` : '') +
    `<table class="lb-mi-table"><thead><tr><th>Day</th><th>Route (home → site → home)</th><th class="r">Miles</th></tr></thead><tbody>${rows || '<tr><td colspan="3">No shifts this week.</td></tr>'}
     <tr class="lb-mi-total"><td colspan="2">Total for the week${o.incomplete ? ' (some days could not be worked out)' : ''}</td><td class="r"><b>${miFmt(o.miles)}</b></td></tr></tbody></table>`;
}
function openPersonMiles(week, uid) {
  const getO = () => milesPerson(week, uid);
  const draw = () => {
    const o = getO(), r = MILES.weeks.get(week);
    const u = allUsers.find(x => String(x.id) === String(uid));
    const name = o ? o.name : (u ? u.full_name : 'Person');
    document.getElementById('modalMilesTitle').textContent = `Miles: ${name}`;
    const body = document.getElementById('modalMilesBody');
    if (!r || MILES.loading.has(week)) { body.innerHTML = '<p>Working out the road miles… the first time for a week can take a minute.</p>'; return; }
    if (r.error) { body.innerHTML = `<p class="lb-mi-err">${diaryEsc(r.error)}</p>`; return; }
    if (!o) { body.innerHTML = '<p>No mileage for this person this week.</p>'; return; }
    body.innerHTML = `<p style="color:var(--text-muted);margin-bottom:8px;">Week of ${diaryEsc(ukDate(r.week.start))} to ${diaryEsc(ukDate(r.week.end))} · ${diaryEsc(o.kind)}${o.homePostcode ? ' · home ' + diaryEsc(o.homePostcode) : ''}</p>${personMilesHtml(o)}
      <div class="lb-mi-actions"><button class="btn btn-primary btn-sm" id="miPrintOne">🖨 Print / save as PDF</button>
      <button class="btn btn-outline btn-sm" id="miHide">${o.hidden ? 'Put back on the mileage list' : 'Remove from the mileage list'}</button></div>`;
    document.getElementById('miPrintOne').onclick = () => milesSheet(`Miles: ${name}`, `<h1>Miles: ${diaryEsc(name)}</h1><p>Week of ${diaryEsc(ukDate(r.week.start))} to ${diaryEsc(ukDate(r.week.end))} · ${diaryEsc(o.kind)}${o.homePostcode ? ' · home ' + diaryEsc(o.homePostcode) : ''}</p>${personMilesHtml(o)}`);
    document.getElementById('miHide').onclick = async () => {
      if (!o.hidden && !confirm(`Remove ${name} from the mileage list? Nothing is deleted; you can put them back from the Mileage report.`)) return;
      try { const idToken = await auth.currentUser.getIdToken(); await firebase.app().functions('europe-west2').httpsCallable('mlHide')({ idToken, uid, name, hidden: !o.hidden }); showGreenToast(o.hidden ? 'Put back on the list' : 'Removed from the list'); closeModal('modalMiles'); loadMiles(week, true); }
      catch (err) { alert(err.message || 'Could not change that.'); }
    };
  };
  MILES.open = draw; openModal('modalMiles'); draw(); loadMiles(week);
}
function openMilesReport() {
  const days = getWeekDays(currentLabourWeekOffset).map(d => formatDateISO(d)), week = days[0];
  const draw = () => {
    const r = MILES.weeks.get(week);
    document.getElementById('modalMilesTitle').textContent = 'Mileage report';
    const body = document.getElementById('modalMilesBody');
    if (!r || MILES.loading.has(week)) { body.innerHTML = '<p>Working out the road miles… the first time for a week can take a minute.</p>'; return; }
    if (r.error) { body.innerHTML = `<p class="lb-mi-err">${diaryEsc(r.error)}</p>`; return; }
    const people = r.people.filter(o => !o.hidden), removed = r.people.filter(o => o.hidden);
    const dates = r.week ? Array.from({ length: 7 }, (_, i) => { const d = new Date(r.week.start + 'T12:00:00'); d.setDate(d.getDate() + i); return d.toISOString().slice(0, 10); }) : days;
    const used = dates.filter(dt => people.some(o => o.days.some(d => d.date === dt)));
    const cell = (o, dt) => { const d = o.days.find(x => x.date === dt); return d ? (d.miles != null ? miFmt(d.miles) : '⚠') : ''; };
    const table = `<table class="lb-mi-table"><thead><tr><th>Name</th><th>Type</th>${used.map(dt => `<th class="r">${diaryEsc(new Date(dt + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' }))}</th>`).join('')}<th class="r">Total</th></tr></thead><tbody>
      ${people.map(o => `<tr><td>${diaryEsc(o.name)}${o.problem ? `<div class="lb-mi-err">${diaryEsc(o.problem)}</div>` : ''}</td><td>${diaryEsc(o.kind)}</td>${used.map(dt => `<td class="r">${cell(o, dt)}</td>`).join('')}<td class="r"><b>${o.problem ? '—' : miFmt(o.miles) + (o.incomplete ? ' ⚠' : '')}</b></td></tr>`).join('')}
      <tr class="lb-mi-total"><td colspan="${2 + used.length}">Direct staff</td><td class="r"><b>${miFmt(r.totals.staff)}</b></td></tr>
      <tr class="lb-mi-total"><td colspan="${2 + used.length}">Subcontractors</td><td class="r"><b>${miFmt(r.totals.subs)}</b></td></tr>
      <tr class="lb-mi-total"><td colspan="${2 + used.length}">All</td><td class="r"><b>${miFmt(r.totals.all)}</b></td></tr></tbody></table>`;
    const head = `Mileage report: week of ${ukDate(r.week.start)} to ${ukDate(r.week.end)}`;
    body.innerHTML = `<p style="color:var(--text-muted);margin-bottom:8px;">${diaryEsc(head)}. Road miles from home to site and back, in the order of the day.</p><div style="overflow-x:auto;">${table}</div>
      <div class="lb-mi-actions"><button class="btn btn-primary btn-sm" id="miPrintAll">🖨 Print / save as PDF</button><button class="btn btn-outline btn-sm" id="miCsv">⬇ Download CSV</button><button class="btn btn-outline btn-sm" id="miRecalc">↻ Recalculate</button></div>
      ${removed.length ? `<p style="margin-top:12px;font-size:0.85rem;color:var(--text-muted);">Removed from the list: ${removed.map(o => `${diaryEsc(o.name)} <a href="#" class="mi-restore" data-uid="${diaryEsc(o.uid)}" data-name="${diaryEsc(o.name)}">put back</a>`).join(', ')}</p>` : ''}`;
    document.getElementById('miPrintAll').onclick = () => milesSheet(head, `<h1>GVD Contracts Limited: ${diaryEsc(head)}</h1><p>Confidential. Road miles from each person's home postcode to their shifts' sites and back.</p>${table}${people.filter(o => o.days.length).map(o => `<h2>${diaryEsc(o.name)}</h2>${personMilesHtml(o)}`).join('')}`);
    document.getElementById('miCsv').onclick = () => {
      const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
      const rows = [['Name', 'Type', 'Home postcode', ...used.map(ukDate), 'Total miles'], ...people.map(o => [o.name, o.kind, o.homePostcode, ...used.map(dt => cell(o, dt).replace('⚠', 'n/a')), o.problem ? '' : miFmt(o.miles)]), [], ['Direct staff', '', '', ...used.map(() => ''), miFmt(r.totals.staff)], ['Subcontractors', '', '', ...used.map(() => ''), miFmt(r.totals.subs)], ['All', '', '', ...used.map(() => ''), miFmt(r.totals.all)]];
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + rows.map(x => x.map(q).join(',')).join('\n')], { type: 'text/csv' })); a.download = `gvd-mileage-${r.week.start}.csv`; document.body.appendChild(a); a.click(); a.remove();
    };
    document.getElementById('miRecalc').onclick = () => loadMiles(week, true);
    body.querySelectorAll('.mi-restore').forEach(a => a.addEventListener('click', async ev => {
      ev.preventDefault();
      try { const idToken = await auth.currentUser.getIdToken(); await firebase.app().functions('europe-west2').httpsCallable('mlHide')({ idToken, uid: a.dataset.uid, name: a.dataset.name, hidden: false }); loadMiles(week, true); } catch (err) { alert(err.message || 'Could not change that.'); }
    }));
  };
  MILES.open = draw; openModal('modalMiles'); draw(); loadMiles(week);
}
function milesSheet(title, bodyHtml) {
  const w = window.open('', '_blank');
  if (!w) { alert('Allow pop-ups to print.'); return; }
  w.document.write(`<!doctype html><meta charset="utf-8"><title>${diaryEsc(title)}</title><style>
    body{font:13px/1.45 -apple-system,Segoe UI,Arial,sans-serif;color:#111;margin:24px}h1{font-size:19px;margin:0 0 4px}h2{font-size:14px;margin:18px 0 6px}
    table{width:100%;border-collapse:collapse;margin:8px 0}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f1f4f1;font-size:12px}.r{text-align:right}
    .lb-mi-total td{font-weight:700;background:#f7f9f7}.lb-mi-err{color:#b42318;font-size:12px}@media print{body{margin:10mm}}</style>${bodyHtml}<script>setTimeout(()=>print(),300)<\/script>`);
  w.document.close();
}
document.addEventListener('click', (ev) => {
  const c = ev.target.closest('.lb-miles');
  if (c && c.dataset.milesUid) openPersonMiles(c.dataset.milesWeek, c.dataset.milesUid);
});

// -------------------------------------------------------------------
// ADMIN SETTINGS & USER MANAGEMENT
// -------------------------------------------------------------------
function updatePendingUsersBadge() {
  const pendingCount = allUsers.filter(u => u.status === 'Pending').length;
  const badgeEl = document.getElementById('pendingBadge');
  if (badgeEl) {
    if (pendingCount > 0) {
      badgeEl.textContent = pendingCount;
      badgeEl.style.display = 'inline-block';
    } else {
      badgeEl.style.display = 'none';
    }
  }
}

function renderAdminSettingsView() {
  loadPushUserIds();
  updatePendingUsersBadge();
  document.getElementById('settingsAppNameInput').value = appSettings.app_name || 'GVD LIVE';
  fillCompanyForm();
  const includeInput = document.getElementById('settingsIncludeManagementInput');
  if (includeInput) {
    includeInput.checked = appSettings.include_management_in_planning === true;
  }

  // Populate Default Customer QR Admin Contacts checklist
  const activeAdmins = allUsers.filter(u => isManagementUser(u) && (!u.status || u.status.toLowerCase() === 'active'));
  const defaultChecklist = document.getElementById('defaultAdminContactsChecklist');
  if (defaultChecklist) {
    let selectedDefaults = [];
    if (Array.isArray(appSettings.default_customer_contacts)) {
      selectedDefaults = appSettings.default_customer_contacts.map(String);
    } else {
      selectedDefaults = activeAdmins.map(a => String(a.id));
    }
    defaultChecklist.innerHTML = activeAdmins.map(admin => {
      const title = admin.job_title || (admin.email === 'phil@gvdcontracts.com' ? 'Managing Director' : admin.role);
      const isChecked = selectedDefaults.map(String).includes(String(admin.id));
      return `
        <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 0.9rem;">
          <input type="checkbox" class="default-admin-chk" value="${admin.id}" ${isChecked ? 'checked' : ''}>
          <strong>${admin.full_name}</strong> (${title}) — ${admin.phone || admin.email}
        </label>
      `;
    }).join('');

    defaultChecklist.querySelectorAll('.default-admin-chk').forEach(chk => {
      chk.addEventListener('change', async () => {
        const selectedIds = Array.from(defaultChecklist.querySelectorAll('.default-admin-chk:checked')).map(c => c.value);
        appSettings.default_customer_contacts = selectedIds;
        if (db) await db.collection('settings').doc('app').set(appSettings);
        saveLocalStorageData();
        showGreenToast('Updated default Customer QR admin contacts');
      });
    });
  }

  const chipsEl = document.getElementById('adminUserChips');
  const pendingCount = allUsers.filter(u => u.status === 'Pending').length;
  chipsEl.innerHTML = `<p style="color: var(--text-muted); margin-bottom: 10px;">User accounts are now managed in <b>GVD Onboarding → Accounts</b>: approving new sign-ups, roles, pay, planner colours and passwords. People still register here in GVD Live as normal.</p>
    ${pendingCount ? `<p style="color: var(--warning); font-weight: 700; margin-bottom: 10px;">⏳ ${pendingCount} ${pendingCount === 1 ? 'person is' : 'people are'} waiting for approval.</p>` : ''}
    <a class="btn btn-primary" id="btnOpenAccounts" href="https://gvd-hub.web.app/#onboarding" style="text-decoration: none; display: block; text-align: center;">Open Accounts in Onboarding</a>`;
  document.getElementById('btnOpenAccounts').addEventListener('click', (e) => {
    // inside the Hub, ask it to switch to Onboarding's Accounts page; on its own, follow the link
    if (window.parent !== window) { e.preventDefault(); window.parent.postMessage({ type: 'gvd-open-app', app: 'onboarding', hash: '#/accounts' }, 'https://gvd-hub.web.app'); }
  });

  renderAdminUserPushMonitor();
}

async function renderAdminUserPushMonitor() {
  const container = document.getElementById('adminUserPushMonitorBody');
  if (!container) return;
  if (allUsers.length === 0) {
    container.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-muted); padding: 16px;">No users found in database.</td></tr>`;
    return;
  }

  container.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-muted); padding: 16px;">⏳ Querying registered push devices in Firestore...</td></tr>`;

  let html = '';
  for (const user of allUsers) {
    let subDocs = [];
    if (db) {
      try {
        const snap = await db.collection('users').doc(String(user.id)).collection('subscriptions').get();
        subDocs = snap.docs.map(d => d.data());
      } catch (e) {}
    }

    const deviceCount = subDocs.length;
    let deviceBadgeHtml = '';
    let lastActiveStr = 'Never Subscribed';

    if (deviceCount > 0) {
      const deviceTypes = subDocs.map(s => {
        const isApple = s.endpoint && s.endpoint.includes('apple');
        return isApple ? '📱 iPhone (APNs)' : '💻 Web/Android (FCM)';
      }).join(', ');

      const latestTime = subDocs.map(s => s.updated_at || s.created_at).filter(Boolean).sort().pop();
      if (latestTime) lastActiveStr = formatUKDateTime(latestTime);

      deviceBadgeHtml = `<span style="background: rgba(16, 185, 129, 0.15); color: #10b981; border: 1px solid rgba(16, 185, 129, 0.3); padding: 4px 10px; border-radius: 6px; font-weight: 700; font-size: 0.8rem;">✅ ${deviceCount} Device(s) (${deviceTypes})</span>`;
    } else {
      deviceBadgeHtml = `<span style="background: rgba(245, 158, 11, 0.15); color: #f59e0b; border: 1px solid rgba(245, 158, 11, 0.3); padding: 4px 10px; border-radius: 6px; font-weight: 600; font-size: 0.8rem;">⚠️ No Devices Registered</span>`;
    }

    html += `
      <tr>
        <td style="padding: 12px 14px; border-bottom: 1px solid var(--border-color);">
          <strong style="font-size: 0.92rem;">${user.full_name}</strong>
          <span style="font-size: 0.75rem; color: var(--text-muted); display: block;">${user.email} • <strong>${user.role}</strong></span>
        </td>
        <td style="padding: 12px 14px; border-bottom: 1px solid var(--border-color);">${deviceBadgeHtml}</td>
        <td style="padding: 12px 14px; border-bottom: 1px solid var(--border-color); font-size: 0.82rem; color: var(--text-muted);">${lastActiveStr}</td>
        <td style="padding: 12px 14px; border-bottom: 1px solid var(--border-color);">
          <button class="btn btn-primary btn-sm send-user-test-push-btn" data-user-id="${user.id}" data-user-name="${user.full_name}" style="font-size: 0.78rem; padding: 5px 12px;">
            ⚡ Send Test Push to ${user.full_name.split(' ')[0]}
          </button>
        </td>
      </tr>
    `;
  }

  container.innerHTML = html;

  container.querySelectorAll('.send-user-test-push-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const uId = btn.dataset.userId;
      const uName = btn.dataset.userName;
      btn.disabled = true;
      btn.textContent = '⏳ Dispatching Push...';
      
      const res = await dispatchServerPush({
        logId: 'log_' + Date.now(),
        targetUserId: String(uId),
        title: '🔔 Priority Test Push from Management',
        body: `Direct server test notification sent by Admin to ${uName}'s mobile phone.`,
        url: '/'
      });

      if (res.success) {
        showGreenToast(`✅ Test Push Delivered to ${uName}'s phone (${res.acceptedCount} device(s))`);
      } else {
        alert(`❌ Push Delivery Failed for ${uName}: ${res.error}`);
      }
      renderAdminUserPushMonitor();
    });
  });
}

// -------------------------------------------------------------------
// PUBLIC CUSTOMER SCHEDULE VIEW (NO ACCOUNT REQUIRED)
// -------------------------------------------------------------------
let custData = null;
let custPollTimer = null;

async function loadCustomerPublicView(token) {
  if (!token) return;
  currentCustomerToken = token;
  document.getElementById('appHeader').style.display = 'none';
  document.querySelectorAll('.app-view, .auth-wrapper').forEach(el => el.style.display = 'none');

  const customerView = document.getElementById('view-customer-public');
  customerView.style.display = 'block';
  if (!custData) customerView.innerHTML = `<div style="text-align: center; margin-top: 60px; color: #64748b; font-size: 1.1rem;">⏳ Loading live project schedule...</div>`;

  try {
    custData = await callFn('customerView', { token });
  } catch (err) {
    if (!custData) {
      customerView.innerHTML = `<div class="alert-box alert-error" style="text-align: center; margin-top: 40px;">${err.code === 'not-found' ? 'Invalid or expired customer schedule link.' : 'Sorry, the schedule could not be loaded. Please try again shortly.'}</div>`;
    }
    return;
  }
  if (!custPollTimer) custPollTimer = setInterval(() => { if (!document.hidden) loadCustomerPublicView(currentCustomerToken); }, 60000);
  const site = custData.site;
  appSettings = { ...appSettings, ...custData.settings };

  // Restore public view HTML structure if it was replaced by loading placeholder
  if (!document.getElementById('custPubAppName')) {
    customerView.innerHTML = `
      <div class="customer-print-preview" style="box-shadow: var(--shadow-lg);">
        <div class="print-header">
          <div>
            <img id="custPubLogoImg" src="/gvd-logo.png" alt="Company Logo" style="max-height: 44px; max-width: 160px; object-fit: contain; display: block; margin-bottom: 6px;">
            <div class="print-app-title" id="custPubAppName">Works Planner</div>
            <div style="font-size: 0.85rem; color: #64748b;">Live Schedule Portal</div>
          </div>
          <div class="print-site-badge" id="custPubSiteId">Site #1</div>
        </div>
        <div style="margin-bottom: 20px;">
          <h2 style="font-size: 1.4rem; font-weight: 700;" id="custPubAddress">Property Address</h2>
          <span class="site-type-badge" id="custPubTypeBadge">Concrete</span>
        </div>
        <h4 style="margin-bottom: 12px; color: #334155; font-size: 0.95rem; text-transform: uppercase;">Live Works Schedule</h4>
        <div class="card-grid" id="custPubShiftsContainer"></div>
      </div>
    `;
  }

  if (appSettings.logo_url) {
    const pubLogo = document.getElementById('custPubLogoImg');
    if (pubLogo) pubLogo.src = appSettings.logo_url;
  }

  document.getElementById('custPubAppName').textContent = appSettings.app_name || 'GVD LIVE';
  document.getElementById('custPubSiteId').textContent = formatSiteId(site.id);
  document.getElementById('custPubAddress').textContent = site.address;
  document.getElementById('custPubTypeBadge').textContent = site.construction_type || '';
  document.getElementById('custPubTypeBadge').className = `site-type-badge ${(site.construction_type || '').toLowerCase()}`;
  document.getElementById('custPubTypeBadge').style.display = site.construction_type ? '' : 'none';

  renderCustomerSchedule(site);

  renderCustomerFeedbackForm(site);
}


let custScheduleTab = 'current';

/** The customer's schedule: today and future days on the main tab; days that have passed move to "Completed" */
function renderCustomerSchedule(site) {
  const container = document.getElementById('custPubShiftsContainer');
  if (!container) return;
  const todayKey = diaryDateKey(new Date());
  const rank = { am: 0, all_day: 1, pm: 2 };
  const siteShifts = (custData && custData.shifts) || [];
  const byDate = (a, b) => (a.shift_date || '').localeCompare(b.shift_date || '') || (rank[a.shift_period] ?? 1) - (rank[b.shift_period] ?? 1);
  const current = siteShifts.filter(s => (s.shift_date || '') >= todayKey).sort(byDate);
  const completed = siteShifts.filter(s => (s.shift_date || '') < todayKey).sort((a, b) => byDate(b, a));

  let tabs = document.getElementById('custPubTabs');
  if (!tabs) {
    tabs = document.createElement('div');
    tabs.id = 'custPubTabs';
    tabs.className = 'cust-tabs';
    container.parentNode.insertBefore(tabs, container);
    tabs.addEventListener('click', e => {
      const b = e.target.closest('[data-cust-tab]');
      if (!b) return;
      custScheduleTab = b.dataset.custTab;
      if (custData) renderCustomerSchedule(custData.site);
    });
  }
  tabs.innerHTML = `
    <button type="button" class="cust-tab ${custScheduleTab === 'current' ? 'active' : ''}" data-cust-tab="current">Current &amp; upcoming (${current.length})</button>
    <button type="button" class="cust-tab ${custScheduleTab === 'completed' ? 'active' : ''}" data-cust-tab="completed">Completed (${completed.length})</button>`;

  const list = custScheduleTab === 'completed' ? completed : current;
  if (list.length === 0) {
    container.innerHTML = `<p style="color: #64748b; padding: 20px;">${custScheduleTab === 'completed' ? 'No completed works yet.' : (siteShifts.length === 0 ? 'No current works scheduled for this property.' : 'No more works are currently scheduled.')}</p>`;
    return;
  }
  const done = custScheduleTab === 'completed';
  container.innerHTML = list.map(s => {
    const periodBadge = s.shift_period === 'am' ? 'AM' : (s.shift_period === 'pm' ? 'PM' : 'All Day');
    const dim = done ? 'opacity: 0.8;' : '';
    if (s.is_drying_day) {
      return `<div class="site-card" style="background-color: #f8fafc; border-color: #e2e8f0; color: #0f172a; ${dim}"><strong style="color: ${done ? '#15803d' : '#2563eb'}; font-size: 1rem;">${done ? '✅' : '📅'} ${formatUKDate(s.shift_date)}</strong><div style="margin-top: 6px; font-weight: 600;">${blockLabel(s)}</div></div>`;
    }
    return `
      <div class="site-card" style="background-color: #f8fafc; border-color: #e2e8f0; color: #0f172a; ${dim}">
        <strong style="color: ${done ? '#15803d' : '#2563eb'}; font-size: 1rem;">${done ? '✅' : '📅'} ${formatUKDate(s.shift_date)} (${periodBadge})</strong>
        <div style="margin-top: 6px; font-weight: 600;">Operative: ${s.operative_name ? diaryEsc(s.operative_name) : 'Operative'}</div>
        <div style="margin-top: 4px; color: #475569;">Task: ${diaryEsc(s.task)}</div>
      </div>
    `;
  }).join('');
}

// -------------------------------------------------------------------
// CUSTOMER INVOICES (Admin or higher). A letterheaded PDF invoice for the project total (the job value on the Finance tab).
// Every invoice is saved in `customer_invoices` so it can be downloaded again and numbers never repeat.
// -------------------------------------------------------------------
let customerInvoices = [];

const ciPence = v => Math.round((parseFloat(v) || 0) * 100);
const ciMoney = pence => money((pence || 0) / 100);

function ciCompany() {
  const c = (appSettings && appSettings.company) || {};
  const terms = parseInt(c.terms_days);
  return {
    name: c.name || 'GVD Contracts Ltd', address: c.address || '', phone: c.phone || '', email: c.email || '', web: c.web || '',
    reg_no: c.reg_no || '', vat_no: c.vat_no || '', bank_name: c.bank_name || '', account_name: c.account_name || '',
    sort_code: c.sort_code || '', account_no: c.account_no || '', terms_days: isNaN(terms) ? 30 : terms,
    next_invoice_no: c.next_invoice_no || '', note: c.note || ''
  };
}

function fillCompanyForm() {
  const c = ciCompany();
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : v; };
  set('coName', (appSettings.company || {}).name || ''); set('coAddress', c.address); set('coPhone', c.phone); set('coEmail', c.email);
  set('coWeb', c.web); set('coRegNo', c.reg_no); set('coVatNo', c.vat_no); set('coBankName', c.bank_name); set('coAccName', c.account_name);
  set('coSortCode', c.sort_code); set('coAccNo', c.account_no); set('coTermsDays', (appSettings.company || {}).terms_days ?? ''); set('coNextNo', c.next_invoice_no); set('coNote', c.note);
}

async function handleSaveCompany(e) {
  e.preventDefault();
  if (!isOwnerOrAdminUser(currentUser)) return;
  const v = id => (document.getElementById(id).value || '').trim();
  appSettings.company = {
    name: v('coName'), address: v('coAddress'), phone: v('coPhone'), email: v('coEmail'), web: v('coWeb'), reg_no: v('coRegNo'), vat_no: v('coVatNo'),
    bank_name: v('coBankName'), account_name: v('coAccName'), sort_code: v('coSortCode'), account_no: v('coAccNo'),
    terms_days: v('coTermsDays'), next_invoice_no: v('coNextNo'), note: v('coNote')
  };
  if (db) await db.collection('settings').doc('app').set(appSettings);
  saveLocalStorageData();
  showGreenToast('Company details saved');
}

/** Working in whole pence so the figures always add up exactly */
function ciCalc(netPence, mode, rate, cis) {
  const vat = mode === 'standard' ? Math.round(netPence * (parseFloat(rate) || 0) / 100) : 0;
  const total = netPence + vat;
  // CIS is deducted from the labour part of the net only (never materials, never VAT)
  const materials = cis && cis.on ? Math.min(Math.max(cis.materialsPence || 0, 0), netPence) : 0;
  const cisPence = cis && cis.on ? Math.round((netPence - materials) * (parseFloat(cis.rate) || 0) / 100) : 0;
  return { net: netPence, vat, total, materials, cisPence, payable: total - cisPence };
}

function ciCisInput() {
  const on = document.getElementById('ciCis').checked;
  return { on, rate: parseFloat(document.getElementById('ciCisRate').value) || 0, materialsPence: ciPence(document.getElementById('ciMaterials').value) };
}

function ciNextNumber() {
  const nums = customerInvoices.map(i => parseInt(String(i.number).replace(/\D/g, '')) || 0);
  const maxN = nums.length ? Math.max(...nums) : 0;
  const start = parseInt(ciCompany().next_invoice_no) || 1;
  return 'INV-' + String(Math.max(maxN + 1, start)).padStart(4, '0');
}

function ciAddDays(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return diaryDateKey(d);
}

function ciUpdateTotals() {
  const net = parseInt(document.getElementById('ciNet').dataset.pence || '0');
  const mode = document.getElementById('ciVatMode').value;
  const rate = document.getElementById('ciVatRate').value;
  document.getElementById('ciVatRateGroup').style.display = mode === 'standard' ? '' : 'none';
  const cis = ciCisInput();
  document.getElementById('ciCisGroup').style.display = cis.on ? 'grid' : 'none';
  const c = ciCalc(net, mode, rate, cis);
  const row = (l, v, strong) => `<div style="display: flex; justify-content: space-between; ${strong ? 'font-weight: 800; font-size: 1.1rem; border-top: 1px solid var(--border-color); margin-top: 6px; padding-top: 6px;' : ''}"><span>${l}</span><span>${v}</span></div>`;
  document.getElementById('ciTotals').innerHTML =
    row('Subtotal', ciMoney(c.net)) +
    row(mode === 'standard' ? `VAT (${parseFloat(rate) || 0}%)` : mode === 'reverse' ? 'VAT (domestic reverse charge)' : 'VAT', ciMoney(c.vat)) +
    (cis.on ? row('Total', ciMoney(c.total)) + row(`Less CIS deduction (${cis.rate}% of ${ciMoney(c.net - c.materials)} labour)`, '-' + ciMoney(c.cisPence)) + row('Amount payable', ciMoney(c.payable), true)
            : row('Total due', ciMoney(c.total), true));
}

function openCustomerInvoiceModal(siteId) {
  if (!isOwnerOrAdminUser(currentUser)) return;
  const site = allSites.find(x => parseInt(x.id) === parseInt(siteId));
  if (!site) return;
  const f = computeSiteFinance(site);
  if (f.value == null || !(f.value > 0)) { alert('Enter the Job value first. The invoice is for the project total.'); return; }
  const co = ciCompany();
  const today = diaryDateKey(new Date());
  const net = document.getElementById('ciNet');
  // the project total, or what is still to invoice if an invoice has already gone out (e.g. for a later variation)
  const alreadyInvoiced = customerInvoices.filter(i => String(i.site_id) === String(site.id)).reduce((t, i) => t + (i.net_pence || 0) / 100, 0);
  const toInvoice = alreadyInvoiced > 0 && f.value - alreadyInvoiced > 0.004 ? Math.round((f.value - alreadyInvoiced) * 100) / 100 : f.value;
  net.value = money(toInvoice);
  net.dataset.pence = String(ciPence(toInvoice));
  document.getElementById('ciSiteId').value = String(site.id);
  document.getElementById('ciNumber').value = ciNextNumber();
  document.getElementById('ciDate').value = today;
  document.getElementById('ciDue').value = ciAddDays(today, co.terms_days);
  document.getElementById('ciCustomerName').value = '';
  document.getElementById('ciCustomerAddress').value = '';
  document.getElementById('ciCustomerRef').value = '';
  document.getElementById('ciSiteAddress').value = site.address || '';
  const varText = f.variations.filter(v => v.status === 'approved').map(v => `${v.ref || 'Variation'}: ${v.description} (${money(v.amount)})`).join('\n');
  document.getElementById('ciDescription').value = alreadyInvoiced > 0 && toInvoice !== f.value
    ? `Balance of works at ${site.address || 'site'}${varText ? '\nIncluding variations:\n' + varText : ''}`
    : `Works at ${site.address || 'site'}${varText ? '\nIncluding variations:\n' + varText : ''}`;
  document.getElementById('ciVatMode').value = 'standard';
  document.getElementById('ciVatRate').value = '20';
  document.getElementById('ciCis').checked = false;
  document.getElementById('ciCisRate').value = '20';
  document.getElementById('ciMaterials').value = '0';
  document.getElementById('ciNotes').value = co.note || '';
  const warn = [];
  if (!co.address || !co.account_no) warn.push('Add your company address and bank details in Admin Settings (Company & Invoice Details) so they print on the invoice.');
  const already = customerInvoices.filter(i => String(i.site_id) === String(site.id));
  if (already.length) warn.push(`Already invoiced for this job: ${already.map(i => `${i.number} (${ciMoney(i.total_pence)})`).join(', ')}.`);
  const w = document.getElementById('ciCompanyWarn');
  w.innerHTML = warn.map(t => `⚠️ ${diaryEsc(t)}`).join('<br>');
  w.style.display = warn.length ? '' : 'none';
  ciUpdateTotals();
  openModal('modalCustInvoice');
}

async function handleCreateCustomerInvoice(e) {
  e.preventDefault();
  if (!isOwnerOrAdminUser(currentUser) || !db) return;
  const val = id => (document.getElementById(id).value || '').trim();
  const site = allSites.find(x => String(x.id) === val('ciSiteId'));
  if (!site) return;
  const number = val('ciNumber');
  if (customerInvoices.some(i => String(i.number).toLowerCase() === number.toLowerCase())) { alert(`Invoice number ${number} has already been used. Please choose another.`); return; }
  const mode = val('ciVatMode');
  const rate = mode === 'standard' ? (parseFloat(val('ciVatRate')) || 0) : 0;
  const cisIn = ciCisInput();
  const calc = ciCalc(parseInt(document.getElementById('ciNet').dataset.pence || '0'), mode, rate, cisIn);
  const rec = {
    id: 'ci_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    number, site_id: String(site.id), site_ref: formatSiteId(site.id), site_address: site.address || '',
    customer_name: val('ciCustomerName'), customer_address: val('ciCustomerAddress'), customer_ref: val('ciCustomerRef'),
    description: val('ciDescription'), net_pence: calc.net, vat_mode: mode, vat_rate: rate, vat_pence: calc.vat, total_pence: calc.total,
    cis_applied: cisIn.on, cis_rate: cisIn.on ? cisIn.rate : 0, cis_materials_pence: calc.materials, cis_pence: calc.cisPence, payable_pence: calc.payable,
    invoice_date: val('ciDate'), due_date: val('ciDue'), notes: val('ciNotes'),
    company: ciCompany(),
    created_by: currentUser.full_name, created_by_id: String(currentUser.id), created_at: new Date().toISOString()
  };
  const btn = document.getElementById('ciSubmit');
  btn.disabled = true;
  try {
    await db.collection('customer_invoices').doc(rec.id).set(rec);
    closeModal('modalCustInvoice');
    try {
      await ciDownloadPdf(rec);
      showGreenToast(`🧾 Invoice ${rec.number} created`);
    } catch (pdfErr) {
      console.warn('Invoice PDF failed', pdfErr);
      alert(`Invoice ${rec.number} was saved, but the PDF could not be made (${pdfErr.message}). You can download it again from "Invoices raised".`);
    }
  } catch (err) {
    console.warn('Invoice save failed', err);
    alert('Sorry, the invoice could not be saved. Please check your connection and try again.');
  } finally {
    btn.disabled = false;
  }
}

function ciImageSize(dataUrl) {
  return new Promise(resolve => {
    const i = new Image();
    i.onload = () => resolve({ w: i.naturalWidth, h: i.naturalHeight });
    i.onerror = () => resolve(null);
    i.src = dataUrl;
  });
}

async function ciBuildPdf(inv) {
  if (typeof window.jspdf === 'undefined' || typeof window.jspdf.jsPDF === 'undefined') throw new Error('the PDF library is still loading, please try again');
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const navy = [15, 23, 42], grey = [100, 116, 139], line = [203, 213, 225];
  const W = 210, M = 15, R = W - M;
  const co = inv.company || ciCompany();
  const lines = t => String(t || '').split('\n').map(x => x.trim()).filter(Boolean);

  // ---- letterhead ----
  doc.setFillColor(...navy);
  doc.rect(0, 0, W, 5, 'F');
  const logo = await getLogoBase64();
  if (logo) {
    const sz = await ciImageSize(logo);
    const maxW = 62, maxH = 28;
    let w = maxW, h = maxH;
    if (sz && sz.w && sz.h) { const ar = sz.w / sz.h; if (ar > maxW / maxH) { w = maxW; h = maxW / ar; } else { h = maxH; w = maxH * ar; } }
    try { doc.addImage(logo, 'PNG', M, 13, w, h, undefined, 'FAST'); } catch (e) { console.warn('Logo not added to invoice', e); }
  }
  let y = 16;
  doc.setTextColor(...navy);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(13);
  doc.text(co.name || 'GVD Contracts Ltd', R, y, { align: 'right' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...grey);
  const head = [...lines(co.address)];
  if (co.phone) head.push('Tel: ' + co.phone);
  if (co.email) head.push(co.email);
  if (co.web) head.push(co.web);
  head.forEach(t => { y += 4.6; doc.text(t, R, y, { align: 'right' }); });
  const reg = [];
  if (co.reg_no) reg.push('Company No. ' + co.reg_no);
  if (co.vat_no) reg.push('VAT No. ' + co.vat_no);
  if (reg.length) { y += 5.2; doc.setFontSize(8); doc.text(reg.join('   |   '), R, y, { align: 'right' }); }
  const headEnd = Math.max(y, 13 + 28) + 6;
  doc.setDrawColor(...line); doc.setLineWidth(0.4); doc.line(M, headEnd, R, headEnd);

  // ---- title + invoice details ----
  doc.setTextColor(...navy); doc.setFont('helvetica', 'bold'); doc.setFontSize(26);
  doc.text('INVOICE', M, headEnd + 15);
  const meta = [['Invoice no.', inv.number], ['Invoice date', formatUKDate(inv.invoice_date)], ['Due date', formatUKDate(inv.due_date)]];
  if (inv.customer_ref) meta.push(['Your ref', inv.customer_ref]);
  let my = headEnd + 9;
  meta.forEach(([l, v]) => {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...grey);
    doc.text(l, 135, my);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(...navy);
    doc.text(String(v), R, my, { align: 'right' });
    my += 6;
  });

  // ---- bill to / project ----
  let by = Math.max(headEnd + 28, my + 4);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(...grey);
  doc.text('BILL TO', M, by);
  doc.text('PROJECT / SITE', 112, by);
  doc.setFontSize(11); doc.setTextColor(...navy);
  let ly = by + 6;
  doc.text(inv.customer_name || '', M, ly);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(60, 72, 90);
  lines(inv.customer_address).forEach(t => { ly += 5; doc.splitTextToSize(t, 90).forEach((p, i) => { if (i) ly += 5; doc.text(p, M, ly); }); });
  let ry = by + 6;
  doc.splitTextToSize(inv.site_address || '', 83).forEach((p, i) => { if (i) ry += 5; doc.text(p, 112, ry); });
  const blockEnd = Math.max(ly, ry) + 10;

  // ---- line item ----
  doc.autoTable({
    startY: blockEnd,
    head: [['Description', 'Amount']],
    body: [[inv.description || '', ciMoney(inv.net_pence)]],
    theme: 'grid',
    margin: { left: M, right: M },
    headStyles: { fillColor: navy, textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 10, cellPadding: 4 },
    styles: { fontSize: 10, cellPadding: 5, textColor: [30, 41, 59], lineColor: [226, 232, 240], lineWidth: 0.2, overflow: 'linebreak' },
    columnStyles: { 1: { cellWidth: 38, halign: 'right', fontStyle: 'bold' } },
    didParseCell: d => { if (d.section === 'head' && d.column.index === 1) d.cell.styles.halign = 'right'; }
  });

  let ty = doc.lastAutoTable.finalY + 8;
  const ensure = h => { if (ty + h > 272) { doc.addPage(); ty = 20; } };
  ensure(40);
  const vatLabel = inv.vat_mode === 'standard' ? `VAT (${inv.vat_rate}%)` : inv.vat_mode === 'reverse' ? 'VAT (domestic reverse charge)' : 'VAT';
  const trow = (l, v) => { doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(60, 72, 90); doc.text(l, 120, ty); doc.text(v, R, ty, { align: 'right' }); ty += 7; };
  trow('Subtotal', ciMoney(inv.net_pence));
  trow(vatLabel, ciMoney(inv.vat_pence));
  const totalBox = (label, amount) => {
    doc.setFillColor(241, 245, 249);
    doc.roundedRect(116, ty - 5, R - 116, 11, 1.5, 1.5, 'F');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...navy);
    doc.text(label, 120, ty + 2);
    doc.text(amount, R - 3, ty + 2, { align: 'right' });
    ty += 16;
  };
  if (inv.cis_applied) {
    trow('Total', ciMoney(inv.total_pence));
    const labour = (inv.net_pence || 0) - (inv.cis_materials_pence || 0);
    trow(`Less CIS @ ${inv.cis_rate}% of labour`, '-' + ciMoney(inv.cis_pence));
    ty += 1;
    totalBox('Amount payable', ciMoney(inv.payable_pence != null ? inv.payable_pence : inv.total_pence - (inv.cis_pence || 0)));
    doc.setFont('helvetica', 'italic'); doc.setFontSize(9); doc.setTextColor(...grey);
    const cn = doc.splitTextToSize(`CIS: this invoice is subject to the Construction Industry Scheme. Tax of ${inv.cis_rate}% is deducted from the labour element (${ciMoney(labour)}); materials${inv.cis_materials_pence ? ' (' + ciMoney(inv.cis_materials_pence) + ')' : ''} and VAT are not subject to the deduction. The deduction is paid to HMRC on our behalf and a CIS payment and deduction statement should be provided.`, R - M);
    doc.text(cn, M, ty); ty += cn.length * 4.5 + 4;
  } else {
    totalBox('Total due', ciMoney(inv.total_pence));
  }
  if (inv.vat_mode === 'reverse') {
    doc.setFont('helvetica', 'italic'); doc.setFontSize(9); doc.setTextColor(...grey);
    const t = doc.splitTextToSize('Domestic reverse charge: the customer is required to account to HMRC for the VAT due on this supply.', R - M);
    doc.text(t, M, ty); ty += t.length * 4.5 + 4;
  }

  // ---- payment details ----
  const pay = [];
  if (co.bank_name) pay.push(['Bank', co.bank_name]);
  if (co.account_name) pay.push(['Account name', co.account_name]);
  if (co.sort_code) pay.push(['Sort code', co.sort_code]);
  if (co.account_no) pay.push(['Account number', co.account_no]);
  pay.push(['Payment reference', inv.number]);
  ensure(12 + pay.length * 6);
  doc.setDrawColor(...line); doc.setLineWidth(0.3);
  const boxH = 12 + pay.length * 6;
  doc.roundedRect(M, ty, R - M, boxH, 2, 2, 'S');
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(...grey);
  doc.text('PAYMENT DETAILS', M + 4, ty + 6);
  let py = ty + 12;
  pay.forEach(([l, v]) => {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...grey); doc.text(l, M + 4, py);
    doc.setFont('helvetica', 'bold'); doc.setTextColor(...navy); doc.text(String(v), M + 46, py);
    py += 6;
  });
  ty += boxH + 8;

  // ---- terms + notes ----
  const days = Math.max(0, Math.round((new Date(inv.due_date) - new Date(inv.invoice_date)) / 86400000));
  const terms = [`Payment terms: ${days} day${days === 1 ? '' : 's'} from the date of invoice. Payment due by ${formatUKDate(inv.due_date)}.`];
  if (inv.notes) terms.push(inv.notes);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(60, 72, 90);
  terms.forEach(t => {
    const wrapped = doc.splitTextToSize(t, R - M);
    ensure(wrapped.length * 4.5 + 3);
    doc.text(wrapped, M, ty);
    ty += wrapped.length * 4.5 + 3;
  });

  // ---- footer on every page ----
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setDrawColor(...line); doc.setLineWidth(0.3); doc.line(M, 284, R, 284);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...grey);
    doc.text([co.name, ...reg].filter(Boolean).join('  |  '), W / 2, 289, { align: 'center' });
    if (pages > 1) doc.text(`Page ${p} of ${pages}`, R, 289, { align: 'right' });
  }
  return doc;
}

async function ciDownloadPdf(inv) {
  const doc = await ciBuildPdf(inv);
  const safe = String(inv.site_address || 'job').replace(/[^A-Za-z0-9 ]+/g, '').trim().slice(0, 40);
  doc.save(`Invoice ${inv.number} - ${safe}.pdf`);
}

function setupCustomerInvoiceListeners() {
  const form = document.getElementById('custInvoiceForm');
  if (!form) return;
  form.addEventListener('submit', handleCreateCustomerInvoice);
  document.getElementById('ciVatMode').addEventListener('change', ciUpdateTotals);
  document.getElementById('ciVatRate').addEventListener('input', ciUpdateTotals);
  ['ciCis', 'ciCisRate'].forEach(id => document.getElementById(id).addEventListener('change', ciUpdateTotals));
  document.getElementById('ciMaterials').addEventListener('input', ciUpdateTotals);
  document.getElementById('ciDate').addEventListener('change', e => {
    if (e.target.value) document.getElementById('ciDue').value = ciAddDays(e.target.value, ciCompany().terms_days);
  });
  const co = document.getElementById('settingsCompanyForm');
  if (co) co.addEventListener('submit', handleSaveCompany);
}

// -------------------------------------------------------------------
// CUSTOMER FEEDBACK
// Customers leave feedback from the QR code page (no login). Every registered user can read it in the Feedback page;
// only Owners / Admins / Managers can remove comments (a copy is kept in feedback_removed).
// -------------------------------------------------------------------
let allFeedback = [];
let feedbackUnsub = null;
let fbFilter = 'all';
let fbPageOpenedAt = Date.now();

const FB_LABELS = { 1: 'Poor', 2: 'Not great', 3: 'Okay', 4: 'Good', 5: 'Excellent' };
const fbSentiment = r => (r >= 4 ? 'pos' : r === 3 ? 'neu' : 'neg');
const fbStars = r => `<span class="fb-stars" aria-label="${r} out of 5 stars">${'★'.repeat(r)}<span class="off">${'★'.repeat(5 - r)}</span></span>`;
const fbDate = iso => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '');

function startFeedbackSync() {
  if (feedbackUnsub || !db || !currentUser) return;
  feedbackUnsub = listenWithRetry('feedback', onErr => db.collection('feedback').onSnapshot(snapshot => {
    allFeedback = snapshot.docs.map(d => ({ ...d.data(), id: d.id }))
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    const v = document.getElementById('view-feedback');
    if (v && v.style.display !== 'none') renderFeedbackView();
  }, onErr));
}

function stopFeedbackSync() {
  if (feedbackUnsub) feedbackUnsub();
  feedbackUnsub = null;
  allFeedback = [];
}

/** The customer's form, shown under the live schedule on the QR code page */
function renderCustomerFeedbackForm(site) {
  const host = document.querySelector('#view-customer-public .customer-print-preview');
  if (!host || document.getElementById('custFeedbackCard')) return; // already there: never redraw while they are typing
  const card = document.createElement('div');
  card.id = 'custFeedbackCard';
  card.className = 'fb-public-card';
  host.appendChild(card);
  fbPageOpenedAt = Date.now();
  drawCustomerFeedbackForm(site, card);
  if (new URLSearchParams(window.location.search).get('feedback')) card.scrollIntoView({ behavior: 'smooth' });
}

function drawCustomerFeedbackForm(site, card) {
  card.innerHTML = `
    <div class="fb-public-title">How did we do?</div>
    <p class="fb-public-sub">We would love to hear about your experience with us at <strong>${diaryEsc(site.address)}</strong>. Your feedback helps us recognise great work and keep improving.</p>
    <div class="fb-stars-input" role="radiogroup" aria-label="Your rating">
      ${[1, 2, 3, 4, 5].map(n => `<button type="button" class="fb-star-btn" data-star="${n}" role="radio" aria-checked="false" aria-label="${n} star${n > 1 ? 's' : ''}">★</button>`).join('')}
    </div>
    <div class="fb-rating-label" id="fbRatingLabel">Tap a star to rate us</div>
    <div class="fb-grid">
      <label class="fb-field">Your name *<input type="text" id="fbName" maxlength="80" autocomplete="name"></label>
      <label class="fb-field">Property address *<input type="text" id="fbAddress" maxlength="200" autocomplete="street-address" value="${diaryEsc(site.address)}"></label>
      <label class="fb-field">Email (optional, for our thank you)<input type="email" id="fbEmail" maxlength="120" autocomplete="email"></label>
      <label class="fb-field">Phone (optional)<input type="tel" id="fbPhone" maxlength="30" autocomplete="tel"></label>
      <label class="fb-field wide">Your feedback *<textarea id="fbComment" rows="5" maxlength="2000" placeholder="Tell us what went well, or what we could do better..."></textarea></label>
    </div>
    <label class="fb-consent"><input type="checkbox" id="fbConsent"> <span>I am happy for my name, address and comments to be recorded with this feedback and shared with the GVD team.</span></label>
    <label class="fb-consent"><input type="checkbox" id="fbPublicity"> <span>You may also share my rating and comment (never my name, address or contact details) in GVD Contracts publicity, such as social media. (Optional)</span></label>
    <input type="text" id="fbWebsite" class="fb-hp" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="fb-error" id="fbError" role="alert"></div>
    <button type="button" class="fb-submit" id="fbSubmit">Send feedback</button>`;

  let rating = 0;
  const label = card.querySelector('#fbRatingLabel');
  const paint = n => card.querySelectorAll('.fb-star-btn').forEach(b => {
    const on = parseInt(b.dataset.star) <= n;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(parseInt(b.dataset.star) === rating));
  });
  card.querySelectorAll('.fb-star-btn').forEach(b => {
    b.addEventListener('click', () => { rating = parseInt(b.dataset.star); paint(rating); label.textContent = `${rating} star${rating > 1 ? 's' : ''} - ${FB_LABELS[rating]}`; });
    b.addEventListener('mouseenter', () => paint(parseInt(b.dataset.star)));
    b.addEventListener('mouseleave', () => paint(rating));
  });

  card.querySelector('#fbSubmit').addEventListener('click', async () => {
    const val = id => (card.querySelector('#' + id).value || '').trim();
    const err = card.querySelector('#fbError');
    const fail = m => { err.textContent = m; };
    fail('');
    if (card.querySelector('#fbWebsite').value) return; // spam trap: real people never see this box
    if (!rating) return fail('Please tap a star to rate us.');
    if (!val('fbName')) return fail('Please enter your name.');
    if (!val('fbAddress')) return fail('Please enter the property address.');
    if (val('fbComment').length < 5) return fail('Please tell us a little about your experience.');
    if (val('fbEmail') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val('fbEmail'))) return fail('That email address does not look right.');
    if (!card.querySelector('#fbConsent').checked) return fail('Please tick the box to confirm you are happy for us to record your feedback.');
    if (Date.now() - fbPageOpenedAt < 4000) return fail('Please take a moment to check your answers, then press Send again.');
    const last = parseInt(localStorage.getItem('gvd_fb_last') || '0');
    if (Date.now() - last < 30000) return fail('Your feedback has just been sent. Thank you!');

    const btn = card.querySelector('#fbSubmit');
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      await callFn('customerFeedback', {
        token: currentCustomerToken,
        rating,
        comment: val('fbComment').slice(0, 2000),
        customer_name: val('fbName').slice(0, 80),
        customer_address: val('fbAddress').slice(0, 200),
        customer_email: val('fbEmail').slice(0, 120),
        customer_phone: val('fbPhone').slice(0, 30),
        consent: true,
        publicity_ok: card.querySelector('#fbPublicity').checked
      });
      localStorage.setItem('gvd_fb_last', String(Date.now()));
      card.innerHTML = `
        <div class="fb-thanks">
          <div class="fb-thanks-tick">✓</div>
          <div class="fb-public-title">Thank you, ${diaryEsc(val('fbName') || 'again')}!</div>
          <p class="fb-public-sub">Your feedback has been sent to the team. We really appreciate you taking the time.</p>
        </div>`;
    } catch (e) {
      console.warn('Feedback failed', e);
      btn.disabled = false;
      btn.textContent = 'Send feedback';
      fail('Sorry, that did not send. Please check your connection and try again.');
    }
  });
}

/** Everything the in-app Feedback page needs, wired once */
function setupFeedbackListeners() {
  const view = document.getElementById('view-feedback');
  if (!view) return;
  view.addEventListener('click', e => {
    const chip = e.target.closest('[data-fb-filter]');
    if (chip) { fbFilter = chip.dataset.fbFilter; renderFeedbackView(); return; }
    const del = e.target.closest('[data-fb-delete]');
    if (del) deleteFeedback(del.dataset.fbDelete);
  });
  document.getElementById('fbShareBtn').addEventListener('click', shareFeedback);
  document.getElementById('fbSearch').addEventListener('input', renderFeedbackList);
  document.getElementById('fbSite').addEventListener('change', renderFeedbackList);
}

function fbFiltered() {
  const site = (document.getElementById('fbSite') || {}).value || '';
  const q = ((document.getElementById('fbSearch') || {}).value || '').trim().toLowerCase();
  return allFeedback.filter(f =>
    (fbFilter === 'all' || fbSentiment(f.rating) === fbFilter) &&
    (!site || String(f.site_id) === site) &&
    (!q || [f.customer_name, f.customer_address, f.site_address, f.comment].some(t => String(t || '').toLowerCase().includes(q))));
}

function renderFeedbackView() {
  if (!currentUser) return;
  const total = allFeedback.length;
  const avg = total ? allFeedback.reduce((t, f) => t + (f.rating || 0), 0) / total : 0;
  const count = n => allFeedback.filter(f => f.rating === n).length;
  const pos = allFeedback.filter(f => f.rating >= 4).length;

  document.getElementById('fbSummary').innerHTML = total === 0 ? '' : `
    <div class="fb-summary-card">
      <div class="fb-score">
        <div class="fb-score-num">${avg.toFixed(1)}</div>
        ${fbStars(Math.round(avg))}
        <div class="fb-score-sub">${total} review${total === 1 ? '' : 's'} · ${Math.round((pos / total) * 100)}% positive</div>
      </div>
      <div class="fb-bars">
        ${[5, 4, 3, 2, 1].map(n => `<div class="fb-bar-row"><span>${n} ★</span><div class="fb-bar-track"><div class="fb-bar-fill" style="width: ${(count(n) / total) * 100}%;"></div></div><span>${count(n)}</span></div>`).join('')}
      </div>
    </div>`;

  const chips = [['all', `All (${total})`], ['pos', `Positive (${pos})`], ['neu', `Okay (${count(3)})`], ['neg', `Negative (${count(1) + count(2)})`]];
  document.getElementById('fbChips').innerHTML = chips.map(([k, l]) => `<button type="button" class="fb-chip ${fbFilter === k ? 'active' : ''}" data-fb-filter="${k}">${l}</button>`).join('');

  const siteSel = document.getElementById('fbSite');
  const keep = siteSel.value;
  const sites = {};
  allFeedback.forEach(f => { sites[f.site_id] = f.site_address || f.site_ref || f.site_id; });
  siteSel.innerHTML = `<option value="">All properties</option>` + Object.keys(sites).map(id => `<option value="${diaryEsc(id)}">${diaryEsc(sites[id])}</option>`).join('');
  siteSel.value = Object.keys(sites).includes(keep) ? keep : '';

  renderFeedbackList();
}

function renderFeedbackList() {
  const host = document.getElementById('fbList');
  if (!host) return;
  const mgmt = isManagementUser(currentUser);
  const list = fbFiltered();
  if (list.length === 0) {
    host.innerHTML = `<div class="fb-empty">${allFeedback.length === 0 ? 'No feedback yet. When a customer scans the QR code and leaves a review it will appear here.' : 'No feedback matches those filters.'}</div>`;
    return;
  }
  host.innerHTML = list.map(f => {
    const kind = fbSentiment(f.rating);
    const tag = { pos: 'Positive', neu: 'Okay', neg: 'Negative' }[kind];
    const contact = mgmt ? [
      f.customer_email ? `<a href="mailto:${diaryEsc(f.customer_email)}">${diaryEsc(f.customer_email)}</a>` : '',
      f.customer_phone ? `<a href="tel:${diaryEsc(f.customer_phone)}">${diaryEsc(f.customer_phone)}</a>` : ''
    ].filter(Boolean).join(' · ') : '';
    return `
      <div class="fb-card ${kind}">
        <div class="fb-card-top">
          <div>${fbStars(f.rating || 0)} <span class="fb-tag ${kind}" style="margin-left: 8px;">${tag}</span>${mgmt ? `<span class="fb-tag" style="margin-left: 8px;">${f.publicity_ok === true ? '✓ OK to share' : 'Private: not for sharing'}</span>` : ''}</div>
          <span class="fb-date">${fbDate(f.created_at)}</span>
        </div>
        <div class="fb-quote">${diaryEsc(f.comment)}</div>
        <div class="fb-who">
          <div>
            <div class="fb-who-name">${diaryEsc(f.customer_name)}</div>
            <div class="fb-who-detail">📍 ${diaryEsc(f.customer_address || f.site_address)}${f.site_ref ? ` · Site ${diaryEsc(f.site_ref)}` : ''}${contact ? `<br>${contact}` : ''}</div>
          </div>
          ${mgmt ? `<button type="button" class="fb-del" data-fb-delete="${diaryEsc(f.id)}">🗑 Remove comment</button>` : ''}
        </div>
      </div>`;
  }).join('');
}

// Makes a public link to the reviews as filtered on screen (no contact details, no remove buttons) and shares or copies it
async function shareFeedback() {
  const btn = document.getElementById('fbShareBtn');
  if (!btn || !isManagementUser(currentUser)) return;
  if (!fbFiltered().some(f => f.publicity_ok === true)) { alert('None of these reviews can be shared yet. Only customers who tick the publicity box when they review are included.'); return; }
  btn.disabled = true;
  try {
    const { token } = await callFn('createFeedbackShare', { filter: fbFilter, site_id: (document.getElementById('fbSite') || {}).value || '' });
    const url = `${location.origin}/r/${token}`;
    if (navigator.share) {
      try { await navigator.share({ title: 'Customer reviews | GVD Contracts', url }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(url); showGreenToast('Link copied. Paste it into your email or message.'); }
    catch (e) { window.prompt('Copy this link to share the reviews:', url); }
  } catch (e) {
    alert(e.message || 'Could not make the link. Please try again.');
  } finally { btn.disabled = false; }
}

async function deleteFeedback(id) {
  const f = allFeedback.find(x => x.id === id);
  if (!f || !isManagementUser(currentUser)) return;
  if (!confirm(`Remove this ${f.rating}-star comment from ${f.customer_name}?\n\nA record of who removed it is kept in the audit log.`)) return;
  try {
    await db.collection('feedback_removed').doc(id).set({
      ...f, removed_by: currentUser.full_name, removed_by_id: String(currentUser.id), removed_at: new Date().toISOString()
    });
    await db.collection('feedback').doc(id).delete();
  } catch (e) {
    console.warn('Could not remove feedback', e);
    alert('Could not remove that comment. Please try again.');
  }
}


// -------------------------------------------------------------------
// TEAM CHAT
// One group chat for every registered user. Owners / Admins can post announcements, which are highlighted,
// pinned at the top and pushed to every phone. Typing @ tags a person (or @all): they get a push and a pop-up in the app.
// Everyone can delete their own messages; Owners / Admins can delete any.
// -------------------------------------------------------------------
let chatMessages = [];
let chatUnsub = null;
let chatMentionMatches = [];
let chatMentionIndex = 0;
let chatPinOpen = false;
let chatReplyTo = null;

const chatSeenKey = () => `gvd_chat_seen_${currentUser ? currentUser.id : ''}`;
const chatAckKey = () => `gvd_chat_ack_${currentUser ? currentUser.id : ''}`;   // tags whose pop-up has been answered (Dismiss or Open)
// "read up to here" only ever moves forward: an older or partly loaded list must never make old messages count as new again
const chatRaise = (key, when) => { if (when && when > (localStorage.getItem(key) || '')) localStorage.setItem(key, when); };
/** The newest tag of me that has been neither read in the chat nor answered on its pop-up */
function chatTagToShow() {
  const seen = localStorage.getItem(chatSeenKey()) || '', ack = localStorage.getItem(chatAckKey()) || '';
  const after = seen > ack ? seen : ack;
  return chatMessages.filter(m => chatMentionsMe(m) && (m.created_at || '') > after).pop() || null;
}
const chatActiveUsers = () => allUsers.filter(u => u.status === 'Active');
const chatFirstName = u => String(u.full_name || '').trim().split(/\s+/)[0] || '';
const chatEscRe = t => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Who a message tags: { all, ids } from the @names in the text */
function chatFindMentions(text, senderId) {
  const users = chatActiveUsers();
  const lower = String(text || '').toLowerCase();
  const all = /(^|[^\w])@(all|everyone)(?![\w])/i.test(text);
  const firstCount = {};
  users.forEach(u => { const f = chatFirstName(u).toLowerCase(); firstCount[f] = (firstCount[f] || 0) + 1; });
  const ids = users.filter(u => {
    if (String(u.id) === String(senderId)) return false;
    if (lower.includes('@' + String(u.full_name).toLowerCase())) return true;
    const f = chatFirstName(u).toLowerCase();
    return f && firstCount[f] === 1 && new RegExp('(^|[^\\w])@' + chatEscRe(f) + '(?![\\w])', 'i').test(text);
  }).map(u => String(u.id));
  return { all, ids };
}

const chatMentionsMe = m => !!currentUser && String(m.sender_id) !== String(currentUser.id) &&
  (m.mention_all === true || (Array.isArray(m.mentions) && m.mentions.map(String).includes(String(currentUser.id))));

/** Safe HTML for a message, with @tags highlighted (stronger when it is you) */
function chatFormatText(text) {
  const users = chatActiveUsers();
  const firstCount = {};
  users.forEach(u => { const f = chatFirstName(u).toLowerCase(); firstCount[f] = (firstCount[f] || 0) + 1; });
  const names = ['everyone', 'all'];
  users.forEach(u => { names.push(u.full_name); if (firstCount[chatFirstName(u).toLowerCase()] === 1) names.push(chatFirstName(u)); });
  const alt = names.filter(Boolean).sort((x, y) => y.length - x.length).map(n => chatEscRe(diaryEsc(n))).join('|');
  const html = diaryEsc(text);
  if (!alt) return html;
  const mine = currentUser ? [String(currentUser.full_name).toLowerCase(), chatFirstName(currentUser).toLowerCase(), 'all', 'everyone'] : [];
  return html.replace(new RegExp('(^|[^\\w])@(' + alt + ')(?![\\w])', 'gi'), (m0, pre, name) =>
    `${pre}<span class="chat-mention ${mine.includes(name.toLowerCase().replace(/&#39;/g, "'")) ? 'me' : ''}">@${name}</span>`);
}

function startChatSync() {
  if (chatUnsub || !db || !currentUser) return;
  chatUnsub = listenWithRetry('group_chat', onErr => db.collection('group_chat').orderBy('created_at').limitToLast(300).onSnapshot(snapshot => {
    chatMessages = snapshot.docs.map(d => ({ ...d.data(), id: d.id }));
    // first ever visit: start from now, so old history is not counted as unread
    if (!localStorage.getItem(chatSeenKey())) {
      const newest = chatMessages.length ? chatMessages[chatMessages.length - 1].created_at : new Date().toISOString();
      localStorage.setItem(chatSeenKey(), newest);
    }
    const v = document.getElementById('view-chat');
    const viewing = !!v && v.style.display !== 'none' && !document.hidden;

    // Pop-up when someone tags you. One rule whether the list has just loaded, reloaded after a dropped connection, or gained a message:
    // only a tag you have neither read nor dismissed. (It used to treat a reloaded list as all new, and bring old tags back.)
    if (!viewing) {
      const tag = chatTagToShow();
      if (tag) showChatMentionBanner(tag);
    }

    if (v && v.style.display !== 'none') renderChatView(false); else updateChatBadge();
  }, onErr));
}

function stopChatSync() {
  if (chatUnsub) chatUnsub();
  chatUnsub = null;
  chatMessages = [];
  const b = document.getElementById('chatMentionBanner');
  if (b) b.remove();
  updateChatBadge();
}

/** Red dot on the Team Chat button while there is anything new (an @ when you have been tagged) */
function updateChatBadge() {
  const btn = document.getElementById('navChatBtn');
  if (!btn) return;
  const seen = currentUser ? (localStorage.getItem(chatSeenKey()) || '') : '';
  const unread = currentUser ? chatMessages.filter(m => String(m.sender_id) !== String(currentUser.id) && (m.created_at || '') > seen) : [];
  btn.classList.toggle('has-unread-chat', unread.length > 0);
  btn.classList.toggle('has-unread-mention', unread.some(chatMentionsMe));
  btn.title = unread.length ? `${unread.length} new message${unread.length === 1 ? '' : 's'}` : '';
}

function showChatMentionBanner(m) {
  let b = document.getElementById('chatMentionBanner');
  if (!b) {
    b = document.createElement('div');
    b.id = 'chatMentionBanner';
    b.className = 'chat-mention-banner';
    document.body.appendChild(b);
  }
  else if (b.dataset.msg === String(m.id)) return;   // already on screen: leave it be (no second buzz)
  b.dataset.msg = String(m.id);
  b.innerHTML = `
    <div class="cm-title">💬 ${diaryEsc(m.sender_name)} ${m.mention_all ? 'tagged everyone' : 'tagged you'} in Team Chat</div>
    <div class="cm-text">${diaryEsc(m.text)}</div>
    <div class="cm-actions"><button type="button" class="cm-open">Open chat</button><button type="button" class="cm-close">Dismiss</button></div>`;
  const answered = () => { chatRaise(chatAckKey(), m.created_at); b.remove(); };
  b.querySelector('.cm-open').onclick = () => { answered(); showView('view-chat'); };
  b.querySelector('.cm-close').onclick = answered;
  if (navigator.vibrate) { try { navigator.vibrate(120); } catch (e) {} }
}

function chatDayLabel(iso) {
  const d = new Date(iso);
  const key = x => diaryDateKey(x);
  const today = new Date();
  const yest = new Date(); yest.setDate(today.getDate() - 1);
  if (key(d) === key(today)) return 'Today';
  if (key(d) === key(yest)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}

function chatInitials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(x => x[0].toUpperCase()).join('');
}

function renderChatView(forceBottom) {
  if (!currentUser) return;
  const box = document.getElementById('chatMessages');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const canAnnounce = isOwnerOrAdminUser(currentUser);
  const isAdmin = canAnnounce;
  document.getElementById('chatAnnounceRow').style.display = canAnnounce ? '' : 'none';

  // pinned: the most recent announcement from the last 7 days
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const latest = chatMessages.filter(m => m.kind === 'announcement' && (m.created_at || '') > weekAgo).pop();
  const pinKey = 'gvd_chat_pin_dismissed';
  const pinGone = latest && localStorage.getItem(pinKey) === latest.id;
  document.getElementById('chatPinned').innerHTML = (latest && !pinGone)
    ? `<div class="chat-pinned ${chatPinOpen ? 'open' : ''}">
        <button type="button" class="pin-head" data-pin-toggle>
          <span class="pin-ico">📌</span>
          <span class="pin-line"><b>${diaryEsc(latest.sender_name)}</b> · ${chatPinOpen ? '' : diaryEsc(String(latest.text).replace(/\s+/g, ' '))}</span>
          <span class="pin-chev">${chatPinOpen ? '▲' : '▼'}</span>
        </button>
        <button type="button" class="pin-x" data-pin-dismiss="${diaryEsc(latest.id)}" title="Hide">✕</button>
        ${chatPinOpen ? `<div class="pin-body">${chatFormatText(latest.text)}</div>` : ''}
      </div>`
    : '';

  if (chatMessages.length === 0) {
    box.innerHTML = '<div class="chat-empty">No messages yet.<br>Say hello to the team 👋</div>';
  } else {
    let lastDay = '';
    box.innerHTML = chatMessages.map(m => {
      const day = diaryDateKey(new Date(m.created_at));
      const sep = day !== lastDay ? `<div class="chat-day">${diaryEsc(chatDayLabel(m.created_at))}</div>` : '';
      lastDay = day;
      const mine = String(m.sender_id) === String(currentUser.id);
      const time = new Date(m.created_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      const del = (mine || isAdmin) ? `<button type="button" data-chat-delete="${diaryEsc(m.id)}">Delete</button>` : '';
      const role = ['Owner', 'Admin', 'Manager'].includes(m.sender_role) ? `<span class="chat-role">${diaryEsc(m.sender_role)}</span>` : '';
      const likes = Array.isArray(m.likes) ? m.likes.map(String) : [];
      const liked = likes.includes(String(currentUser.id));
      const likeNames = likes.map(id => { const u = allUsers.find(x => String(x.id) === id); return u ? u.full_name : ''; }).filter(Boolean).join(', ');
      const quote = m.reply_to ? `<button type="button" class="chat-quote" data-chat-jump="${diaryEsc(m.reply_to)}"><b>${diaryEsc(m.reply_name || '')}</b><span>${diaryEsc(m.reply_text || '')}</span></button>` : '';
      const actions = `<div class="chat-actions">
          <button type="button" class="chat-act ${liked ? 'on' : ''}" data-chat-like="${diaryEsc(m.id)}">${liked ? '👍 Liked' : '👍 Like'}</button>
          <button type="button" class="chat-act" data-chat-reply="${diaryEsc(m.id)}">↩ Reply</button>
          ${likes.length ? `<span class="chat-likes" title="${diaryEsc(likeNames)}">👍 ${likes.length}</span>` : ''}
        </div>`;
      if (m.kind === 'announcement') {
        return `${sep}<div class="chat-announce" id="cm_${diaryEsc(m.id)}"><div class="chat-tag">📢 Announcement${role}</div>${quote}<div class="chat-text">${chatFormatText(m.text)}</div><div class="chat-meta"><span>${diaryEsc(m.sender_name)} · ${time}</span>${del}</div>${actions}</div>`;
      }
      return `${sep}
        <div class="chat-row ${mine ? 'mine' : ''} ${chatMentionsMe(m) ? 'tagged' : ''}" id="cm_${diaryEsc(m.id)}">
          ${mine ? '' : `<div class="chat-avatar" style="background: ${userColor(m.sender_id)};">${diaryEsc(chatInitials(m.sender_name))}</div>`}
          <div class="chat-col">
            <div class="chat-bubble">
              <div class="chat-name" style="color: ${userColor(m.sender_id)};">${diaryEsc(m.sender_name)}${role}</div>
              ${quote}
              <div class="chat-text">${chatFormatText(m.text)}</div>
              <div class="chat-meta"><span>${time}</span>${del}</div>
            </div>
            ${actions}
          </div>
        </div>`;
    }).join('');
  }
  if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;

  // looking at the chat marks everything as read
  const v = document.getElementById('view-chat');
  if (v && v.style.display !== 'none' && chatMessages.length) {
    chatRaise(chatSeenKey(), chatMessages[chatMessages.length - 1].created_at);
    const banner = document.getElementById('chatMentionBanner');
    if (banner) banner.remove();
  }
  updateChatBadge();
}

async function sendChatMessage() {
  if (!currentUser || !db) return;
  const input = document.getElementById('chatInput');
  const text = input.value.trim();
  if (!text) return;
  closeChatMentionMenu();
  const announce = isOwnerOrAdminUser(currentUser) && document.getElementById('chatAnnounce').checked;
  const tags = chatFindMentions(text, currentUser.id);
  const btn = document.getElementById('chatSend');
  btn.disabled = true;
  try {
    await db.collection('group_chat').add({
      text: text.slice(0, 2000),
      sender_id: String(currentUser.id),
      sender_name: currentUser.full_name,
      sender_role: currentUser.role,
      kind: announce ? 'announcement' : 'message',
      mentions: tags.ids,
      mention_all: tags.all,
      likes: [],
      ...(chatReplyTo ? { reply_to: chatReplyTo.id, reply_name: chatReplyTo.sender_name, reply_text: String(chatReplyTo.text).slice(0, 140) } : {}),
      created_at: new Date().toISOString()
    });
    const repliedTo = chatReplyTo;
    clearChatReply();
    input.value = '';
    input.style.height = 'auto';
    document.getElementById('chatAnnounce').checked = false;

    // phone alerts (delivered by the existing notification service, even to phones that are asleep):
    // announcements go to everyone; otherwise only the people tagged, or everyone for @all
    const others = chatActiveUsers().filter(u => String(u.id) !== String(currentUser.id));
    const push = (users, title) => Promise.all(users.map(u => db.collection('notifications').add({
      target_user_id: String(u.id), title, body: text.slice(0, 300), created_at: new Date().toISOString()
    }).catch(err => console.warn('Chat alert failed:', err))));
    if (announce) await push(others, `📢 Announcement from ${currentUser.full_name}`);
    else if (tags.all) await push(others, `💬 ${currentUser.full_name} tagged everyone in Team Chat`);
    else if (tags.ids.length) await push(others.filter(u => tags.ids.includes(String(u.id))), `💬 ${currentUser.full_name} tagged you in Team Chat`);
    if (repliedTo && !announce && !tags.all && String(repliedTo.sender_id) !== String(currentUser.id) && !tags.ids.includes(String(repliedTo.sender_id))) {
      await push(others.filter(u => String(u.id) === String(repliedTo.sender_id)), `↩ ${currentUser.full_name} replied to you in Team Chat`);
    }
    renderChatView(true);
  } catch (e) {
    console.warn('Chat send failed', e);
    alert('Sorry, that message did not send. Please check your connection and try again.');
  } finally {
    btn.disabled = false;
    input.focus();
  }
}

function clearChatReply() {
  chatReplyTo = null;
  const r = document.getElementById('chatReplyBar');
  if (r) r.style.display = 'none';
}

function startChatReply(id) {
  const m = chatMessages.find(x => x.id === id);
  if (!m) return;
  chatReplyTo = m;
  const r = document.getElementById('chatReplyBar');
  r.innerHTML = `<div class="rb-text"><b>Replying to ${diaryEsc(m.sender_name)}</b><span>${diaryEsc(String(m.text).replace(/\s+/g, ' ').slice(0, 120))}</span></div><button type="button" id="chatReplyCancel" title="Cancel">✕</button>`;
  r.style.display = '';
  document.getElementById('chatReplyCancel').onclick = clearChatReply;
  document.getElementById('chatInput').focus();
}

async function toggleChatLike(id) {
  const m = chatMessages.find(x => x.id === id);
  if (!m || !currentUser) return;
  const me = String(currentUser.id);
  const has = Array.isArray(m.likes) && m.likes.map(String).includes(me);
  const FV = firebase.firestore.FieldValue;
  try { await db.collection('group_chat').doc(id).update({ likes: has ? FV.arrayRemove(me) : FV.arrayUnion(me) }); }
  catch (e) { console.warn('Like failed', e); }
}

async function deleteChatMessage(id) {
  const m = chatMessages.find(x => x.id === id);
  if (!m || !currentUser) return;
  if (!(String(m.sender_id) === String(currentUser.id) || isOwnerOrAdminUser(currentUser))) return;
  if (!confirm('Delete this message for everyone?')) return;
  try { await db.collection('group_chat').doc(id).delete(); } catch (e) { alert('Could not delete that message.'); }
}

// ---- @ suggestions ----
function closeChatMentionMenu() {
  const menu = document.getElementById('chatMentionMenu');
  if (menu) menu.style.display = 'none';
  chatMentionMatches = [];
}

function updateChatMentionMenu() {
  const input = document.getElementById('chatInput');
  const menu = document.getElementById('chatMentionMenu');
  if (!input || !menu || !currentUser) return;
  const before = input.value.slice(0, input.selectionStart);
  const m = /(^|\s)@([^\s@]{0,30})$/.exec(before);
  if (!m) { closeChatMentionMenu(); return; }
  const q = m[2].toLowerCase();
  const items = [];
  if ('all'.startsWith(q) || 'everyone'.startsWith(q)) items.push({ label: '@all', sub: 'Notify everyone', insert: '@all ' });
  chatActiveUsers()
    .filter(u => String(u.id) !== String(currentUser.id) && String(u.full_name).toLowerCase().split(/\s+/).some(w => w.startsWith(q)))
    .slice(0, 6)
    .forEach(u => items.push({ label: '@' + u.full_name, sub: u.role, insert: '@' + u.full_name + ' ' }));
  if (!items.length) { closeChatMentionMenu(); return; }
  chatMentionMatches = items.map(i => ({ ...i, start: before.length - m[2].length - 1 }));
  chatMentionIndex = 0;
  drawChatMentionMenu();
}

function drawChatMentionMenu() {
  const menu = document.getElementById('chatMentionMenu');
  menu.innerHTML = chatMentionMatches.map((i, n) =>
    `<button type="button" class="chat-mention-item ${n === chatMentionIndex ? 'active' : ''}" data-mention-pick="${n}"><span>${diaryEsc(i.label)}</span><small>${diaryEsc(i.sub)}</small></button>`).join('');
  menu.style.display = '';
}

function pickChatMention(n) {
  const item = chatMentionMatches[n];
  const input = document.getElementById('chatInput');
  if (!item || !input) return;
  const caret = input.selectionStart;
  input.value = input.value.slice(0, item.start) + item.insert + input.value.slice(caret);
  const pos = item.start + item.insert.length;
  input.setSelectionRange(pos, pos);
  closeChatMentionMenu();
  input.focus();
}

function setupChatListeners() {
  const input = document.getElementById('chatInput');
  if (!input) return;
  document.getElementById('chatSend').addEventListener('click', sendChatMessage);
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
    updateChatMentionMenu();
  });
  input.addEventListener('keydown', e => {
    if (chatMentionMatches.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); chatMentionIndex = (chatMentionIndex + 1) % chatMentionMatches.length; drawChatMentionMenu(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); chatMentionIndex = (chatMentionIndex - 1 + chatMentionMatches.length) % chatMentionMatches.length; drawChatMentionMenu(); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickChatMention(chatMentionIndex); return; }
      if (e.key === 'Escape') { closeChatMentionMenu(); return; }
    }
    // On a computer Enter sends (Shift+Enter for a new line); on a phone Enter starts a new line and the Send button sends
    if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); sendChatMessage(); }
  });
  // pick with the mouse or a tap without the box losing focus
  document.getElementById('chatMentionMenu').addEventListener('mousedown', e => {
    const b = e.target.closest('[data-mention-pick]');
    if (b) { e.preventDefault(); pickChatMention(parseInt(b.dataset.mentionPick)); }
  });
  document.getElementById('chatMentionMenu').addEventListener('touchend', e => {
    const b = e.target.closest('[data-mention-pick]');
    if (b) { e.preventDefault(); pickChatMention(parseInt(b.dataset.mentionPick)); }
  });
  document.getElementById('chatMessages').addEventListener('click', e => {
    const b = e.target.closest('[data-chat-delete]');
    if (b) return deleteChatMessage(b.dataset.chatDelete);
    const l = e.target.closest('[data-chat-like]');
    if (l) return toggleChatLike(l.dataset.chatLike);
    const r = e.target.closest('[data-chat-reply]');
    if (r) return startChatReply(r.dataset.chatReply);
    const j = e.target.closest('[data-chat-jump]');
    if (j) {
      const el = document.getElementById('cm_' + j.dataset.chatJump);
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1400); }
    }
  });
  document.getElementById('chatPinned').addEventListener('click', e => {
    const x = e.target.closest('[data-pin-dismiss]');
    if (x) { try { localStorage.setItem('gvd_chat_pin_dismissed', x.dataset.pinDismiss); } catch (err) {} return renderChatView(false); }
    if (e.target.closest('[data-pin-toggle]')) { chatPinOpen = !chatPinOpen; renderChatView(false); }
  });
}

// -------------------------------------------------------------------
// EVENT HANDLERS & AUTH LOGIC
// -------------------------------------------------------------------
// ---- Inviting trades: a link to GVD Live only. It opens the join form; the account still waits for an Owner or Admin to approve it ----
const inviteUrl = () => `${window.location.origin}/?join=1`;
const inviteText = () => `You're invited to join GVD Live, the GVD Contracts works planner. Tap to create your account. Once we approve it you'll see your work:`;
function openInviteModal() {
  if (!currentUser || !isManagementUser(currentUser)) return;
  const url = inviteUrl(), full = `${inviteText()} ${url}`;
  document.getElementById('inviteLink').value = url;
  document.getElementById('inviteWhatsApp').href = `https://wa.me/?text=${encodeURIComponent(full)}`;
  document.getElementById('inviteSms').href = `sms:?&body=${encodeURIComponent(full)}`;
  document.getElementById('inviteShare').style.display = navigator.share ? '' : 'none';
  const qr = document.getElementById('inviteQr');
  const draw = () => { qr.innerHTML = generateQRCodeSVG(url); };
  qr.closest('details').open = false;
  qr.closest('details').ontoggle = e => { if (e.target.open) draw(); };   // drawn when asked for: the QR library loads after the app
  openModal('modalInvite');
}
async function copyInviteLink() {
  const box = document.getElementById('inviteLink');
  try { await navigator.clipboard.writeText(box.value); }
  catch (e) { box.focus(); box.select(); if (!document.execCommand('copy')) { showGreenToast('Press and hold the link to copy it'); return; } }
  showGreenToast('📋 Link copied');
}
function setupInviteButtons() {
  document.getElementById('inviteCopy').addEventListener('click', copyInviteLink);
  document.getElementById('inviteShare').addEventListener('click', async () => {
    try { await navigator.share({ title: 'Join GVD Live', text: inviteText(), url: inviteUrl() }); }
    catch (e) { if (e.name !== 'AbortError') copyInviteLink(); }   // sharing not allowed here: copy it instead
  });
}
// Someone who followed an invite: the join form, for a trade account only (no choosing Manager or Admin)
function showJoinForm() {
  document.getElementById('registerTitle').textContent = 'Join GVD Live';
  document.getElementById('registerSub').textContent = 'GVD Contracts has invited you. Create your account below. We will approve it, then you will see your work.';
  document.getElementById('regRole').value = 'Operative';
  document.getElementById('regRoleGroup').style.display = 'none';
  document.getElementById('registerSubmitBtn').textContent = 'Create my account';
  showView('view-register');
}

function setupEventListeners() {
  setupInviteButtons();
  const mobileMenuBtn = document.getElementById('btnMobileMenu');
  if (mobileMenuBtn) mobileMenuBtn.addEventListener('click', () => document.getElementById('appHeader').classList.toggle('menu-open'));

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('appHeader').classList.remove('menu-open');
      if (btn.dataset.help) { window.open('https://gvd-hub.web.app/help/operative/', '_blank', 'noopener'); return; }   // the how-to guide
      if (btn.dataset.invite) { openInviteModal(); return; }
      if (!btn.dataset.target) return;
      activeSiteId = null;
      showView(btn.dataset.target);
    });
  });

  document.getElementById('btnAssignUnassignedSites').addEventListener('click', assignUnassignedToMe);
  if (typeof setupReportsListeners === 'function') setupReportsListeners();
  refreshJobScopeSelects();
  document.querySelectorAll('.job-scope-select').forEach(sel => sel.addEventListener('change', () => setJobScope(sel.value)));
  document.getElementById('branchViewSelect').addEventListener('change', e => setBranchView(e.target.value));
  document.querySelectorAll('.fin-subtab').forEach(btn => btn.addEventListener('click', () => showView(btn.dataset.view)));

  document.getElementById('linkRegister').addEventListener('click', (e) => { e.preventDefault(); showView('view-register'); });
  document.getElementById('linkBackToLogin').addEventListener('click', (e) => { e.preventDefault(); showView('view-login'); });
  document.getElementById('linkForgotPassword').addEventListener('click', (e) => { e.preventDefault(); showView('view-forgot-password'); });
  document.getElementById('linkBackToLoginFromForgot').addEventListener('click', (e) => { e.preventDefault(); showView('view-login'); });
  document.getElementById('btnBackToLoginFromApproval').addEventListener('click', () => showView('view-login'));
  document.getElementById('logoutBtn').addEventListener('click', handleLogout);

  document.getElementById('btnCheckApproval').addEventListener('click', async () => {
    try {
      const res = await callFn('refreshSession');
      if (res.user.status === 'Active') {
        await signInWithServerSession(res);
        startSyncOnce();
        onUserAuthenticated();
        return;
      }
    } catch (e) {}
    alert('Your account is still awaiting approval by an administrator.');
  });

  const bellBtn = document.getElementById('btnHeaderNotificationBell');
  if (bellBtn) {
    bellBtn.addEventListener('click', toggleHeaderNotificationBell);
  }

  const btnPlannerPdf = document.getElementById('btnPlannerDownloadPdf');
  if (btnPlannerPdf) {
    btnPlannerPdf.addEventListener('click', () => exportShiftsPDF(false));
  }

  const btnMyShiftsPdf = document.getElementById('btnMyShiftsDownloadPdf');
  if (btnMyShiftsPdf) {
    btnMyShiftsPdf.addEventListener('click', () => exportShiftsPDF(true));
  }

  const btnTestPush = document.getElementById('btnTestPushNotification');
  if (btnTestPush) {
    btnTestPush.addEventListener('click', sendTestPushNotification);
  }

  const btnReRegPush = document.getElementById('btnReRegisterPushDevice');
  if (btnReRegPush) {
    btnReRegPush.addEventListener('click', () => registerDevicePushSubscription(true));
  }

  document.getElementById('loginForm').addEventListener('submit', handleLogin);
  document.getElementById('registerForm').addEventListener('submit', handleRegister);
  document.getElementById('forgotForm').addEventListener('submit', handleForgotPassword);
  document.getElementById('createSiteForm').addEventListener('submit', handleCreateSite);
  document.getElementById('shiftForm').addEventListener('submit', handleSaveShift);

  const chkDuplicate = document.getElementById('shiftDuplicateChk');
  const containerDuplicate = document.getElementById('shiftDuplicateDaysContainer');
  const inputDays = document.getElementById('shiftDuplicateDaysInput');
  const labelDays = document.getElementById('shiftDuplicateDaysLabel');

  if (chkDuplicate) {
    chkDuplicate.addEventListener('change', () => {
      containerDuplicate.style.display = chkDuplicate.checked ? 'block' : 'none';
    });
  }

  if (inputDays) {
    inputDays.addEventListener('input', () => {
      const val = parseInt(inputDays.value) || 2;
      if (labelDays) {
        labelDays.textContent = `${val} working days`;
      }
    });
  }
  document.getElementById('settingsBrandingForm').addEventListener('submit', handleSaveBranding);

  // Changing week redraws the same rows in the same order, and the page stays exactly where it was so you carry on with the site you are on
  const stayPut = fn => () => { const y = window.scrollY, tb = document.getElementById('plannerTableBody'), x = tb && tb.parentElement && tb.parentElement.parentElement ? tb.parentElement.parentElement.scrollLeft : 0; fn(); window.scrollTo(window.scrollX, y); };
  document.getElementById('plannerPrevWeekBtn').addEventListener('click', stayPut(() => { currentPlannerWeekOffset--; renderPlannerView(); }));
  document.getElementById('plannerNextWeekBtn').addEventListener('click', stayPut(() => { currentPlannerWeekOffset++; renderPlannerView(); }));
  document.getElementById('plannerCurrentWeekBtn').addEventListener('click', stayPut(() => { currentPlannerWeekOffset = 0; renderPlannerView(); }));
  document.getElementById('plannerWeekendBtn').addEventListener('click', stayPut(() => { plannerShowWeekend = !plannerShowWeekend; try { localStorage.setItem('gvd_planner_weekend', plannerShowWeekend ? '1' : '0'); } catch (e) {} renderPlannerView(); }));
  const btnToggleMode = document.getElementById('btnTogglePlanningMode');
  if (btnToggleMode) {
    btnToggleMode.addEventListener('click', handleTogglePlanningMode);
  }

  document.getElementById('labourPrevWeekBtn').addEventListener('click', () => { currentLabourWeekOffset--; renderLabourSheetView(); });
  document.getElementById('labourNextWeekBtn').addEventListener('click', () => { currentLabourWeekOffset++; renderLabourSheetView(); });
  document.getElementById('labourNextWeekNavBtn').addEventListener('click', () => { currentLabourWeekOffset = 0; renderLabourSheetView(); });
  const lmb = document.getElementById('labourMileageReportBtn'); if (lmb) lmb.addEventListener('click', openMilesReport);

  document.getElementById('btnBackToSites').addEventListener('click', () => {
    activeSiteId = null;
    showView('view-projects');
  });

  const btnFilterActive = document.getElementById('btnFilterActiveSites');
  if (btnFilterActive) {
    btnFilterActive.addEventListener('click', () => {
      siteFilterMode = 'active';
      renderSitesList();
    });
  }

  const btnFilterArchived = document.getElementById('btnFilterArchivedSites');
  if (btnFilterArchived) {
    btnFilterArchived.addEventListener('click', () => {
      siteFilterMode = 'archived';
      renderSitesList();
    });
  }

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.project-tab-content').forEach(c => c.style.display = 'none');
      btn.classList.add('active');
      const targetTab = document.getElementById(btn.dataset.tab);
      if (targetTab) targetTab.style.display = 'block';
      if (activeSiteId) {
        const site = allSites.find(s => parseInt(s.id) === parseInt(activeSiteId));
        if (site) renderProjectTabContent(site);
      }
    });
  });

  document.getElementById('photoFileInput').addEventListener('change', handlePhotoUpload);
  document.getElementById('pdfFileInput').addEventListener('change', handlePdfUpload);
  document.getElementById('btnOpenCreateSiteModal').addEventListener('click', () => {
    document.querySelectorAll('input[name="constructionType"]').forEach(c => { c.checked = false; });
    openModal('modalCreateSite');
  });
  // Tick boxes act like radio buttons but can be unticked
  document.querySelectorAll('input[name="constructionType"]').forEach(box => {
    box.addEventListener('change', () => {
      if (box.checked) document.querySelectorAll('input[name="constructionType"]').forEach(o => { if (o !== box) o.checked = false; });
    });
  });
  document.getElementById('btnPrintA4').addEventListener('click', () => window.print());

  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  document.getElementById('poForm').addEventListener('submit', handleRequestPO);
  setupInvoiceListeners();
  document.getElementById('btnShiftDropMove').addEventListener('click', () => applyShiftDrop('move'));
  document.getElementById('btnShiftDropCopy').addEventListener('click', () => applyShiftDrop('copy'));
  setupFinanceListeners();
  document.getElementById('btnCopyPO').addEventListener('click', copyPONumber);
  const resetFormEl = document.getElementById('resetForm');
  if (resetFormEl) resetFormEl.addEventListener('submit', handleSetNewPassword);
  document.getElementById('btnEmailLogin').addEventListener('click', () => userModalShareLogin('email'));
  document.getElementById('btnCopyLogin').addEventListener('click', () => userModalShareLogin('copy'));
  document.getElementById('btnSaveUser').addEventListener('click', handleSaveUserModal);
  document.getElementById('btnRemoveUser').addEventListener('click', handleRemoveUserModal);
}

// REGISTER HANDLER (FIRESTORE: FIRST USER EVER REGISTERED OR phil@gvdcontracts.com = ACTIVE OWNER)
async function handleRegister(e) {
  e.preventDefault();
  const alertEl = document.getElementById('registerAlert');
  alertEl.style.display = 'none';

  const full_name = document.getElementById('regFullName').value.trim();
  const email = document.getElementById('regEmail').value.trim().toLowerCase();
  const phone = document.getElementById('regPhone').value.trim();
  const regRoleSelect = document.getElementById('regRole').value;
  const password = document.getElementById('regPassword').value;

  if (!full_name || !email || !phone || !password) {
    alertEl.textContent = 'Please fill in all fields.';
    alertEl.style.display = 'block';
    return;
  }

  const btn = e.submitter || document.querySelector('#registerForm button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await callFn('register', { full_name, email, phone, role: regRoleSelect, password });
    await signInWithServerSession(res);
    if (new URLSearchParams(window.location.search).has('join')) history.replaceState(null, '', window.location.pathname);
    if (res.user.status === 'Active') {
      alert('Registration successful! Your account has been registered and activated as the Owner.');
      startSyncOnce();
      onUserAuthenticated();
    } else {
      showView('view-awaiting-approval');
      watchApproval(res.user.id);
    }
  } catch (err) {
    alertEl.textContent = err.message;
    alertEl.style.display = 'block';
  } finally {
    if (btn) btn.disabled = false;
  }
}

// LOGIN HANDLER
async function handleLogin(e) {
  e.preventDefault();
  const alertEl = document.getElementById('loginAlert');
  alertEl.style.display = 'none';

  const email = document.getElementById('loginEmail').value.trim().toLowerCase();
  const password = document.getElementById('loginPassword').value;

  const btn = e.submitter || document.querySelector('#loginForm button[type="submit"]');
  if (btn) btn.disabled = true;
  try {
    const res = await callFn('login', { email, password });
    await signInWithServerSession(res);
    if (res.user.status === 'Pending' || res.user.status === 'Pending Approval') {
      showView('view-awaiting-approval');
      watchApproval(res.user.id);
      return;
    }
    startSyncOnce();
    onUserAuthenticated();
  } catch (err) {
    alertEl.textContent = err.message;
    alertEl.style.display = 'block';
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleSetNewPassword(e) {
  e.preventDefault();
  const alertEl = document.getElementById('resetAlert');
  alertEl.style.display = 'none';
  const pw = document.getElementById('resetNewPassword').value;
  const pw2 = document.getElementById('resetConfirmPassword').value;
  const problem = pw.length < 6 ? 'Password must be at least 6 characters.'
    : pw !== pw2 ? 'The two passwords do not match.'
    : '';
  if (problem) {
    alertEl.textContent = problem;
    alertEl.style.display = 'block';
    return;
  }
  const linkToken = document.getElementById('resetToken').value;
  if (linkToken) {
    // came from the emailed link: no sign-in yet, the one-time token is the proof
    try {
      await callFn('completePasswordReset', { token: linkToken, newPassword: pw });
    } catch (err) {
      alertEl.textContent = err.message;
      alertEl.style.display = 'block';
      return;
    }
    document.getElementById('resetToken').value = '';
    document.getElementById('resetNewPassword').value = '';
    document.getElementById('resetConfirmPassword').value = '';
    history.replaceState(null, '', window.location.pathname);
    showView('view-login');
    const la = document.getElementById('loginAlert');
    if (la) { la.className = 'alert-box alert-info'; la.textContent = 'Your password has been changed. Please log in with your new password.'; la.style.display = 'block'; }
    return;
  }
  try {
    await callFn('setPassword', { newPassword: pw });
  } catch (err) {
    alertEl.textContent = err.message;
    alertEl.style.display = 'block';
    return;
  }
  currentUser.must_change_password = false;
  saveLocalStorageData();
  document.getElementById('resetNewPassword').value = '';
  document.getElementById('resetConfirmPassword').value = '';
  onUserAuthenticated();
}

async function handleForgotPassword(e) {
  e.preventDefault();
  const alertEl = document.getElementById('forgotAlert');
  const email = ((document.getElementById('forgotEmail') || {}).value || '').trim().toLowerCase();
  if (email) await callFn('requestPasswordReset', { email }).catch(() => {});
  alertEl.textContent = 'If an account exists with that email, we have emailed a link to reset your password. It works once and expires in 1 hour.';
  alertEl.style.display = 'block';
}

async function handleLogout() {
  if (currentUser && db) {
    const devId = localStorage.getItem('gvd_device_id');
    if (devId) {
      await db.collection('users').doc(String(currentUser.id)).collection('subscriptions').doc(devId).delete().catch(console.warn);
    }
  }
  stopLeaveSync();
  stopPOSync();
  stopFeedbackSync();
  stopChatSync();
  stopFinanceSync();
  if (typeof stopMyInvoiceSync === 'function') stopMyInvoiceSync();
  currentUser = null;
  localStorage.removeItem('gvd_current_user_id');
  localStorage.removeItem('gvd_push_subscribed');
  if (auth) await auth.signOut().catch(() => {});
  // a clean reload drops every data listener, which would otherwise keep running without a signed-in user
  window.location.reload();
}

function getLogoBase64() {
  return new Promise((resolve) => {
    const src = appSettings.logo_url || '/gvd-logo.png';
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width || 400;
        canvas.height = img.naturalHeight || img.height || 150;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        resolve(canvas.toDataURL('image/png'));
      } catch (e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function roundRect(ctx, x, y, width, height, radius, fill = true, stroke = false) {
  let r;
  if (typeof radius === 'number') {
    r = { tl: radius, tr: radius, br: radius, bl: radius };
  } else {
    r = Object.assign({ tl: 0, tr: 0, br: 0, bl: 0 }, radius);
  }
  ctx.beginPath();
  ctx.moveTo(x + r.tl, y);
  ctx.lineTo(x + width - r.tr, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r.tr);
  ctx.lineTo(x + width, y + height - r.br);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r.br, y + height);
  ctx.lineTo(x + r.bl, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r.bl);
  ctx.lineTo(x, y + r.tl);
  ctx.quadraticCurveTo(x, y, x + r.tl, y);
  ctx.closePath();
  if (fill) ctx.fill();
  if (stroke) ctx.stroke();
}

async function exportOperativeShiftsImage() {
  if (!currentUser) return;

  const shiftsToExport = allShifts
    .filter(s => String(s.operative_id) === String(currentUser.id))
    .sort((a, b) => a.shift_date.localeCompare(b.shift_date));

  const logoDataUrl = await getLogoBase64();

  let logoImg = null;
  if (logoDataUrl) {
    logoImg = await new Promise((res) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => res(null);
      img.src = logoDataUrl;
    });
  }

  const width = 800; // High-DPI mobile retina width
  const cardHeight = 140;
  const headerHeight = 220;
  const footerHeight = 70;
  const padding = 24;

  const contentHeight = shiftsToExport.length === 0 ? 120 : (shiftsToExport.length * (cardHeight + 16));
  const height = headerHeight + contentHeight + footerHeight + (padding * 2);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Background (#0f172a navy)
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, width, height);

  // Top Header Banner Card
  ctx.fillStyle = '#1e293b';
  roundRect(ctx, padding, padding, width - (padding * 2), headerHeight - 20, 16, true, false);

  let textY = padding + 40;
  if (logoImg) {
    const maxW = 240;
    const maxH = 65;
    let logoW = logoImg.width || 200;
    let logoH = logoImg.height || 60;
    const scale = Math.min(maxW / logoW, maxH / logoH);
    logoW *= scale;
    logoH *= scale;
    ctx.drawImage(logoImg, padding + 24, padding + 20, logoW, logoH);
    textY = padding + 20 + logoH + 34;
  } else {
    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 26px sans-serif';
    ctx.fillText(appSettings.app_name || 'GVD LIVE', padding + 24, textY);
    textY += 36;
  }

  // Operative Header Name
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 32px sans-serif';
  ctx.fillText(`${currentUser.full_name.toUpperCase()}`, padding + 24, textY);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '18px sans-serif';
  ctx.fillText(`OFFICIAL WORK SCHEDULE • ${formatUKDate(new Date())}`, padding + 24, textY + 28);

  // Shift Cards
  let currentY = padding + headerHeight;

  if (shiftsToExport.length === 0) {
    ctx.fillStyle = '#1e293b';
    roundRect(ctx, padding, currentY, width - (padding * 2), 100, 14, true, false);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '20px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No upcoming shifts scheduled.', width / 2, currentY + 58);
    ctx.textAlign = 'left';
  } else {
    shiftsToExport.forEach(s => {
      const site = allSites.find(st => parseInt(st.id) === parseInt(s.site_id));
      const periodBadge = s.shift_period === 'am' ? '🌅 AM Shift' : (s.shift_period === 'pm' ? '🌙 PM Shift' : '☀️ All Day');

      // Card Background
      ctx.fillStyle = '#1e293b';
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 2;
      roundRect(ctx, padding, currentY, width - (padding * 2), cardHeight, 14, true, true);

      // Left Accent Strip
      ctx.fillStyle = '#2563eb';
      roundRect(ctx, padding, currentY, 10, cardHeight, { tl: 14, bl: 14, tr: 0, br: 0 }, true, false);

      // Date & Timing
      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText(`📅 ${formatUKDate(s.shift_date)}  (${periodBadge})`, padding + 30, currentY + 38);

      // Site ID & Address
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 20px sans-serif';
      const addressText = `${formatSiteId(s.site_id)} - ${site ? site.address : 'Site Address'}`;
      ctx.fillText(addressText, padding + 30, currentY + 74);

      // Task Description
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '18px sans-serif';
      ctx.fillText(`Task: ${s.task || 'General Works'}`, padding + 30, currentY + 106);

      currentY += cardHeight + 16;
    });
  }

  // Footer
  ctx.fillStyle = '#64748b';
  ctx.font = '16px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('GVD LIVE • Live Works Schedule', width / 2, height - 26);

  // Export & Download PNG
  canvas.toBlob((blob) => {
    if (blob) {
      const filename = `${currentUser.full_name.replace(/[^a-z0-9]/gi, '_')}_Work_Schedule.png`;
      forceDownloadFile(filename, blob, 'image/png');
      showGreenToast('📱 Mobile shift schedule image downloaded!');
    } else {
      alert('Could not generate shift image.');
    }
  }, 'image/png');
}

async function exportShiftsPDF(operativeOnly = false) {
  if (operativeOnly || (currentUser && currentUser.role === 'Operative')) {
    return exportOperativeShiftsImage();
  }

  let shiftsToExport = allShifts.filter(s => inBranch(allSites.find(x => parseInt(x.id) === parseInt(s.site_id))));
  let docTitle = `${appSettings.app_name || 'GVD LIVE'} - Work Schedule`;
  shiftsToExport.sort((a, b) => a.shift_date.localeCompare(b.shift_date));

  if (typeof window.jspdf === 'undefined' || typeof window.jspdf.jsPDF === 'undefined') {
    alert('PDF export library is loading. Please try again in a moment.');
    return;
  }

  try {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });

    const logoDataUrl = await getLogoBase64();

    // Executive Brand Header Banner (#0f172a Navy)
    doc.setFillColor(15, 23, 42);
    doc.rect(0, 0, 297, 34, 'F');

    let startX = 14;
    if (logoDataUrl) {
      try {
        doc.addImage(logoDataUrl, 'PNG', 14, 4, 45, 24, undefined, 'FAST');
        startX = 64;
      } catch (e) {
        console.warn('Could not render logo in PDF:', e);
      }
    }

    doc.setTextColor(255, 255, 255);
    doc.setFontSize(18);
    doc.setFont('helvetica', 'bold');
    doc.text(appSettings.app_name || 'GVD CONTRACTS LTD', startX, 16);

    doc.setFontSize(9);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(148, 163, 184);
    doc.text('OFFICIAL WORKS SCHEDULE REPORT', startX, 24);

    doc.setTextColor(255, 255, 255);
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.text(`Generated: ${formatUKDate(new Date())}`, 283, 16, { align: 'right' });
    doc.text(`Total Assigned Shifts: ${shiftsToExport.length}`, 283, 24, { align: 'right' });

    const startY = 40;

    const headers = ['Date', 'Site ID & Address', 'Operative', 'Timing', 'Task Description', 'Status'];
    let bodyRows = shiftsToExport.map(s => {
      const site = allSites.find(st => parseInt(st.id) === parseInt(s.site_id));
      const op = allUsers.find(u => String(u.id) === String(s.operative_id));
      const periodBadge = s.shift_period === 'am' ? 'AM' : (s.shift_period === 'pm' ? 'PM' : 'All Day');
      const isSeen = s.seen_at && s.updated_at && s.seen_at >= s.updated_at;
      const seenStr = isSeen ? `Seen (${formatUKDate(s.seen_at)})` : 'Not seen';
      return [
        formatUKDate(s.shift_date),
        `${formatSiteId(s.site_id)} - ${site ? site.address : 'Site Address'}`,
        op ? op.full_name : (s.is_drying_day ? blockLabel(s).replace(/^\S+\s/, '') : 'Unassigned'),
        periodBadge,
        s.task || 'General Works',
        seenStr
      ];
    });

    if (bodyRows.length === 0) {
      bodyRows = [['—', 'No assigned shifts found for this selection.', '—', '—', '—', '—']];
    }

    doc.autoTable({
      startY: startY,
      head: [headers],
      body: bodyRows,
      theme: 'grid',
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        fontSize: 9.5,
        cellPadding: 4
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      styles: {
        fontSize: 8.5,
        cellPadding: 4,
        overflow: 'linebreak',
        textColor: [51, 65, 85],
        lineColor: [226, 232, 240],
        lineWidth: 0.1
      },
      columnStyles: {
        0: { cellWidth: 26, fontStyle: 'bold', textColor: [15, 23, 42] },
        1: { cellWidth: 70, fontStyle: 'bold' },
        2: { cellWidth: 42 },
        3: { cellWidth: 24 },
        4: { cellWidth: 75 },
        5: { cellWidth: 32 }
      },
      didDrawPage: (data) => {
        const pageCount = doc.internal.getNumberOfPages();
        doc.setFontSize(8);
        doc.setTextColor(148, 163, 184);
        doc.setFont('helvetica', 'normal');
        doc.text(`GVD Contracts Ltd — Official Schedule Report`, 14, 204);
        doc.text(`Page ${data.pageNumber} of ${pageCount}`, 283, 204, { align: 'right' });
      }
    });

    const filename = `${docTitle.replace(/[^a-z0-9]/gi, '_')}.pdf`;
    const pdfBlob = doc.output('blob');
    forceDownloadFile(filename, pdfBlob, 'application/pdf');
    showGreenToast(`📥 ${filename} downloaded!`);
  } catch (pdfErr) {
    console.error('jsPDF generation error:', pdfErr);
    alert('Could not generate PDF: ' + pdfErr.message);
  }
}

async function handleCreateSite(e) {
  e.preventDefault();
  const submitBtn = e.target.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;

  try {
    const address = document.getElementById('siteAddressInput').value.trim();
    if (!address) return;

    const typeTick = document.querySelector('input[name="constructionType"]:checked');
    const construction_type = typeTick ? typeTick.value : '';
    const nextSiteId = Math.floor(10000 + Math.random() * 90000);
    const customer_token = 'token_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);

    const newSite = {
      id: nextSiteId,
      address,
      construction_type,
      customer_token,
      manager_id: isManagementUser(currentUser) ? String(currentUser.id) : null,
      ...((branchView() || currentUser.branch) ? { branch: branchView() || currentUser.branch } : {}),
      created_at: new Date().toISOString()
    };

    if (db) {
      await db.collection('sites').doc(String(nextSiteId)).set(newSite);
    }
    
    const existingIndex = allSites.findIndex(s => parseInt(s.id) === nextSiteId);
    if (existingIndex >= 0) {
      allSites[existingIndex] = newSite;
    } else {
      allSites.push(newSite);
    }
    deduplicateSites();
    saveLocalStorageData();
    closeModal('modalCreateSite');
    document.getElementById('createSiteForm').reset();
    renderActiveView();
  } catch (err) {
    console.error('Error creating site:', err);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

// A note for a shift box when the same person is also booked on another job that day (in an overlapping part of the day). It only informs; nothing is blocked.
function bookedElsewhere(opId, date, period, siteId, excludeId) {
  if (!opId || !date) return [];
  const per = x => x === 'am' || x === 'pm' ? x : 'all_day';
  const mine = per(period);
  return allShifts.filter(o => String(o.id) !== String(excludeId) && !o.is_drying_day && String(o.operative_id) === String(opId) && o.shift_date === date
    && parseInt(o.site_id) !== parseInt(siteId) && (per(o.shift_period) === 'all_day' || mine === 'all_day' || per(o.shift_period) === mine))
    .map(o => { const st = allSites.find(x => parseInt(x.id) === parseInt(o.site_id)); const a = st ? String(st.address || '').split(',')[0].trim() : 'another site'; const p = per(o.shift_period); return a + (p === 'all_day' ? '' : ' (' + p.toUpperCase() + ')'); })
    .filter((v, i, arr) => arr.indexOf(v) === i);
}
function alsoBookedNote(s) {
  if (!s || s.is_drying_day || !s.operative_id) return '';
  const names = bookedElsewhere(s.operative_id, s.shift_date, s.shift_period, s.site_id, s.id);
  const away = leaveBlock(s.operative_id, s.shift_date, s.shift_period);   // booked before they were marked off: flag it so it gets moved
  return (away ? `<div class="sc-also" title="Marked off in Holidays / Calendar after this was booked">🚫 ${diaryEsc(away.kind === 'holiday' ? 'On holiday' : 'Unavailable')}: move this shift</div>` : '') +
    (names.length ? `<div class="sc-also" title="Also booked on another job at the same time">⚠ Also booked at ${diaryEsc(names.join(', '))}</div>` : '');
}
// The same heads-up inside the Assign Shift box; it only informs and never stops the shift being saved
function updateShiftBookedNote() {
  const box = document.getElementById('shiftBookedNote');
  if (!box) return;
  const sel = document.getElementById('shiftOpSelect');
  const period = (document.querySelector('input[name="shiftPeriod"]:checked') || {}).value || 'all_day';
  const away = document.getElementById('shiftAwayNote');
  if (away) {
    const rec = leaveBlock(sel.value, document.getElementById('shiftDateInput').value, period);
    const nm = (sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : 'They').replace(/\s*\(.*\)\s*$/, '');
    away.textContent = rec ? `🚫 ${nm} is ${leaveWhy(rec)}. They cannot be booked on this date.` : '';
    away.style.display = rec ? 'block' : 'none';
  }
  const names = bookedElsewhere(sel.value, document.getElementById('shiftDateInput').value, period, document.getElementById('shiftSiteSelect').value, document.getElementById('shiftIdInput').value);
  if (!names.length) { box.style.display = 'none'; box.textContent = ''; return; }
  const who = (sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : 'They').replace(/\s*\(.*\)\s*$/, '');
  box.textContent = `⚠ ${who} is also booked at ${names.join(', ')} at this time`;
  box.style.display = 'block';
}
['shiftOpSelect', 'shiftSiteSelect', 'shiftDateInput'].forEach(id => { const el = document.getElementById(id); if (el) ['change', 'input'].forEach(ev => el.addEventListener(ev, updateShiftBookedNote)); });
document.querySelectorAll('input[name="shiftPeriod"]').forEach(r => r.addEventListener('change', updateShiftBookedNote));

function openCreateShiftModal(siteId, opId = null, dateStr = null, blank = false) {
  document.getElementById('modalShiftTitle').textContent = blank ? 'New blank shift (choose who later)' : 'Assign New Shift';
  document.getElementById('shiftIdInput').value = '';
  document.getElementById('btnDeleteShift').style.display = 'none';

  populateShiftSelects(siteId, opId, blank);
  document.getElementById('shiftDateInput').value = dateStr || formatDateISO(new Date());
  document.getElementById('shiftTaskInput').value = opId ? mostUsedTask(opId) : '';
  autoTaskText = document.getElementById('shiftTaskInput').value;
  document.getElementById('shiftFinishChk').checked = false;

  const periodRadios = document.querySelectorAll('input[name="shiftPeriod"]');
  periodRadios.forEach(r => { r.checked = (r.value === 'all_day'); });

  const groupDuplicate = document.getElementById('shiftDuplicateGroup');
  const chkDuplicate = document.getElementById('shiftDuplicateChk');
  const containerDuplicate = document.getElementById('shiftDuplicateDaysContainer');
  const inputDays = document.getElementById('shiftDuplicateDaysInput');
  const labelDays = document.getElementById('shiftDuplicateDaysLabel');

  if (groupDuplicate) groupDuplicate.style.display = 'block';
  if (chkDuplicate) chkDuplicate.checked = false;
  if (containerDuplicate) containerDuplicate.style.display = 'none';
  if (inputDays) inputDays.value = 2;
  if (labelDays) labelDays.textContent = '2 working days';
  const wkChk = document.getElementById('shiftDuplicateWeekends'); if (wkChk) wkChk.checked = false;

  openModal('modalShift');
  updateShiftBookedNote();
}

function openEditShiftModal(shiftId) {
  const shift = allShifts.find(s => parseInt(s.id) === shiftId);
  if (!shift) return;

  document.getElementById('modalShiftTitle').textContent = 'Edit Shift';
  document.getElementById('shiftIdInput').value = shift.id;
  document.getElementById('btnDeleteShift').style.display = 'block';

  const groupDuplicate = document.getElementById('shiftDuplicateGroup');
  if (groupDuplicate) groupDuplicate.style.display = 'none';

  populateShiftSelects(shift.site_id, shift.operative_id, !shift.operative_id);
  document.getElementById('shiftDateInput').value = shift.shift_date;
  document.getElementById('shiftTaskInput').value = shift.task;
  document.getElementById('shiftFinishChk').checked = !!shift.is_finish;

  const targetPeriod = shift.shift_period || 'all_day';
  const periodRadios = document.querySelectorAll('input[name="shiftPeriod"]');
  periodRadios.forEach(r => { r.checked = (r.value === targetPeriod); });

  const btnDelete = document.getElementById('btnDeleteShift');
  btnDelete.type = 'button';
  btnDelete.onclick = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (confirm('Remove this shift?')) {
      const todayStr = new Date().toISOString().split('T')[0];
      const removed = { ...shift };
      const write = db ? liveWrite(() => db.collection('shifts').doc(String(shift.id)).delete()) : Promise.resolve();
      allShifts = allShifts.filter(s => parseInt(s.id) !== shift.id);
      document.getElementById('shiftIdInput').value = '';
      saveLocalStorageData();
      closeModal('modalShift');
      renderActiveView();
      trackWrite(write, 'removed shift', () => {
        // the operative is told only once the shift really has gone
        if (removed.shift_date >= todayStr) triggerShiftNotification(removed, `❌ Shift Cancelled (${removed.shift_date})`);
        showGreenToast('🗑️ Shift removed successfully');
      }, [{ id: removed.id, data: null }]);
    }
  };

  openModal('modalShift');
  updateShiftBookedNote();
}

// The wording this person is booked for most often, ready to edit; a tie goes to the most recent
let autoTaskText = '';
function mostUsedTask(opId) {
  const n = {};
  allShifts.filter(s => String(s.operative_id) === String(opId) && !s.is_drying_day && String(s.task || '').trim()).forEach(s => {
    const t = String(s.task).trim(), k = t.toLowerCase().replace(/\s+/g, ' ');
    const e = n[k] || (n[k] = { t, c: 0, last: '' });
    e.c++; if ((s.shift_date || '') >= e.last) { e.last = s.shift_date || ''; e.t = t; }
  });
  const best = Object.values(n).sort((a, b) => b.c - a.c || b.last.localeCompare(a.last))[0];
  return best ? best.t : '';
}
document.addEventListener('change', e => {   // choosing a person on a new shift fills in their usual work, unless something else has been typed
  if (!e.target || e.target.id !== 'shiftOpSelect' || document.getElementById('shiftIdInput').value) return;
  const t = document.getElementById('shiftTaskInput');
  if (t.value.trim() === '' || t.value === autoTaskText) { autoTaskText = e.target.value ? mostUsedTask(e.target.value) : ''; t.value = autoTaskText; }
});
function populateShiftSelects(selectedSiteId, selectedOpId, allowBlank) {
  const siteSelect = document.getElementById('shiftSiteSelect');
  const activeSites = allSites.filter(s => !s.is_archived && (inBranch(s) || parseInt(s.id) === parseInt(selectedSiteId)));
  siteSelect.innerHTML = activeSites.map(s => `<option value="${s.id}" ${parseInt(s.id) === parseInt(selectedSiteId) ? 'selected' : ''}>${formatSiteId(s.id)} - ${s.address}</option>`).join('');

  const opSelect = document.getElementById('shiftOpSelect');
  const includeManagement = appSettings.include_management_in_planning === true;
  let availableOps = allUsers.filter(u => u.status === 'Active' && (inBranch(u) || String(u.id) === String(selectedOpId)));
  if (!includeManagement) {
    availableOps = availableOps.filter(u => u.role === 'Operative');
  }
  opSelect.innerHTML = (allowBlank ? `<option value="" ${selectedOpId ? '' : 'selected'}>— Not assigned yet —</option>` : '') + availableOps.map(op => `<option value="${op.id}" ${String(op.id) === String(selectedOpId) ? 'selected' : ''}>${op.full_name} (${op.role})</option>`).join('');
}

let shiftSaving = false;
// ---------------------------------------------------------------------------------------------------
// Saving shifts without freezing the screen.
// A Firestore write only "finishes" when the server confirms it. On a stalled connection (a laptop waking, a weak signal) that can take
// minutes or never happen, so the screen must not wait for it. The change shows at once, we watch for the server's answer, restart the
// connection if it is slow, and say plainly whether it was saved. Anything that tells other people (notifications) runs only after that.
// ---------------------------------------------------------------------------------------------------
const SYNC_DIRECT_MS = 3000, SYNC_SLOW_MS = 6000, SYNC_RECONNECT_MS = 20000, SYNC_RETRY_MS = 10000;
const unconfirmed = new Set();
let reconnecting = false, lastReconnect = 0;
async function reconnectFirestore() {
  if (!db || reconnecting || Date.now() - lastReconnect < 60000) return;
  reconnecting = true; lastReconnect = Date.now();
  try { await db.disableNetwork(); } catch (e) { console.warn('disableNetwork', e); }
  try { await db.enableNetwork(); } catch (e) { console.warn('enableNetwork', e); }   // always turned back on; waiting writes are then sent again
  reconnecting = false;
}
// The second way to save: one ordinary request to the database's web address, signed in as this person and checked by the same security
// rules. It does not depend on the live connection at all, so a stalled connection cannot hold a save back.
function restValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isSafeInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(restValue) } };
  if (typeof v === 'object') return { mapValue: { fields: restFields(v) } };
  return { stringValue: String(v) };
}
function restFields(o) { return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, restValue(v)])); }
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timed out')), ms))]);
async function directShiftWrite(op) {   // op: { id, data } to save the whole shift, or { id, data: null } to remove it
  const token = await withTimeout(auth.currentUser.getIdToken(), 8000);
  const base = USE_EMULATOR ? 'http://127.0.0.1:8080/v1' : 'https://firestore.googleapis.com/v1';
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 12000);
  try {
    const res = await fetch(`${base}/projects/${firebaseConfig.projectId}/databases/(default)/documents/${op.col || 'shifts'}/${encodeURIComponent(op.id)}`, {
      method: op.data ? 'PATCH' : 'DELETE', signal: stop.signal,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: op.data ? JSON.stringify({ fields: restFields(op.data) }) : undefined
    });
    if (res.ok) return;
    const err = new Error(((await res.json().catch(() => ({}))).error || {}).message || ('Server answered ' + res.status));
    err.refused = res.status === 400 || res.status === 403;   // a real "no"; anything else is worth trying again
    throw err;
  } finally { clearTimeout(t); }
}
function syncBanner() {
  let b = document.getElementById('syncBanner');
  const slow = [...unconfirmed].filter(w => w.slow);
  if (!slow.length) { if (b) b.remove(); return; }
  if (!b) {
    b = document.createElement('div'); b.id = 'syncBanner'; b.setAttribute('role', 'status');
    b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:100000;padding:10px 14px;background:#f59e0b;color:#1a1200;font-weight:700;font-size:.9rem;text-align:center;padding-top:calc(10px + env(safe-area-inset-top));pointer-events:none';
    document.body.appendChild(b);
  }
  const why = slow.map(w => w.why).find(Boolean);
  b.textContent = `⏳ NOT SAVED YET: ${slow.length === 1 ? slow[0].label : slow.length + ' changes'} - still trying. Keep GVD Live open.${why ? ' (' + why + ')' : ''}`;
}
// write: the promise from the live connection. ops: the same change, for the direct way. onSaved runs once, when the server has accepted it.
function liveWrite(start) { try { return start(); } catch (e) { console.warn('Live connection could not take the save', e); return new Promise(() => {}); } }   // left to the direct way
function trackWrite(write, label, onSaved, ops) {
  const w = { label, slow: false, why: '' };
  unconfirmed.add(w);
  return new Promise(resolve => {
    let done = false; const timers = [];
    const finish = (ok, err) => {
      if (done) return;
      done = true; timers.forEach(clearTimeout); unconfirmed.delete(w); syncBanner();
      if (ok) { if (onSaved) onSaved(); else if (w.slow) showGreenToast('✅ Saved'); }
      else {
        console.warn('Save refused:', label, err);
        renderActiveView();
        alert(`NOT SAVED: ${label}\n\n${err && err.message ? err.message : err}\n\nPlease close and reopen GVD Live, then try again.`);
      }
      resolve(ok);
    };
    const direct = async () => {
      if (done || !ops || !ops.length || !auth || !auth.currentUser) return;
      try { for (const op of ops) { if (done) return; await directShiftWrite(op); } finish(true); }
      catch (err) {
        if (done) return;
        if (err.refused) return finish(false, err);
        console.warn('Direct save failed, will try again:', label, err);
        w.why = err.name === 'AbortError' || err.message === 'timed out' ? 'no answer from the server' : String(err.message || err).slice(0, 80);
        syncBanner();
        timers.push(setTimeout(direct, SYNC_RETRY_MS));
      }
    };
    timers.push(setTimeout(direct, SYNC_DIRECT_MS));
    timers.push(setTimeout(() => { w.slow = true; syncBanner(); }, SYNC_SLOW_MS));
    timers.push(setTimeout(reconnectFirestore, SYNC_RECONNECT_MS));
    Promise.resolve(write).then(() => finish(true), err => finish(false, err));
  });
}
window.addEventListener('beforeunload', e => { if (unconfirmed.size) { e.preventDefault(); e.returnValue = ''; } });
// Coming back after a while, or the signal returning: start a fresh connection rather than trusting an old one
let hiddenSince = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenSince = Date.now(); return; }
  if (hiddenSince && Date.now() - hiddenSince > 5 * 60000) reconnectFirestore();
  hiddenSince = 0;
});
window.addEventListener('online', () => reconnectFirestore());

// A new shift's number comes from the clock (plus three random digits), never from "highest number I can see + 1": two managers, or a planner
// that is out of date, would pick the same number and one new shift would silently overwrite the other. Still a plain whole number.
let lastShiftId = 0;
function newShiftId() {
  const id = Math.max(Date.now() * 1000 + (crypto.getRandomValues(new Uint16Array(1))[0] % 1000), lastShiftId + 1);
  lastShiftId = id;
  return id;
}

async function handleSaveShift(e) {
  e.preventDefault();
  // A double tap on a phone used to run this twice and create the shift twice
  if (shiftSaving) return;
  shiftSaving = true;
  const submitBtn = document.querySelector('#shiftForm button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  try { await saveShiftFromForm(); }
  finally { shiftSaving = false; if (submitBtn) submitBtn.disabled = false; }
}

async function saveShiftFromForm() {
  const shiftId = document.getElementById('shiftIdInput').value;
  const site_id = parseInt(document.getElementById('shiftSiteSelect').value);
  const operative_id = document.getElementById('shiftOpSelect').value;
  const shift_date = document.getElementById('shiftDateInput').value;
  const task = document.getElementById('shiftTaskInput').value.trim();
  const isFinish = document.getElementById('shiftFinishChk').checked;
  const shift_period = document.querySelector('input[name="shiftPeriod"]:checked')?.value || 'all_day';
  const todayStr = new Date().toISOString().split('T')[0];

  // Nobody can be booked on a day they are away (holiday or unavailable, set in GVD Hub > Holidays / Calendar)
  {
    const wantDates = [];
    if (shiftId) wantDates.push(shift_date);
    else {
      const dup = document.getElementById('shiftDuplicateChk')?.checked;
      const n = dup ? Math.max(1, parseInt(document.getElementById('shiftDuplicateDaysInput')?.value) || 1) : 1;
      const [yy, mm, dd] = shift_date.split('-').map(Number);
      const wk = !!document.getElementById('shiftDuplicateWeekends')?.checked;
      let off = -1;
      for (let i = 0; i < n; i++) { let d; do { off++; d = new Date(yy, mm - 1, dd + off); } while (dup && !wk && isWeekendDay(d)); wantDates.push(diaryDateKey(d)); }
    }
    const hits = operative_id ? wantDates.map(date => ({ date, rec: leaveBlock(operative_id, date, shift_period) })).filter(h => h.rec) : [];
    if (hits.length) { alert(leaveClashMessage(operative_id, hits)); return; }
  }

  let targetShift = null;

  if (shiftId) {
    const shift = allShifts.find(s => parseInt(s.id) === parseInt(shiftId));
    if (shift) {
      shift.site_id = site_id;
      shift.operative_id = operative_id;
      shift.shift_date = shift_date;
      shift.task = task;
      shift.is_finish = isFinish;
      shift.shift_period = shift_period;
      shift.seen_at = null; // Resets seen timestamp on update!
      shift.draft_pending = isDraftPlanningMode;
      targetShift = shift;
    }
    if (!targetShift) {   // someone else removed or replaced it while the box was open: say so rather than claim it saved
      closeModal('modalShift');
      renderActiveView();
      alert('NOT SAVED: this shift is no longer in the planner (it may have been removed on another device). Please check the planner and add it again if needed.');
      return;
    }
    const saved = { ...targetShift };
    const write = db ? liveWrite(() => db.collection('shifts').doc(String(saved.id)).set({ ...saved })) : Promise.resolve();

    deduplicateShifts();
    saveLocalStorageData();
    closeModal('modalShift');
    renderActiveView();

    const notify = shift_date >= todayStr && !isDraftPlanningMode && !!operative_id;
    const draft = isDraftPlanningMode;
    trackWrite(write, 'shift change', () => {
      if (notify) {
        showGreenToast('✅ Shift updated & operative notified');
        triggerShiftNotification(targetShift, '⚡ Live Shift Assigned').catch(console.warn);
      } else {
        showGreenToast(draft ? '✅ Draft shift updated (silent)' : '✅ Shift updated');
      }
    }, [{ id: saved.id, data: saved }]);
  } else {
    // Creating Shift(s)
    const isDuplicate = document.getElementById('shiftDuplicateChk')?.checked;
    const numDays = isDuplicate ? Math.max(1, parseInt(document.getElementById('shiftDuplicateDaysInput')?.value) || 1) : 1;

    const [year, month, day] = shift_date.split('-').map(Number);
    let createdCount = 0, skippedDuplicates = 0;
    const notifyShifts = [], writes = [], ops = [];

    const includeWeekends = !!document.getElementById('shiftDuplicateWeekends')?.checked;
    let dayOffset = -1;
    for (let i = 0; i < numDays; i++) {
      // working days only (Mon-Fri) unless weekends are ticked; a single shift always goes on the chosen date
      let d;
      do { dayOffset++; d = new Date(year, month - 1, day + dayOffset); } while (isDuplicate && !includeWeekends && isWeekendDay(d));
      const currentDateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      
      // never create the same person / job / day / period twice
      if (operative_id && allShifts.some(s => String(s.operative_id) === String(operative_id) && parseInt(s.site_id) === site_id && s.shift_date === currentDateStr && (s.shift_period || 'all_day') === shift_period && !s.is_drying_day)) { skippedDuplicates++; continue; }
      const nextShiftId = newShiftId();
      const newShift = {
        id: nextShiftId,
        site_id,
        operative_id,
        shift_date: currentDateStr,
        task,
        is_finish: isFinish,
        shift_period,
        seen_at: null,
        draft_pending: isDraftPlanningMode,
        created_at: new Date().toISOString()
      };

      allShifts.push(newShift);
      if (db) { const copy = { ...newShift }; ops.push({ id: nextShiftId, data: copy }); writes.push(liveWrite(() => db.collection('shifts').doc(String(nextShiftId)).set({ ...copy }))); }
      createdCount++;
      if (!isDraftPlanningMode && currentDateStr >= todayStr && operative_id) notifyShifts.push(newShift);
    }

    deduplicateShifts();
    saveLocalStorageData();
    closeModal('modalShift');
    renderActiveView();

    const draft = isDraftPlanningMode;
    if (skippedDuplicates && !createdCount) {
      showGreenToast('That shift already exists - nothing added');
      return;
    }
    trackWrite(Promise.all(writes), createdCount > 1 ? `${createdCount} new shifts` : 'new shift', () => {
      if (createdCount > 1) showGreenToast(`✅ ${createdCount} shifts saved${includeWeekends ? '' : ' (Mon–Fri)'}${notifyShifts.length ? ' & operative notified' : ''}`);
      else if (draft) showGreenToast('✅ Draft shift saved (silent)');
      else if (notifyShifts.length) showGreenToast('✅ Shift saved & operative notified');
      else showGreenToast('✅ Shift saved');
      notifyShifts.forEach(sh => triggerShiftNotification(sh, '⚡ Live Shift Assigned').catch(console.warn));
    }, ops);
  }
}

// Shrinks big phone photos (typically 3-8MB) to a sensible size before uploading
async function compressImage(file, maxDim = 1800, quality = 0.82) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    return blob && blob.size < file.size ? blob : file;
  } catch (err) {
    return file; // e.g. a format the browser cannot decode - upload as it is
  }
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function uploadOnePhoto(file, index, siteId) {
  const blob = await compressImage(file);
  const id = 'photo_' + Date.now() + '_' + index + '_' + Math.floor(Math.random() * 1000);
  const baseName = (file.name || 'photo').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'photo';
  const filename = blob === file ? file.name : baseName + '.jpg';
  const photo = {
    id, site_id: String(siteId), uploader_id: currentUser.id, uploader_name: currentUser.full_name,
    filename, created_at: new Date().toISOString()
  };
  try {
    if (typeof firebase === 'undefined' || typeof firebase.storage !== 'function') throw new Error('Storage not loaded');
    const path = `site_files/${siteId}/${id}_${baseName}.jpg`;
    const up = await uploadSiteFile(path, blob);
    photo.file_url = up.url;
    photo.storage_bucket = up.bucket;
    photo.storage_path = path;
  } catch (err) {
    // Storage unavailable: keep a smaller copy in the database instead
    let small = await compressImage(file, 1200, 0.6);
    let dataUrl = await blobToDataURL(small);
    if (dataUrl.length > 950000) { small = await compressImage(file, 900, 0.5); dataUrl = await blobToDataURL(small); }
    if (dataUrl.length > 950000) throw new Error('Photo is too large to store');
    photo.data_url = dataUrl;
  }
  if (db) await db.collection('photos').doc(id).set(photo);
  if (!allPhotos.some(p => String(p.id) === id)) allPhotos.push(photo);
  return photo;
}

async function handlePhotoUpload(e) {
  const input = e.target;
  const files = Array.from(input.files || []).filter(f => /^image\//.test(f.type) || /\.(jpe?g|png|heic|heif|webp|gif)$/i.test(f.name));
  if (!files.length || !activeSiteId) { input.value = ''; return; }
  const siteId = activeSiteId;
  let done = 0, failed = 0, next = 0;
  showGreenToast(`⏳ Uploading ${files.length} photo${files.length > 1 ? 's' : ''}...`);

  // A few at a time so a big batch does not swamp the phone
  const worker = async () => {
    while (next < files.length) {
      const i = next++;
      try {
        await uploadOnePhoto(files[i], i, siteId);
        done++;
      } catch (err) {
        console.warn('Photo upload failed:', err);
        failed++;
      }
      showGreenToast(`⏳ Uploading photos ${done + failed} of ${files.length}...`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  input.value = '';
  deduplicatePhotos();
  saveLocalStorageData();
  showGreenToast(failed ? `📷 ${done} uploaded, ${failed} failed` : `📷 ${done} photo${done > 1 ? 's' : ''} uploaded`);
  if (failed) alert(`${failed} photo${failed > 1 ? 's' : ''} could not be uploaded. Please try those again.`);
  loadProjectPage(siteId);
}

const STORAGE_BUCKETS = ['gs://gvd-hub.firebasestorage.app'];
const MAX_SITE_FILE_MB = 30;

function getStorageForBucket(bucketUrl) {
  return firebase.app().storage(bucketUrl);
}

// Uploads to Firebase Storage, trying the project's possible default buckets in turn
async function uploadSiteFile(path, file) {
  let lastErr = null;
  for (const bucket of STORAGE_BUCKETS) {
    try {
      const ref = getStorageForBucket(bucket).ref(path);
      await ref.put(file);
      return { bucket, url: await ref.getDownloadURL() };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function handlePdfUpload(e) {
  const input = e.target;
  const file = input.files[0];
  if (!file || !activeSiteId) return;

  const lowerName = file.name.toLowerCase();
  const isPdf = lowerName.endsWith('.pdf') || file.type === 'application/pdf';
  const isExcel = /\.(xlsx|xlsm|xls|csv)$/.test(lowerName);
  if (!isPdf && !isExcel) {
    alert('Only PDF or Excel (.xlsx, .xls, .csv) files are accepted.');
    input.value = '';
    return;
  }
  if (file.size > MAX_SITE_FILE_MB * 1024 * 1024) {
    alert(`This file is ${(file.size / 1024 / 1024).toFixed(1)}MB. The limit is ${MAX_SITE_FILE_MB}MB.`);
    input.value = '';
    return;
  }

  const nextPdfId = 'pdf_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const newPdf = {
    id: nextPdfId,
    site_id: String(activeSiteId),
    uploader_id: currentUser.id,
    uploader_name: currentUser.full_name,
    filename: file.name,
    file_type: isPdf ? 'pdf' : 'excel',
    created_at: new Date().toISOString()
  };

  showGreenToast(`⏳ Uploading ${file.name} (${(file.size / 1024 / 1024).toFixed(1)}MB)...`);
  let storageError = null;
  try {
    if (typeof firebase === 'undefined' || typeof firebase.storage !== 'function') throw new Error('Firebase Storage is not loaded');
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const up = await uploadSiteFile(`site_files/${activeSiteId}/${nextPdfId}_${safeName}`, file);
    newPdf.file_url = up.url;
    newPdf.storage_bucket = up.bucket;
    newPdf.storage_path = `site_files/${activeSiteId}/${nextPdfId}_${safeName}`;
  } catch (err) {
    storageError = err;
  }

  if (storageError) {
    // Fall back to storing small files directly in the database
    if (file.size > 700 * 1024) {
      alert('Could not upload this file: ' + storageError.message + '\n\nFirebase Storage may not be switched on yet.');
      input.value = '';
      return;
    }
    newPdf.data_url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = evt => resolve(evt.target.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  if (db) {
    try {
      await db.collection('pdfs').doc(nextPdfId).set(newPdf);
    } catch (err) {
      alert('Could not save the file: ' + err.message);
      input.value = '';
      return;
    }
  }
  // The live database listener may already have added this file, so only add it if it is missing
  if (!allPdfs.some(p => String(p.id) === String(newPdf.id))) allPdfs.push(newPdf);
  saveLocalStorageData();
  input.value = '';
  showGreenToast(isPdf ? '📄 PDF document uploaded successfully!' : '📊 Excel file uploaded successfully!');
  loadProjectPage(activeSiteId);
}

async function handleSaveBranding(e) {
  e.preventDefault();
  const app_name = document.getElementById('settingsAppNameInput').value.trim();
  const logoFile = document.getElementById('settingsLogoInput').files[0];
  const includeManagement = document.getElementById('settingsIncludeManagementInput').checked;

  if (app_name) appSettings.app_name = app_name;
  appSettings.include_management_in_planning = includeManagement;

  if (logoFile) {
    const reader = new FileReader();
    reader.onload = async (evt) => {
      appSettings.logo_url = evt.target.result;
      if (db) await db.collection('settings').doc('app').set(appSettings);
      saveLocalStorageData();
      updateBrandingUI();
      alert('Settings & Branding updated successfully.');
    };
    reader.readAsDataURL(logoFile);
  } else {
    if (db) await db.collection('settings').doc('app').set(appSettings);
    saveLocalStorageData();
    updateBrandingUI();
    alert('Settings & Branding updated successfully.');
  }
}



function requestPushNotificationPermission() {
  if (!('Notification' in window)) {
    alert('This browser does not support notifications.');
    return;
  }

  Notification.requestPermission().then(permission => {
    if (permission === 'granted') {
      document.getElementById('pushStatusText').textContent = '✅ Push notifications active on this device.';
      document.getElementById('btnEnablePush').style.display = 'none';
      alert('Push notifications enabled successfully!');
    }
  });
}

function openModal(id) {
  document.getElementById(id).classList.add('active');
}
function closeModal(id) {
  document.getElementById(id).classList.remove('active');
}


// -------------------------------------------------------------------
// DIARY: moved to GVD Hub > Holidays / Calendar (Admin and above). Same `diary` records; this app only keeps the two small helpers below
// (other screens use them) and a button that opens the new app.
// -------------------------------------------------------------------
function diaryEsc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function diaryDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// -------------------------------------------------------------------
// TIME OFF (holiday / unavailable), set by Owners and Admins in GVD Hub > Holidays / Calendar and stored in `leave`.
// Management read it here only to refuse booking someone on a day they are away.
// -------------------------------------------------------------------
let allLeave = [];
let leaveUnsub = null;
function startLeaveSync() {
  if (leaveUnsub || !db || !currentUser || !isManagementUser(currentUser)) return;
  leaveUnsub = listenWithRetry('leave', onErr => db.collection('leave').onSnapshot(snapshot => {
    allLeave = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
    const el = document.getElementById('modalShift');
    if (el && el.classList.contains('active')) updateShiftBookedNote();
  }, onErr));
}
function stopLeaveSync() {
  if (leaveUnsub) leaveUnsub();
  leaveUnsub = null;
  allLeave = [];
}
// The leave record that stops this person working on this date and shift period ('all_day' | 'am' | 'pm'), or null. A half day (single day, am or pm) only blocks that half.
function leaveBlock(userId, date, period) {
  if (!userId || !date) return null;
  const per = period === 'am' || period === 'pm' ? period : 'all_day';
  return allLeave.find(r => {
    if (String(r.user_id) !== String(userId) || date < r.start || date > r.end) return false;
    const part = r.start === r.end && (r.part === 'am' || r.part === 'pm') ? r.part : 'full';
    return part === 'full' || per === 'all_day' || per === part;
  }) || null;
}
function leaveWhy(rec) {
  const half = rec.start === rec.end && rec.part === 'am' ? ' (morning)' : rec.start === rec.end && rec.part === 'pm' ? ' (afternoon)' : '';
  return `${rec.kind === 'holiday' ? 'on holiday' : 'unavailable'}${half}${rec.start === rec.end ? ' on ' + formatUKDate(rec.start) : ' from ' + formatUKDate(rec.start) + ' to ' + formatUKDate(rec.end)}`;
}
function leaveClashMessage(userId, hits) {   // hits: [{date, rec}]
  const u = allUsers.find(x => String(x.id) === String(userId));
  const name = u ? u.full_name : 'This person';
  const rec = hits[0].rec;
  const days = hits.length > 1 ? `\n\nDays affected: ${hits.map(h => formatUKDate(h.date)).join(', ')}` : '';
  return `NOT SAVED: ${name} is ${leaveWhy(rec)}${rec.reason ? ' (' + rec.reason + ')' : ''}, so cannot be booked then.${days}\n\nPick another person or date. If this is wrong, an Admin can change it in GVD Hub > Holidays / Calendar.`;
}


// -------------------------------------------------------------------
// USER ACCOUNT MODAL (Admin Settings)
// -------------------------------------------------------------------
function openUserModal(userId) {
  const user = allUsers.find(u => String(u.id) === String(userId));
  if (!user) return;
  document.getElementById('userModalId').value = user.id;
  document.getElementById('modalUserName').textContent = user.full_name;
  const contact = [];
  if (user.phone) contact.push(`<a href="tel:${diaryEsc(user.phone)}" style="color: var(--primary);">📞 ${diaryEsc(user.phone)}</a>`);
  if (user.email) contact.push(`<a href="mailto:${diaryEsc(user.email)}" style="color: var(--primary); word-break: break-all;">✉️ ${diaryEsc(user.email)}</a>`);
  document.getElementById('userModalContact').innerHTML = contact.join('');
  const emailInput = document.getElementById('userModalEmail');
  emailInput.value = user.email || '';
  emailInput.disabled = user.email === 'phil@gvdcontracts.com'; // the Owner account is recognised by this address
  document.getElementById('userModalPhone').value = user.phone || '';
  document.getElementById('userModalJob').value = user.job_title || (user.email === 'phil@gvdcontracts.com' ? 'Managing Director' : '');
  document.getElementById('userModalRole').value = user.role || 'Operative';
  document.getElementById('userModalStatus').value = user.status || 'Pending';
  document.getElementById('btnRemoveUser').disabled = String(user.id) === String(currentUser.id);
  document.getElementById('userModalColor').value = userColor(user);
  const rateGroup = document.getElementById('userModalRateGroup');
  rateGroup.style.display = isOwnerOrAdminUser(currentUser) ? '' : 'none';
  document.getElementById('userModalDayRate').value = financeRates[String(user.id)] != null ? financeRates[String(user.id)] : '';
  document.getElementById('userModalPayType').value = financePay[String(user.id)] || 'day';
  const hh0 = financeHourly[String(user.id)] || {};
  if (financePay[String(user.id)] === 'hourly') document.getElementById('userModalDayRate').value = hh0.rate != null ? hh0.rate : '';
  document.getElementById('userModalHours').value = hh0.hpd || 8;
  updateUserModalPayUi();

  // Login sharing is only offered for people who have never used the app
  const loginBox = document.getElementById('userModalLoginBox');
  const neverUsed = !hasUsedApp(user);
  loginBox.style.display = neverUsed ? '' : 'none';
  document.getElementById('userModalTempPw').value = String(user.full_name || '').trim();
  document.getElementById('userModalLoginState').textContent = user.must_change_password
    ? 'Temporary login is set. They will be asked to choose a new password when they first log in.'
    : 'Not set up yet.';
  openModal('modalUser');
}

async function handleSaveUserModal() {
  const user = allUsers.find(u => String(u.id) === document.getElementById('userModalId').value);
  if (!user) return;
  const newEmail = document.getElementById('userModalEmail').value.trim().toLowerCase();
  if (newEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) { alert('Please enter a valid email address.'); return; }
  if (newEmail && allUsers.some(u => String(u.id) !== String(user.id) && String(u.email || '').toLowerCase() === newEmail)) {
    alert('Another account already uses that email address.');
    return;
  }
  const updates = {
    ...(newEmail ? { email: newEmail } : {}),
    phone: document.getElementById('userModalPhone').value.trim(),
    job_title: document.getElementById('userModalJob').value.trim(),
    role: document.getElementById('userModalRole').value,
    status: document.getElementById('userModalStatus').value,
    color: document.getElementById('userModalColor').value
  };
  const rateRaw = document.getElementById('userModalDayRate').value;
  const payType = document.getElementById('userModalPayType').value;
  const hoursRaw = document.getElementById('userModalHours').value;
  const wasPending = user.status !== 'Active' && updates.status === 'Active';
  const btn = document.getElementById('btnSaveUser');
  const scrollY = window.scrollY;
  if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
  try {
    if (db) await db.collection('users').doc(String(user.id)).update(updates);
    Object.assign(user, updates);
    if (db && isOwnerOrAdminUser(currentUser)) {
      const rate = rateRaw === '' ? null : parseFloat(rateRaw);
      const rec = { user_id: String(user.id), pay_type: payType };
      if (payType === 'hourly') { rec.hourly_rate = isNaN(rate) ? null : rate; rec.hours_per_day = parseFloat(hoursRaw) || 8; }
      else rec.day_rate = isNaN(rate) ? null : rate;
      await db.collection('finance_rates').doc(String(user.id)).set(rec, { merge: true }).catch(console.warn);
    }
    try { saveLocalStorageData(); } catch (e) { console.warn(e); }
    closeModal('modalUser');
    showGreenToast(wasPending ? `✅ ${user.full_name} approved and saved` : `✅ Saved ${user.full_name}`);
    renderActiveView();
    window.scrollTo(0, scrollY);
  } catch (err) {
    alert('Save failed: ' + err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
  }
}

async function handleRemoveUserModal() {
  const userId = document.getElementById('userModalId').value;
  if (!confirm('Remove this user account? Historical shifts will be preserved.')) return;
  if (db) await db.collection('users').doc(String(userId)).delete();
  allUsers = allUsers.filter(u => String(u.id) !== String(userId));
  saveLocalStorageData();
  closeModal('modalUser');
  renderActiveView();
}


// -------------------------------------------------------------------
// LOGIN SHARING for people who have never used the app
// -------------------------------------------------------------------
// True if there is any sign this person has used the app: a recorded login, a subscribed phone,
// an opened shift, an uploaded photo/file, or a PO.
let pushUserIds = new Set();
let pushIdsLoadedAt = 0;

async function loadPushUserIds() {
  if (!db || Date.now() - pushIdsLoadedAt < 60000) return;
  pushIdsLoadedAt = Date.now();
  try {
    const snap = await db.collectionGroup('subscriptions').get();
    const ids = new Set(snap.docs.map(d => String(d.data().user_id || d.ref.parent.parent.id)));
    const changed = ids.size !== pushUserIds.size || Array.from(ids).some(id => !pushUserIds.has(id));
    pushUserIds = ids;
    if (changed) renderActiveView();
  } catch (err) {
    console.warn('Could not read push subscriptions:', err);
  }
}

function hasUsedApp(user) {
  const id = String(user.id);
  if (user.last_login_at || user.last_active_at) return true;
  if (pushUserIds.has(id)) return true;
  if (allShifts.some(sh => String(sh.operative_id) === id && sh.seen_at)) return true;
  if (allPhotos.some(p => String(p.uploader_id) === id)) return true;
  if (allPdfs.some(f => String(f.uploader_id) === id)) return true;
  if (allPOs.some(po => String(po.requested_by_id) === id)) return true;
  return false;
}

// Remember each time someone opens the app (at most every 6 hours) so this stays accurate
function touchLastActive() {
  if (!db || !currentUser) return;
  const key = 'gvd_last_touch_' + currentUser.id;
  try {
    if (Date.now() - parseInt(localStorage.getItem(key) || '0', 10) < 6 * 3600 * 1000) return;
    localStorage.setItem(key, String(Date.now()));
  } catch (e) {}
  currentUser.last_active_at = new Date().toISOString();
  db.collection('users').doc(String(currentUser.id)).update({ last_active_at: currentUser.last_active_at }).catch(console.warn);
}

function buildLoginMessage(user, tempPw) {
  const first = String(user.full_name || '').split(' ')[0];
  return `Hi ${first},\n\nYour GVD LIVE login:\nWebsite: ${window.location.origin}\nEmail: ${user.email}\nTemporary password: ${tempPw}\n\nThe first time you log in you will be asked to choose your own password.`;
}

async function applyTempLogin(user, tempPw) {
  // The server stores only a hash of the temporary password; it is never kept in the user record
  await callFn('adminSetTempPassword', { userId: String(user.id), tempPassword: tempPw });
  user.must_change_password = true;
  saveLocalStorageData();
}

async function userModalShareLogin(mode) {
  const user = allUsers.find(u => String(u.id) === document.getElementById('userModalId').value);
  if (!user) return;
  const tempPw = document.getElementById('userModalTempPw').value.trim();
  if (tempPw.length < 3) { alert('Enter a temporary password (at least 3 characters).'); return; }
  if (hasUsedApp(user)) { alert('This person has already used the app, so their password was not changed.'); return; }
  if (!user.must_change_password && !confirm(`This will set ${user.full_name}'s password to "${tempPw}" and make them choose a new one at first login. Continue?`)) return;
  try { await applyTempLogin(user, tempPw); } catch (err) { alert('Could not set the temporary password: ' + err.message); return; }
  document.getElementById('userModalLoginState').textContent = 'Temporary login is set. They will be asked to choose a new password when they first log in.';
  const msg = buildLoginMessage(user, tempPw);
  if (mode === 'email') {
    window.location.href = `mailto:${encodeURIComponent(user.email)}?subject=${encodeURIComponent('Your GVD LIVE login')}&body=${encodeURIComponent(msg)}`;
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(msg).then(() => showGreenToast('Login details copied')).catch(() => prompt('Copy these login details:', msg));
  } else {
    prompt('Copy these login details:', msg);
  }
}


// -------------------------------------------------------------------
// PURCHASE ORDERS (merchant PO numbers, logged against the site)
// Numbers look like PO-38392-004 (site number + running count for that site).
// Operatives see only their own POs; Owners/Admins/Managers see all and track status.
// -------------------------------------------------------------------
let allPOs = [];
let poUnsub = null;
let poModalSiteId = null;
let lastPONumber = '';

function startPOSync() {
  if (poUnsub || !db || !currentUser) return;
  const col = db.collection('purchase_orders');
  const query = isManagementUser(currentUser) ? col : col.where('requested_by_id', '==', String(currentUser.id));
  poUnsub = listenWithRetry('purchase_orders', onErr => query.onSnapshot(snapshot => {
    allPOs = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
    if (activeSiteId) {
      const site = allSites.find(s => parseInt(s.id) === parseInt(activeSiteId));
      if (site) { renderPOTab(site); renderSiteFinance(site); }
    }
    refreshFinanceViews();
    fsMarkReady('pos');
  }, onErr));
}

function stopPOSync() {
  if (poUnsub) poUnsub();
  poUnsub = null;
  allPOs = [];
  fsReady.delete('pos');
}

function formatPounds(v) {
  const n = parseFloat(v);
  return isNaN(n) ? '' : '£' + n.toFixed(2);
}

function renderPOTab(site) {
  const host = document.getElementById('poTabContainer');
  if (!host || !currentUser) return;
  if (isTypingIn('poTabContainer')) { uiRefreshPending = true; return; }
  const isMgr = isManagementUser(currentUser);
  const list = allPOs
    .filter(po => String(po.site_id) === String(site.id))
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));

  const liveTotal = key => list.filter(po => po.status !== 'Cancelled').reduce((sum, po) => sum + (parseFloat(po[key]) || 0), 0);
  const totalsHtml = isMgr && list.length
    ? `<p style="color: var(--text-muted); font-size: 0.85rem; margin-bottom: 12px;">${list.filter(po => po.status !== 'Cancelled').length} active POs · Estimated ${formatPounds(liveTotal('est_value')) || '£0.00'} · Invoiced ${formatPounds(liveTotal('invoice_value')) || '£0.00'}</p>`
    : '';

  const itemsHtml = list.length === 0
    ? '<p style="color: var(--text-muted);">No purchase orders for this site yet.</p>'
    : list.map(po => {
        const cancelled = po.status === 'Cancelled';
        const mgrControls = isMgr ? `
          <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; align-items: center;">
            <select class="form-control po-status" data-po="${diaryEsc(po.id)}" style="width: auto; min-height: 32px; padding: 2px 8px; font-size: 0.85rem;">
              ${['Requested', 'Collected', 'Invoiced', 'Cancelled'].map(st => `<option value="${st}"${po.status === st ? ' selected' : ''}>${st}</option>`).join('')}
            </select>
            <input type="text" inputmode="decimal" autocomplete="off" step="0.01" min="0" class="form-control po-invoice" data-po="${diaryEsc(po.id)}" value="${po.invoice_value != null ? po.invoice_value : ''}" placeholder="Invoice £" style="width: 120px; min-height: 32px; padding: 2px 8px; font-size: 0.85rem;">
          </div>` : `<div style="font-size: 0.8rem; color: var(--text-muted); margin-top: 4px;">Status: ${diaryEsc(po.status || 'Requested')}</div>`;
        return `<div class="diary-agenda-item" style="cursor: default;${cancelled ? ' opacity: 0.55;' : ''}">
          <div style="display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
            <strong style="font-size: 1.05rem;">${diaryEsc(po.po_number)}</strong>
            <span style="color: var(--text-muted); font-size: 0.85rem;">${diaryEsc(formatUKDateTime(po.created_at) || '')}</span>
          </div>
          <div style="margin-top: 2px;"><strong>${diaryEsc(po.merchant)}</strong>${po.est_value != null ? ' · est. ' + diaryEsc(formatPounds(po.est_value)) : ''}</div>
          <div style="font-size: 0.9rem; margin-top: 2px;">${diaryEsc(po.description)}</div>
          <div style="font-size: 0.8rem; color: var(--text-muted); margin-top: 2px;">Requested by ${diaryEsc(po.requested_by_name || 'Unknown')}</div>
          ${po.invoice_no ? `<div style="font-size: 0.8rem; margin-top: 2px;">🧾 Invoice ${diaryEsc(po.invoice_no)}${po.invoice_value != null ? ' · ' + diaryEsc(formatPounds(po.invoice_value)) + ' ex VAT' : ''}${po.invoice_gross != null ? ' (' + diaryEsc(formatPounds(po.invoice_gross)) + ' inc VAT)' : ''}</div>` : ''}
          ${mgrControls}
        </div>`;
      }).join('');

  host.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;">
      <p style="color: var(--text-muted);">${isMgr ? 'All purchase orders raised for this site' : 'Your purchase orders for this site'}</p>
      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button type="button" class="btn btn-primary btn-sm" id="btnNewPO">🧾 Request PO number</button>
      </div>
    </div>
    ${totalsHtml}
    ${itemsHtml}`;

  host.querySelector('#btnNewPO').onclick = () => openPOModal(parseInt(site.id));
  host.querySelectorAll('.po-status').forEach(sel => sel.addEventListener('change', () => updatePO(sel.dataset.po, { status: sel.value })));
  host.querySelectorAll('.po-invoice').forEach(inp => inp.addEventListener('change', () => {
    const v = parseFloat(inp.value);
    updatePO(inp.dataset.po, { invoice_value: isNaN(v) ? null : v });
  }));
}

async function updatePO(id, fields) {
  if (!db || !isManagementUser(currentUser)) return;
  await db.collection('purchase_orders').doc(String(id)).update(fields).catch(err => alert('Could not save: ' + err.message));
}

// Merchants to suggest on a new PO. The saved names are messy (invoice reading, typos, people, items), so only real merchants are offered:
// the known suppliers below, however they were spelt, plus any other name typed by hand on 3 or more orders that is not a person.
const KNOWN_MERCHANTS = [
  ['Travis Perkins', /^(travis|travs|t\.avis)\b/i], ['Jewson', /^(jewson|stark building)/i], ['Pochin', /^pochin/i], ['Howdens', /^howd/i],
  ['City Plumbing', /^city\s*plumb/i], ['AKW', /^(akw|awk)\b/i], ['Johnson Tiles', /^johnson/i], ['Eurocell', /^eurocell/i],
  ['Jones & Shuffs', /^jones\s*(&|and)\s*shuf/i], ['Select A Skip', /^select\s*a\s*skip/i], ['MKM', /^mkm\b/i], ['AIB Solutions', /^aib\b/i],
  ['NRCH Facilities Management', /^nrch/i], ['PPG Architectural Coatings', /^ppg\b/i], ['HSS', /^hss\b/i], ['Avonside', /^avonside/i], ['MEC', /^mec\b/i],
  ['Alugutters', /^alugutter/i], ['Dunham Bathroom', /^dunham/i], ['Jim Wise Reclamation', /^jim\s*wise/i]
];
const NOT_MERCHANTS = /^(unknown( merchant)?|invoice|materials?|electric(al)?|labour|misc|other|n\/?a|test)$/i;
function merchantSuggestions(pos, users) {
  const squash = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const people = new Set((users || []).map(u => squash(u.full_name)).filter(Boolean));
  const known = {}, other = {};
  pos.forEach(po => {
    const raw = String(po.merchant || '').replace(/\s+/g, ' ').trim();
    if (!raw) return;
    const hit = KNOWN_MERCHANTS.find(([, rx]) => rx.test(raw));
    if (hit) { known[hit[0]] = (known[hit[0]] || 0) + 1; return; }
    if (String(po.po_number || '').startsWith('INV-')) return;   // made from an emailed invoice, not typed by anyone
    if (NOT_MERCHANTS.test(raw) || people.has(squash(raw)) || /£|sort code|account|invoice|total/i.test(raw)) return;
    const e = other[squash(raw)] || (other[squash(raw)] = { name: raw, n: 0 });
    e.n++;
  });
  return Object.entries(known).map(([name, n]) => ({ name, n })).concat(Object.values(other).filter(e => e.n >= 3))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).map(e => e.name);
}

function openPOModal(siteId) {
  const site = allSites.find(s => parseInt(s.id) === parseInt(siteId));
  if (!site) return;
  poModalSiteId = siteId;
  document.getElementById('poSiteLine').textContent = `${formatSiteId(site.id)} - ${site.address}`;
  document.getElementById('poForm').style.display = '';
  document.getElementById('poResult').style.display = 'none';
  document.getElementById('poMerchantInput').value = '';
  document.getElementById('poDescInput').value = '';
  document.getElementById('poValueInput').value = '';
  document.getElementById('btnSubmitPO').disabled = false;
  document.getElementById('btnSubmitPO').textContent = 'Get PO Number';
  const merchants = merchantSuggestions(allPOs, allUsers);
  document.getElementById('poMerchantList').innerHTML = merchants.map(m => `<option value="${diaryEsc(m)}"></option>`).join('');
  openModal('modalPO');
}

async function handleRequestPO(e) {
  e.preventDefault();
  const site = allSites.find(s => parseInt(s.id) === parseInt(poModalSiteId));
  if (!site || !db || !currentUser) { alert('Not connected - please try again.'); return; }
  const btn = document.getElementById('btnSubmitPO');
  btn.disabled = true;
  btn.textContent = 'Getting number...';
  try {
    // A per-site counter in a transaction so two people can never get the same number
    const counterRef = db.collection('po_counters').doc(String(site.id));
    const seq = await db.runTransaction(async tx => {
      const snap = await tx.get(counterRef);
      const n = snap.exists ? (snap.data().next || 1) : 1;
      tx.set(counterRef, { next: n + 1 });
      return n;
    });
    const poNumber = `PO-${site.id}-${String(seq).padStart(3, '0')}`;
    const value = parseFloat(document.getElementById('poValueInput').value);
    const po = {
      po_number: poNumber,
      seq,
      site_id: String(site.id),
      site_address: site.address,
      requested_by_id: String(currentUser.id),
      requested_by_name: currentUser.full_name,
      merchant: document.getElementById('poMerchantInput').value.trim(),
      description: document.getElementById('poDescInput').value.trim(),
      est_value: isNaN(value) ? null : value,
      invoice_value: null,
      status: 'Requested',
      created_at: new Date().toISOString()
    };
    await db.collection('purchase_orders').doc(poNumber).set(po);
    lastPONumber = poNumber;
    document.getElementById('poForm').style.display = 'none';
    document.getElementById('poResult').style.display = '';
    document.getElementById('poResultNumber').textContent = poNumber;
    document.getElementById('poResultDetail').textContent = `${po.merchant} · ${site.address}`;
  } catch (err) {
    alert('Could not create the PO: ' + err.message);
    btn.disabled = false;
    btn.textContent = 'Get PO Number';
  }
}

function copyPONumber() {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(lastPONumber).then(() => showGreenToast('PO number copied')).catch(() => prompt('Copy this PO number:', lastPONumber));
  } else {
    prompt('Copy this PO number:', lastPONumber);
  }
}


// -------------------------------------------------------------------
// IN-APP FILE VIEWER: PDFs and images open inside the app with a Back button (also the phone's back gesture),
// so nobody is left in a document with no way out. Falls back to opening the file normally if it cannot be shown here.
// -------------------------------------------------------------------
let fvState = null;   // { zoom, pdf, token }

function fileViewerKind(name) {
  if (/\.pdf$/i.test(name || '')) return 'pdf';
  if (/\.(png|jpe?g|gif|webp|heic)$/i.test(name || '')) return 'image';
  return '';
}

function ensureFileViewer() {
  let v = document.getElementById('fileViewer');
  if (v) return v;
  v = document.createElement('div');
  v.id = 'fileViewer';
  v.className = 'file-viewer';
  v.style.display = 'none';
  v.setAttribute('role', 'dialog');
  v.setAttribute('aria-modal', 'true');
  v.innerHTML = `<div class="fv-bar">
      <button type="button" id="fvBack" class="fv-back" aria-label="Back">&#8249; Back</button>
      <div id="fvTitle" class="fv-title"></div>
      <button type="button" id="fvZoomOut" class="fv-act" aria-label="Zoom out">&minus;</button>
      <button type="button" id="fvZoomIn" class="fv-act" aria-label="Zoom in">+</button>
      <a id="fvOpen" class="fv-act" target="_blank" rel="noopener">Open</a>
    </div>
    <div id="fvBody" class="fv-body"></div>`;
  document.body.appendChild(v);
  document.getElementById('fvBack').addEventListener('click', () => closeFileViewer(false));
  document.getElementById('fvZoomIn').addEventListener('click', () => { if (fvState) { fvState.zoom = Math.min(3, +(fvState.zoom + 0.5).toFixed(1)); applyFileViewerZoom(); } });
  document.getElementById('fvZoomOut').addEventListener('click', () => { if (fvState) { fvState.zoom = Math.max(1, +(fvState.zoom - 0.5).toFixed(1)); applyFileViewerZoom(); } });
  return v;
}

function closeFileViewer(fromPop) {
  const v = document.getElementById('fileViewer');
  if (!v || v.style.display === 'none') return;
  v.style.display = 'none';
  document.body.classList.remove('fv-open');
  document.getElementById('fvBody').innerHTML = '';
  if (fvState && fvState.pdf && fvState.pdf.destroy) fvState.pdf.destroy().catch(() => {});
  fvState = null;
  if (!fromPop && history.state && history.state.fileViewer) history.back();
}

async function openFileViewer(url, filename) {
  const kind = fileViewerKind(filename);
  if (!kind) { window.open(url, '_blank'); return; }
  const v = ensureFileViewer();
  const body = document.getElementById('fvBody');
  document.getElementById('fvTitle').textContent = filename || 'File';
  const openLink = document.getElementById('fvOpen');
  openLink.href = url;
  v.style.display = 'flex';
  document.body.classList.add('fv-open');
  body.innerHTML = '<div class="fv-msg">Loading…</div>';
  body.scrollTop = 0;
  try { history.pushState({ fileViewer: true }, ''); } catch (e) { /* the Back button still works */ }
  const token = {};
  fvState = { zoom: 1, pdf: null, token };
  const fail = () => { if (fvState && fvState.token === token) body.innerHTML = `<div class="fv-msg">This file could not be shown here.<br><br><a href="${url}" target="_blank" rel="noopener">Open it in the browser</a></div>`; };
  try {
    if (kind === 'image') {
      body.innerHTML = `<img class="fv-img" alt="" src="${url}">`;
      applyFileViewerZoom();
      return;
    }
    const pdfjs = await loadPdfJs();
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await res.arrayBuffer()) }).promise;
    if (!fvState || fvState.token !== token) { doc.destroy().catch(() => {}); return; }
    fvState.pdf = doc;
    body.innerHTML = '<div class="fv-pages" id="fvPages"></div>';
    const pages = document.getElementById('fvPages');
    for (let i = 1; i <= doc.numPages; i++) {
      const canvas = document.createElement('canvas');
      canvas.className = 'fv-page';
      canvas.dataset.page = String(i);
      pages.appendChild(canvas);
    }
    applyFileViewerZoom();
  } catch (e) {
    console.warn('File viewer:', e && e.message);
    fail();
  }
}

// Sizes every page to the screen width times the zoom, and draws the pages near the screen
let fvObserver = null;
async function applyFileViewerZoom() {
  if (!fvState) return;
  const body = document.getElementById('fvBody');
  const z = fvState.zoom;
  const img = body.querySelector('img.fv-img');
  if (img) { img.style.width = (z * 100) + '%'; return; }
  const doc = fvState.pdf, pages = document.getElementById('fvPages');
  if (!doc || !pages) return;
  const token = fvState.token;
  const width = Math.max(200, (body.clientWidth - 16) * z);
  pages.style.width = width + 'px';
  if (fvObserver) fvObserver.disconnect();
  const first = await doc.getPage(1);
  const base = first.getViewport({ scale: 1 });
  const ratio = base.height / base.width;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  pages.querySelectorAll('canvas').forEach(cv => {
    cv.dataset.done = '';
    cv.style.width = width + 'px';
    cv.style.height = Math.round(width * ratio) + 'px';
  });
  fvObserver = new IntersectionObserver(entries => {
    entries.forEach(async en => {
      const cv = en.target;
      if (!en.isIntersecting || cv.dataset.done === '1' || !fvState || fvState.token !== token) return;
      cv.dataset.done = '1';
      try {
        const page = await doc.getPage(parseInt(cv.dataset.page));
        const vp0 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: (width / vp0.width) * dpr });
        cv.width = Math.floor(vp.width);
        cv.height = Math.floor(vp.height);
        cv.style.height = Math.round(width * (vp0.height / vp0.width)) + 'px';
        await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      } catch (e) { cv.dataset.done = ''; }
    });
  }, { root: body, rootMargin: '600px 0px' });
  pages.querySelectorAll('canvas').forEach(cv => fvObserver.observe(cv));
}

function setupFileViewer() {
  window.addEventListener('popstate', () => closeFileViewer(true));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeFileViewer(false); });
  // Any link marked data-fileview opens here instead of leaving the app
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('a[data-fileview]');
    if (!a || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    openFileViewer(a.getAttribute('href'), a.dataset.name || '');
  });
}

// -------------------------------------------------------------------
// INVOICE IMPORT (Owner / Admin / Manager). Reads a text PDF in the browser (pdf.js, free),
// finds the PO reference or delivery address, and the price excluding VAT, then the person confirms.
// -------------------------------------------------------------------
let pdfJsPromise = null;

function loadPdfJs() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
  if (!pdfJsPromise) {
    pdfJsPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = '/pdf.min.js';
      el.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      };
      el.onerror = () => reject(new Error('Could not load the PDF reader'));
      document.head.appendChild(el);
    });
  }
  return pdfJsPromise;
}

async function extractPdfLines(file) {
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const lines = [];
  // Every page is read, in order, so totals printed on page 2, 3... are found too
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const items = content.items.filter(it => it.str && it.str.trim()).map(it => ({ x: it.transform[4], y: it.transform[5], str: it.str }))
      .sort((p, q) => q.y - p.y || p.x - q.x);
    // Text whose baseline is within a few points sits on the same printed line
    const rows = [];
    items.forEach(it => {
      const row = rows.find(r => Math.abs(r.y - it.y) <= 3);
      if (row) row.items.push(it); else rows.push({ y: it.y, items: [it] });
    });
    // typed-in form fields (our operative invoice template) are not part of the page text: read them and put them on the line of their label
    try {
      const annots = await page.getAnnotations();
      annots.forEach(a => {
        if (a.subtype !== 'Widget' || typeof a.fieldValue !== 'string' || !a.fieldValue.trim() || !a.rect) return;
        let v = a.fieldValue.trim();
        if (/^(rate|amount|net_total|total_vat|invoice_total)/.test(a.fieldName || '') && /^[£\s]*\d[\d,]*(\.\d{1,2})?$/.test(v)) v = '£' + parseFloat(v.replace(/[£,\s]/g, '')).toFixed(2);
        const y = a.rect[1] + 4;
        const row = rows.find(r => Math.abs(r.y - y) <= 3);
        if (row) row.items.push({ x: a.rect[0], y, str: v }); else rows.push({ y, items: [{ x: a.rect[0], y, str: v }] });
      });
    } catch (e) { /* plain PDF */ }
    rows.sort((p, q) => q.y - p.y).forEach(r => {
      const text = r.items.sort((p, q) => p.x - q.x).map(x => x.str).join(' ').replace(/\s+/g, ' ').trim();
      if (text) lines.push(text);
    });
  }
  return lines;
}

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

  let net = findAmount([/total goods/i, /total\s*(ex|excl)/i, /sub\s*-?\s*total/i, /net\s*(total|amount|value)/i, /goods\s*(value|total)?\s*:/i]);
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
  const invNo = ((text.match(/invoice\s*(?:no|number|#)\.?\s*:?\s*([A-Z0-9][A-Z0-9\/\-]{2,})/i)) || [])[1] || null;
  const dateMatch = text.match(/invoice\s*(?:\/\s*tax\s*)?date[^0-9\n]*(\d{2})\/(\d{2})\/(\d{4})/i);
  const date = dateMatch ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : null;
  // supplier name: the company named beside its VAT number, else the bank 'Account Name' with the bank details cut off
  let merchant = ((text.match(/^\s*([A-Z][A-Za-z&' .-]+?(?:Ltd|Limited|LLP|PLC))\s+VAT\s*Reg/im)) || [])[1] || null;
  if (!merchant) merchant = ((text.match(/Account Name:\s*(.+?)\s*\.?\s*$/im)) || [])[1] || null;
  if (merchant) merchant = merchant.replace(/\s+(Sort\s*Code|Account\b|Bank\b|Invoice\b|Tax\s*Date|VAT\b|Registered)\b.*$/i, '').trim() || null;
  if (!merchant) merchant = ((text.match(/([A-Z][A-Za-z&' ]+(?:Limited|Ltd|LLP|PLC))\.?\s*Registered/)) || [])[1] || null;

  // Delivery block text used for matching the job by address
  const deliverIdx = lines.findIndex(l => /deliver(y)?\s*to/i.test(l));
  const deliverText = deliverIdx >= 0 ? lines.slice(deliverIdx, deliverIdx + 8).join(' ') : text;

  return { net, vat, gross, netEstimated, totalsAgree, po: po ? po.toUpperCase() : null, invNo: invNo || standaloneNo, date, merchant, deliverText, rawText: text, lines, hasText: text.length > 40 };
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

// Suggest jobs from partial addresses: "Meaford" on an invoice should point at "18 Meaford Road, ...".
// Words that most jobs share (road, town, county) count for little; a street name that only a few jobs share counts a lot.
const ADDRESS_STOPWORDS = new Set(['road', 'rd', 'street', 'st', 'lane', 'ln', 'avenue', 'ave', 'close', 'drive', 'dr', 'way', 'court', 'crescent', 'grove', 'place', 'the', 'and', 'on', 'of', 'flat', 'unit', 'house', 'farm']);
function addressWords(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
}
function wordsClose(a, b) {
  if (a === b) return true;
  if (a.length < 6 || b.length < 6 || Math.abs(a.length - b.length) > 1) return false;
  // one letter out (typo / OCR slip)
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}
function suggestSites(text, sites, limit = 3) {
  const textWords = addressWords(text);
  if (!textWords.length || !sites.length) return [];
  const textSet = new Set(textWords);
  const siteWords = sites.map(site => ({
    site,
    words: Array.from(new Set(addressWords(site.address).filter(w => w.length > 2 && !/^\d+$/.test(w) && !ADDRESS_STOPWORDS.has(w) && !/^[a-z]{1,2}\d{1,2}[a-z]?$|^\d[a-z]{2}$/.test(w)))),
    numbers: addressWords(site.address).filter(w => /^\d{1,4}[a-z]?$/.test(w))
  }));
  const df = {};
  siteWords.forEach(sw => sw.words.forEach(w => { df[w] = (df[w] || 0) + 1; }));
  const out = [];
  siteWords.forEach(sw => {
    let score = 0; const hits = [];
    sw.words.forEach(w => {
      const weight = Math.log(1 + sites.length / df[w]) - Math.log(2);
      if (weight <= 0.3) return;
      const found = textSet.has(w) || (w.length >= 6 && textWords.some(t => wordsClose(t, w)));
      if (found) { score += weight; hits.push(w); }
    });
    if (!hits.length) return;
    // "18 meaford" beats a bare "meaford"
    const numberNextToStreet = sw.numbers.some(n => hits.some(h => textWords.some((t, i) => t === n && (textWords[i + 1] === h || textWords[i - 1] === h))));
    if (numberNextToStreet) score += 2;
    out.push({ site: sw.site, score, hits, exactNumber: numberNextToStreet });
  });
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

// An operative's weekly invoice often lists several jobs. Pull out "address ... £amount" lines and group them by job.
function parseAllocations(parsed) {
  const sites = allSites.filter(s => !s.is_archived);
  const bySite = new Map();
  (parsed.lines || []).forEach(line => {
    if (/total|vat|sub\s*-?total|balance|amount due|retention|cis|deduct/i.test(line)) return;
    const amts = [...line.matchAll(/(?:£\s*)?(\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2})\b/g)];
    if (!amts.length) return;
    const amount = parseFloat(amts[amts.length - 1][1].replace(/,/g, ''));
    if (!(amount > 0)) return;
    const g = suggestSites(line, sites, 1)[0];
    if (!g || g.score < 1) return;
    bySite.set(String(g.site.id), Math.round(((bySite.get(String(g.site.id)) || 0) + amount) * 100) / 100);
  });
  return Array.from(bySite.entries()).map(([siteId, net]) => ({ siteId, net }));
}

function mondayOfISO(iso) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return diaryDateKey(d);
}
// Week the invoice covers: "week ending 18/10/2026" if it says so, otherwise the week before the invoice date
function guessInvoiceWeek(parsed) {
  const m = String(parsed.rawText || '').match(/(?:week\s*ending|w\/e|w\.e\.?|week\s*commencing|w\/c)\s*:?\s*(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/i);
  if (m) {
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    const iso = `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    if (!isNaN(new Date(iso))) return /commenc|w\/c/i.test(m[0]) ? mondayOfISO(iso) : mondayOfISO(addDaysISO(iso, -6));
  }
  const base = parsed.date || diaryDateKey(new Date());
  return addDaysISO(mondayOfISO(base), -7);
}

// ---- Batch import ----
let invBatch = [];

const OVERHEAD_SITE = { id: 'overhead', address: 'Overhead / general (no job)' };
function invSiteById(id) { return String(id) === OVERHEAD_SITE.id ? OVERHEAD_SITE : allSites.find(s => String(s.id) === String(id)); }

function invSiteOptions(selectedId, includeArchived = false) {
  return `<option value="">Choose job...</option><option value="${OVERHEAD_SITE.id}"${String(selectedId) === OVERHEAD_SITE.id ? ' selected' : ''}>🏢 ${OVERHEAD_SITE.address}</option>` + allSites.filter(x => includeArchived || !x.is_archived || String(x.id) === String(selectedId))
    .map(x => `<option value="${diaryEsc(x.id)}"${String(x.id) === String(selectedId) ? ' selected' : ''}>${diaryEsc(x.address)}${x.is_archived ? ' (archived)' : ''}</option>`).join('');
}

function invPoOptions(siteId, selectedPo) {
  const pos = allPOs.filter(po => String(po.site_id) === String(siteId) && po.status !== 'Cancelled')
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  return `<option value="">➕ No PO - record as new invoice</option>` + pos.map(po =>
    `<option value="${diaryEsc(po.po_number)}"${po.po_number === selectedPo ? ' selected' : ''}>${diaryEsc(po.po_number)} - ${diaryEsc(po.merchant)} - ${diaryEsc(String(po.description || '').slice(0, 30))}</option>`).join('');
}

// Why an invoice looks like a repeat (or '' if it does not): already imported, or twice in this batch
function invDuplicateReason(it) {
  const no = String(it.invNo || '').trim().toLowerCase();
  const inRegister = allPdfs.filter(f => f.file_type === 'invoice');
  const weekDiffers = f => it.contractorId && isLabourInvoice(f) && it.week && f.week_start && f.week_start !== it.week;   // a labour invoice for another week is not a repeat
  if (no && inRegister.some(f => String(f.invoice_no || '').trim().toLowerCase() === no && !weekDiffers(f))) return 'invoice number already imported';
  if (inRegister.some(f => f.filename === it.file.name && (it.net == null || Math.abs((parseFloat(f.invoice_net) || 0) - it.net) < 0.005))) return 'this file was already imported';
  if (it.net != null && it.gross != null && inRegister.some(f => !f.dup_dismissed && !weekDiffers(f) && Math.abs((parseFloat(f.invoice_net) || 0) - it.net) < 0.005 && Math.abs((parseFloat(f.invoice_gross) || 0) - it.gross) < 0.005 && (!it.date || !f.invoice_date || f.invoice_date === it.date))) return 'same amounts and date as an invoice already imported';
  const others = invBatch.filter(o => o !== it && o.status !== 'error');
  if (no && others.some(o => String(o.invNo || '').trim().toLowerCase() === no)) return 'same invoice number appears twice in this batch';
  if (others.some(o => o.file.name === it.file.name && o.file.size === it.file.size)) return 'same file added twice in this batch';
  return '';
}

function analyseInvoice(parsed) {
  const matchedPo = parsed.po ? allPOs.find(po => String(po.po_number).toUpperCase() === parsed.po) : null;
  let site = matchedPo ? allSites.find(s => String(s.id) === String(matchedPo.site_id)) : null;
  let how = matchedPo ? `✅ PO ${matchedPo.po_number} found on the invoice` : '';
  if (!site) {
    site = matchSiteByAddress(parsed.deliverText, allSites.filter(s => !s.is_archived));
    if (site) how = `📍 No PO number found - matched from the delivery address`;
  }
  if (!site) {
    const guess = suggestSites((parsed.deliverText || '') + ' ' + (parsed.rawText || ''), allSites.filter(s => !s.is_archived), 1)[0];
    how = parsed.po ? `⚠️ ${parsed.po} is on the invoice but not in the app - choose the job` : '⚠️ No PO number or matching address found - choose the job';
    if (guess) { site = guess.site; how = `🤔 Could be ${guess.site.address} (invoice mentions "${guess.hits.join(', ')}") - check it`; return { matchedPo, site, how, duplicate: false, confident: false }; }
  }
  const duplicate = false; // worked out by invDuplicateReason() so it also catches repeats inside the same batch
  const priceOk = parsed.net != null && parsed.hasText;
  const confident = !!site && priceOk && parsed.totalsAgree && !parsed.netEstimated;
  return { matchedPo, site, how, duplicate, confident };
}

async function handleInvoiceBatchPicked(e) {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  document.getElementById('invBatchReading').style.display = '';
  invBatch = [];
  for (const file of files) {
    const item = { key: 'b' + Date.now() + Math.random().toString(36).slice(2, 6), file, status: 'ready', message: '' };
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      item.status = 'error'; item.message = 'Not a PDF';
    } else if (file.size > MAX_SITE_FILE_MB * 1024 * 1024) {
      item.status = 'error'; item.message = `Over ${MAX_SITE_FILE_MB}MB`;
    } else {
      let parsed;
      try { parsed = parseInvoiceText(await extractPdfLines(file), allPOs); }
      catch (err) { parsed = { net: null, vat: null, gross: null, po: null, invNo: null, merchant: null, date: null, deliverText: '', hasText: false }; }
      const a = analyseInvoice(parsed);
      Object.assign(item, {
        parsed, how: a.how, confident: a.confident,
        siteId: a.site ? String(a.site.id) : '', poNumber: a.matchedPo ? a.matchedPo.po_number : '',
        net: parsed.net, vat: parsed.vat, gross: parsed.gross, invNo: parsed.invNo || '',
        merchant: parsed.merchant || (a.matchedPo ? a.matchedPo.merchant : '') || '', date: parsed.date || '',
        selected: false,
        contractorId: suggestContractor((parsed.merchant || '') + ' ' + ((String(parsed.rawText || '').match(/Operative:\s*([^\n]+)/i) || [])[1] || '')),
        week: guessInvoiceWeek(parsed),
        splits: (() => { const al = parseAllocations(parsed); return al.length >= 2 ? al : null; })(),
        _single: (() => { const al = parseAllocations(parsed); return al.length === 1 ? al[0].siteId : ''; })(),
        priceNote: !parsed.hasText ? 'Looks like a scan/photo - type the price in.' : parsed.net == null ? 'Price not found - type it in.'
          : parsed.netEstimated ? 'Net price estimated from the total - check it.' : parsed.totalsAgree ? '' : 'Check the amounts.'
      });
    }
    if (!item.siteId && item._single && !item.splits) item.siteId = item._single;
    invBatch.push(item);
  }
  document.getElementById('invBatchReading').style.display = 'none';
  e.target.value = '';
  invBatch.forEach(it => {
    if (it.status !== 'ready') return;
    it.duplicateReason = invDuplicateReason(it);
    it.selected = it.confident && !it.duplicateReason;
  });
  renderInvBatch();
}

function invSplitSum(it) { return Math.round((it.splits || []).reduce((t, x) => t + (parseFloat(x.net) || 0), 0) * 100) / 100; }
function invSplitStatus(it) {
  const diff = Math.round(((it.net || 0) - invSplitSum(it)) * 100) / 100;
  return Math.abs(diff) < 0.02 ? `<span style="color: var(--success);">✅ Adds up to the invoice net ${formatPounds(it.net)}</span>`
    : `<span style="color: var(--warning);">⚠️ Allocated ${formatPounds(invSplitSum(it))} of ${formatPounds(it.net) || 'the net price'} - ${diff > 0 ? formatPounds(diff) + ' still to allocate' : formatPounds(-diff) + ' too much'}</span>`;
}
function invSplitTotals(row, it) { const el = row.querySelector('.inv-sp-status'); if (el) el.innerHTML = invSplitStatus(it); }
function invSplitHtml(it) {
  return `<div style="border: 1px dashed var(--border-color); border-radius: var(--radius-sm); padding: 8px;">
    <div style="font-weight: 700; font-size: 0.85rem; margin-bottom: 6px;">✂️ Split across jobs <span style="font-weight: 400; color: var(--text-muted);">- each job gets its share of the net price as a cost</span></div>
    ${it.splits.map((sp, i) => `<div style="display: grid; grid-template-columns: 1fr 130px auto; gap: 6px; margin-bottom: 6px;">
      <select class="form-control inv-sp-site" data-i="${i}" style="min-height: 34px; padding: 4px 8px;">${invSiteOptions(sp.siteId, true)}</select>
      <input type="text" inputmode="decimal" autocomplete="off" class="form-control inv-sp-net" data-i="${i}" placeholder="Net £" value="${sp.net != null ? Number(sp.net).toFixed(2) : ''}" style="min-height: 34px; padding: 4px 8px;">
      <button type="button" class="btn btn-danger btn-sm inv-sp-del" data-i="${i}">✕</button></div>`).join('')}
    <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;"><button type="button" class="btn btn-outline btn-sm inv-sp-add">+ Add job</button><button type="button" class="btn btn-outline btn-sm inv-sp-off">Back to one job</button><span class="inv-sp-status" style="font-size: 0.8rem;">${invSplitStatus(it)}</span></div></div>`;
}

function renderInvBatch() {
  const host = document.getElementById('invBatchList');
  const actions = document.getElementById('invBatchActions');
  if (!invBatch.length) { host.innerHTML = ''; actions.style.display = 'none'; return; }
  invBatch.forEach(it => { if (it.status === 'ready') it.duplicateReason = invDuplicateReason(it); });
  host.innerHTML = invBatch.map(it => {
    if (it.status === 'error') return `<div class="diary-agenda-item" style="cursor: default; border-color: var(--danger);">❌ ${diaryEsc(it.file.name)} - ${diaryEsc(it.message)}</div>`;
    if (it.status === 'done') return `<div class="diary-agenda-item" style="cursor: default; border-color: var(--success);">✅ ${diaryEsc(it.file.name)} - ${diaryEsc(it.message)}</div>`;
    // red = possible duplicate, amber = no job picked yet, green = ready
    const style = it.duplicateReason ? 'border-color: var(--danger); background: rgba(239, 68, 68, 0.15);'
      : !it.siteId ? 'border-color: var(--warning); background: rgba(245, 158, 11, 0.14);'
      : it.confident ? 'border-color: var(--success);' : 'border-color: var(--warning);';
    return `<div class="diary-agenda-item" data-key="${it.key}" style="cursor: default; ${style}">
      <label style="display: flex; gap: 8px; align-items: center; font-weight: 700;"><input type="checkbox" class="inv-select"${it.selected ? ' checked' : ''}> ${diaryEsc(it.file.name)}</label>
      <div style="font-size: 0.8rem; margin: 4px 0;">${diaryEsc(it.how)}${it.duplicateReason ? ` · <strong style="color: #fca5a5;">⚠️ Possible duplicate - ${diaryEsc(it.duplicateReason)}</strong>` : ''}${it.priceNote ? ' · ' + diaryEsc(it.priceNote) : ''}${!it.siteId ? ' · <strong style="color: var(--warning);">No job yet - will import as unattributed</strong>' : ''}</div>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px;">
        <select class="form-control inv-site" style="min-height: 34px; padding: 4px 8px;">${invSiteOptions(it.siteId)}</select>
        <select class="form-control inv-po" style="min-height: 34px; padding: 4px 8px;">${invPoOptions(it.siteId, it.poNumber)}</select>
        <select class="form-control inv-contractor" style="min-height: 34px; padding: 4px 8px;">${contractorOptionsHtml(it.contractorId)}</select>
        <input class="form-control inv-merchant" placeholder="Merchant" value="${diaryEsc(it.merchant)}" style="min-height: 34px; padding: 4px 8px;">
        <input class="form-control inv-no" placeholder="Invoice no." value="${diaryEsc(it.invNo)}" style="min-height: 34px; padding: 4px 8px;">
        <input type="text" inputmode="decimal" autocomplete="off" step="0.01" min="0" class="form-control inv-net" placeholder="Net £ ex VAT" value="${it.net != null ? Number(it.net).toFixed(2) : ''}" style="min-height: 34px; padding: 4px 8px;">
        <input type="text" inputmode="decimal" autocomplete="off" step="0.01" min="0" class="form-control inv-vat" placeholder="VAT £" value="${it.vat != null ? Number(it.vat).toFixed(2) : ''}" style="min-height: 34px; padding: 4px 8px;">
        <input type="text" inputmode="decimal" autocomplete="off" step="0.01" min="0" class="form-control inv-gross" placeholder="Total £" value="${it.gross != null ? Number(it.gross).toFixed(2) : ''}" style="min-height: 34px; padding: 4px 8px;">
      </div>
      ${it.contractorId ? `<div style="margin-top: 8px; font-size: 0.8rem;"><label>👷 Labour invoice for the week starting <input type="date" class="form-control inv-week" value="${diaryEsc(it.week || '')}" style="display: inline-block; width: auto; min-height: 32px; padding: 2px 8px;"></label> <span style="color: var(--text-muted);">- counted as labour on the job, not materials</span></div>` : ''}
      <div style="margin-top: 8px;">
        ${it.splits ? invSplitHtml(it) : `<button type="button" class="btn btn-outline btn-sm inv-split-on">✂️ Split across several jobs</button>`}
      </div>
    </div>`;
  }).join('');
  const ready = invBatch.filter(i => i.status === 'ready');
  actions.style.display = ready.length ? 'flex' : 'none';
  const tickAll = document.getElementById('invTickAll');
  tickAll.checked = ready.length > 0 && ready.every(i => i.selected);
  document.getElementById('btnInvImportSelected').textContent = `Import ticked invoices (${ready.filter(i => i.selected).length})`;
  document.getElementById('btnInvImportAll').textContent = `Import all (${ready.length})`;

  host.querySelectorAll('[data-key]').forEach(row => {
    const it = invBatch.find(x => x.key === row.dataset.key);
    const bind = (sel, fn) => row.querySelector(sel).addEventListener('change', fn);
    bind('.inv-select', ev => { it.selected = ev.target.checked; renderInvBatch(); });
    bind('.inv-site', ev => { it.siteId = ev.target.value; it.poNumber = ''; renderInvBatch(); });
    bind('.inv-po', ev => { it.poNumber = ev.target.value; });
    bind('.inv-contractor', ev => { it.contractorId = ev.target.value; if (it.contractorId && !it.week) it.week = guessInvoiceWeek(it.parsed || {}); renderInvBatch(); });
    bind('.inv-merchant', ev => { it.merchant = ev.target.value.trim(); });
    bind('.inv-no', ev => { it.invNo = ev.target.value.trim(); renderInvBatch(); });
    bind('.inv-net', ev => { it.net = ev.target.value === '' ? null : parseFloat(ev.target.value); });
    bind('.inv-vat', ev => { it.vat = ev.target.value === '' ? null : parseFloat(ev.target.value); });
    bind('.inv-gross', ev => { it.gross = ev.target.value === '' ? null : parseFloat(ev.target.value); });
    const wk = row.querySelector('.inv-week'); if (wk) wk.addEventListener('change', ev => { it.week = ev.target.value; });
    const splitOn = row.querySelector('.inv-split-on'); if (splitOn) splitOn.addEventListener('click', () => { it.splits = [{ siteId: it.siteId || '', net: it.net }, { siteId: '', net: null }]; renderInvBatch(); });
    row.querySelectorAll('.inv-sp-site').forEach(el => el.addEventListener('change', ev => { it.splits[+el.dataset.i].siteId = ev.target.value; invSplitTotals(row, it); }));
    row.querySelectorAll('.inv-sp-net').forEach(el => el.addEventListener('change', ev => { const v = ev.target.value.replace(/[£,\s]/g, ''); it.splits[+el.dataset.i].net = v === '' ? null : parseFloat(v); invSplitTotals(row, it); }));
    row.querySelectorAll('.inv-sp-del').forEach(el => el.addEventListener('click', () => { it.splits.splice(+el.dataset.i, 1); if (it.splits.length < 2) { it.siteId = (it.splits[0] || {}).siteId || it.siteId; it.splits = null; } renderInvBatch(); }));
    const spAdd = row.querySelector('.inv-sp-add'); if (spAdd) spAdd.addEventListener('click', () => { const left = Math.round(((it.net || 0) - it.splits.reduce((t, x) => t + (x.net || 0), 0)) * 100) / 100; it.splits.push({ siteId: '', net: left > 0 ? left : null }); renderInvBatch(); });
    const spOff = row.querySelector('.inv-sp-off'); if (spOff) spOff.addEventListener('click', () => { it.siteId = (it.splits[0] || {}).siteId || it.siteId; it.splits = null; renderInvBatch(); });
  });
}

function priceWorkUsersForImport() { return typeof priceWorkUsers === 'function' ? priceWorkUsers() : []; }

// Labour invoices are tied to the operative they came from (so the cost lands in that week's labour, not materials)
function suggestContractor(merchant) {
  const m = String(merchant || '').toLowerCase();
  if (!m) return '';
  const hit = priceWorkUsersForImport().find(u => {
    const tokens = String(u.full_name).toLowerCase().split(/\s+/).filter(t => t.length > 2);
    return tokens.length && tokens.every(t => m.includes(t));
  });
  return hit ? String(hit.id) : '';
}

function contractorOptionsHtml(selected) {
  return '<option value="">Materials / other (not a labour invoice)</option>' + priceWorkUsersForImport()
    .map(u => `<option value="${diaryEsc(u.id)}"${String(u.id) === String(selected) ? ' selected' : ''}>👷 Labour invoice - ${diaryEsc(u.full_name)}</option>`).join('');
}

async function recalcPoFromInvoices(poNumber, extraFiles = []) {
  const files = allPdfs.filter(f => f.file_type === 'invoice' && f.po_number === poNumber && !extraFiles.some(x => x.id === f.id)).concat(extraFiles);
  const sum = key => Math.round(files.reduce((t, f) => t + (parseFloat(f[key]) || 0), 0) * 100) / 100;
  if (!files.length) return { status: 'Requested', invoice_value: null, invoice_vat: null, invoice_gross: null, invoice_no: null, invoice_file_id: null };
  return {
    status: 'Invoiced', invoice_value: sum('invoice_net'), invoice_vat: sum('invoice_vat'), invoice_gross: sum('invoice_gross'),
    invoice_no: files.map(f => f.invoice_no).filter(Boolean).join(', ') || null, invoice_file_id: files[files.length - 1].id,
    invoiced_at: new Date().toISOString()
  };
}

// No job picked: still imported (kept out of every job's costs) and shown amber in the register until it is attached
async function importUnassignedInvoice(it) {
  if (it.net == null || isNaN(it.net)) throw new Error('Enter the net price');
  const fileId = 'pdf_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const safeName = it.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `site_files/unassigned/${fileId}_${safeName}`;
  const up = await uploadSiteFile(path, it.file);
  const net = Math.round(it.net * 100) / 100;
  const isLabour = !!it.contractorId;
  const record = {
    id: fileId, site_id: '', uploader_id: currentUser.id, uploader_name: currentUser.full_name,
    filename: it.file.name, file_type: 'invoice', file_url: up.url, storage_bucket: up.bucket, storage_path: path,
    po_number: `INV-${String(it.invNo || Date.now()).replace(/[^A-Za-z0-9]/g, '')}`, invoice_no: it.invNo || '', merchant: it.merchant || '', invoice_date: it.date || '',
    contractor_id: it.contractorId || null, cost_type: isLabour ? 'labour' : 'materials', week_start: isLabour ? (it.week || '') : '',
    invoice_net: net, invoice_vat: it.vat == null || isNaN(it.vat) ? null : it.vat, invoice_gross: it.gross == null || isNaN(it.gross) ? null : it.gross,
    created_at: new Date().toISOString()
  };
  await db.collection('pdfs').doc(fileId).set(record);
  if (!allPdfs.some(f => String(f.id) === fileId)) allPdfs.push(record);
  return `${formatPounds(net)} ex VAT imported - no job yet (shown in amber in the register)`;
}

async function importInvoiceItem(it) {
  if (!it.siteId && !(it.splits && it.splits.length > 1)) return importUnassignedInvoice(it);
  const splits = it.splits && it.splits.length > 1 ? it.splits : [{ siteId: it.siteId, net: it.net }];
  const sites = splits.map(sp => invSiteById(sp.siteId));
  if (sites.some(x => !x)) throw new Error(splits.length > 1 ? 'Choose a job for every line of the split' : 'Choose the job');
  if (it.net == null || isNaN(it.net)) throw new Error('Enter the net price');
  if (splits.length > 1) {
    if (splits.some(sp => !(parseFloat(sp.net) > 0))) throw new Error('Enter an amount for every job in the split');
    if (Math.abs(invSplitSum({ splits }) - it.net) >= 0.02) throw new Error(`The split (${formatPounds(invSplitSum({ splits }))}) does not add up to the invoice net (${formatPounds(it.net)})`);
    if (new Set(splits.map(sp => String(sp.siteId))).size !== splits.length) throw new Error('The same job is in the split twice');
  }
  const base = 'pdf_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const safeName = it.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `site_files/${sites[0].id}/${base}_${safeName}`;
  const up = await uploadSiteFile(path, it.file);   // one copy of the PDF, shared by every part of a split
  const total = Math.round(it.net * 100) / 100;
  const isLabour = !!it.contractorId;
  const msgs = [];
  let vatLeft = it.vat == null || isNaN(it.vat) ? null : it.vat, grossLeft = it.gross == null || isNaN(it.gross) ? null : it.gross;
  for (let i = 0; i < splits.length; i++) {
    const site = sites[i];
    const last = i === splits.length - 1;
    const net = Math.round(parseFloat(splits[i].net) * 100) / 100;
    const ratio = total ? net / total : 1;
    const vat = vatLeft == null ? null : last ? Math.round(vatLeft * 100) / 100 : Math.round((it.vat * ratio) * 100) / 100;
    const gross = grossLeft == null ? null : last ? Math.round(grossLeft * 100) / 100 : Math.round((it.gross * ratio) * 100) / 100;
    if (vatLeft != null) vatLeft -= vat;
    if (grossLeft != null) grossLeft -= gross;
    const fileId = splits.length > 1 ? `${base}_${i + 1}` : base;
    const single = splits.length === 1;
    const poNumber = single && it.poNumber ? it.poNumber : `INV-${String(it.invNo || Date.now()).replace(/[^A-Za-z0-9]/g, '')}${single ? '' : '-' + (i + 1)}`;
    const record = {
      id: fileId, site_id: String(site.id), uploader_id: currentUser.id, uploader_name: currentUser.full_name,
      filename: it.file.name, file_type: 'invoice', file_url: up.url, storage_bucket: up.bucket, storage_path: path,
      po_number: poNumber, invoice_no: it.invNo || '', merchant: it.merchant || '', invoice_date: it.date || '', contractor_id: it.contractorId || null,
      cost_type: isLabour ? 'labour' : 'materials', week_start: isLabour ? (it.week || '') : '',
      split_group: single ? '' : base, split_total_net: single ? null : total,
      invoice_net: net, invoice_vat: vat, invoice_gross: gross,
      created_at: new Date().toISOString()
    };
    await db.collection('pdfs').doc(fileId).set(record);
    const fields = await recalcPoFromInvoices(poNumber, [record]);
    if (single && it.poNumber) {
      await db.collection('purchase_orders').doc(poNumber).update(fields);
    } else {
      await db.collection('purchase_orders').doc(poNumber).set({
        po_number: poNumber, seq: null, site_id: String(site.id), site_address: site.address,
        requested_by_id: String(currentUser.id), requested_by_name: currentUser.full_name,
        merchant: it.merchant || 'Unknown merchant', description: `${isLabour ? 'Labour invoice' : 'Invoice'} ${it.invNo || ''} (no PO)`.trim(), est_value: null,
        created_at: new Date().toISOString(), ...fields
      });
    }
    msgs.push(`${formatPounds(net)} to ${site.address}`);
  }
  return isLabour ? `Labour ${msgs.join(' · ')}` : `${msgs.join(' · ')} ex VAT added`;
}

async function runInvoiceImport(todo) {
  if (!db || !isManagementUser(currentUser)) return;
  if (!todo.length) { alert('Tick the invoices you want to import.'); return; }
  const dups = todo.filter(i => i.duplicateReason).length;
  if (dups && !confirm(`${dups} of these look like duplicates (highlighted red). Import them anyway?`)) return;
  const btns = [document.getElementById('btnInvImportSelected'), document.getElementById('btnInvImportAll')];
  btns.forEach(b => { b.disabled = true; });
  let ok = 0, unattributed = 0;
  for (const it of todo) {
    btns[0].textContent = `Importing ${ok + 1} of ${todo.length}...`;
    try {
      it.message = await importInvoiceItem(it);
      it.status = 'done';
      if (!it.siteId) unattributed++;
      ok++;
    } catch (err) {
      alert(`${it.file.name}: ${err.message}`);
    }
  }
  btns.forEach(b => { b.disabled = false; });
  invBatch = invBatch.filter(i => i.status !== 'done'); // imported ones leave the list, only unimported/failed stay
  renderInvBatch();
  renderInvoiceRegister();
  if (ok) showGreenToast(`✅ ${ok} invoice${ok > 1 ? 's' : ''} imported successfully${unattributed ? ` (${unattributed} still need a job - see the register)` : ''}`);
}

function handleImportSelectedInvoices() {
  return runInvoiceImport(invBatch.filter(i => i.status === 'ready' && i.selected));
}

function handleImportAllInvoices() {
  return runInvoiceImport(invBatch.filter(i => i.status === 'ready'));
}

// ---- Register ----
function renderInvoicesView() {
  if (!currentUser || !isManagementUser(currentUser)) return;
  if (typeof renderInvoiceInbox === 'function') renderInvoiceInbox();
  renderLabourCheck();
  const siteSel = document.getElementById('invFilterSite');
  const merchSel = document.getElementById('invFilterMerchant');
  const invoices = allPdfs.filter(f => f.file_type === 'invoice');
  const prevSite = siteSel.value, prevMerch = merchSel.value;
  siteSel.innerHTML = '<option value="">All jobs</option><option value="overhead">🏢 Overhead / general</option>' + allSites.filter(siteInScope).map(s => `<option value="${diaryEsc(s.id)}">${diaryEsc(s.address)}</option>`).join('');
  const merchants = Array.from(new Set(invoices.map(f => invMerchantOf(f)).filter(Boolean))).sort();
  merchSel.innerHTML = '<option value="">All merchants</option>' + merchants.map(m => `<option value="${diaryEsc(m)}">${diaryEsc(m)}</option>`).join('');
  siteSel.value = prevSite; merchSel.value = prevMerch;
  renderInvoiceRegister();
}

// Who has worked, and has their weekly invoice arrived? Weeks run Monday to Sunday.
function renderLabourCheck() {
  const host = document.getElementById('invLabourCheck');
  if (!host) return;
  if (!labourFromInvoices()) { host.style.display = 'none'; return; }
  const today = diaryDateKey(new Date());
  const thisMon = mondayOfISO(today);
  const weeks = [0, 1, 2, 3, 4, 5].map(i => addDaysISO(thisMon, -7 * i)).filter(w => w >= labourCutoff());
  const oldest = weeks[weeks.length - 1] || thisMon;
  const alloc = allocateShiftCosts();
  const days = {};
  allShifts.forEach(sh => {
    if (!sh.operative_id || sh.is_drying_day || !sh.shift_date || sh.shift_date < oldest || sh.shift_date > today || isDirectPay(sh.operative_id)) return;
    const a = alloc.get(sh); if (!a) return;
    const k = `${sh.operative_id}|${mondayOfISO(sh.shift_date)}`;
    days[k] = (days[k] || 0) + a.frac;
  });
  const got = {};
  allPdfs.filter(f => isLabourInvoice(f) && f.contractor_id).forEach(f => {
    const wk = f.week_start || addDaysISO(mondayOfISO(f.invoice_date || String(f.created_at).slice(0, 10)), -7);
    const k = `${f.contractor_id}|${wk}`;
    got[k] = (got[k] || 0) + (parseFloat(f.invoice_net) || 0);
  });
  const ids = Array.from(new Set(Object.keys(days).concat(Object.keys(got)).map(k => k.split('|')[0])));
  // only people who have sent at least one invoice in the weeks shown
  const subs = typeof operativeInvoices !== 'undefined' ? operativeInvoices : [];
  const hasSent = id => weeks.some(w => got[`${id}|${w}`] != null || subs.some(x => x.status === 'submitted' && String(x.user_id) === String(id) && x.week_start === w));
  const people = ids.filter(hasSent).filter(id => inBranch(allUsers.find(u => String(u.id) === id))).map(id => ({ id, name: (allUsers.find(u => String(u.id) === id) || {}).full_name || 'Unknown' })).sort((a, b) => a.name.localeCompare(b.name));
  let missing = 0;
  const cell = (id, wk) => {
    const d = Math.round((days[`${id}|${wk}`] || 0) * 10) / 10, g = got[`${id}|${wk}`];
    if (g != null) return `<td style="color: var(--success);">${d ? d + 'd · ' : ''}${money(g)} ✅</td>`;
    const sub = (typeof operativeInvoices !== 'undefined' ? operativeInvoices : []).find(x => x.status === 'submitted' && String(x.user_id) === String(id) && x.week_start === wk);
    if (sub) return `<td style="color: #60a5fa;">${d ? d + 'd · ' : ''}📨 submitted ${money(sub.net)}</td>`;
    if (!d) return '<td style="color: var(--text-muted);">-</td>';
    if (wk === thisMon) return `<td style="color: var(--text-muted);">${d}d · in progress</td>`;
    missing++;
    return `<td style="color: var(--warning); font-weight: 700;">${d}d · no invoice yet</td>`;
  };
  const rows = people.map(p => `<tr><td><strong>${diaryEsc(p.name)}</strong></td>${weeks.map(w => cell(p.id, w)).join('')}</tr>`).join('');
  host.style.display = '';
  host.innerHTML = `<h3 style="margin-bottom: 4px;">👷 Weekly labour invoices</h3>
    <p style="color: var(--text-muted); font-size: 0.85rem; margin-bottom: 8px;">Days booked in the planner against the invoice received for that week. ${missing ? `<strong style="color: var(--warning);">${missing} week${missing > 1 ? 's' : ''} still waiting for an invoice.</strong>` : 'Nothing outstanding.'} Labour only counts as a cost once its invoice is imported below.</p>
    ${people.length ? `<div style="overflow-x: auto;"><table class="rep-table"><thead><tr><th>Operative</th>${weeks.map(w => `<th>w/c ${diaryEsc(formatUKDate(w).slice(0, 5))}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>` : '<p style="color: var(--text-muted);">No labour invoices received yet.</p>'}`;
}

function invMerchantOf(f) {
  if (f.merchant) return f.merchant;
  const po = allPOs.find(p => p.po_number === f.po_number);
  return po ? po.merchant : '';
}

function renderInvoiceRegister() {
  const body = document.getElementById('invRegisterBody');
  if (!body) return;
  const q = (document.getElementById('invSearch').value || '').toLowerCase();
  const siteF = document.getElementById('invFilterSite').value;
  const merchF = document.getElementById('invFilterMerchant').value;
  const rows = allPdfs.filter(f => f.file_type === 'invoice')
    .filter(f => !siteF || String(f.site_id) === siteF)
    .filter(f => !siteF ? (!invSiteById(f.site_id) || f.site_id === OVERHEAD_SITE.id || siteInScope(invSiteById(f.site_id))) : true)
    .filter(f => !merchF || invMerchantOf(f) === merchF)
    .filter(f => !q || [f.invoice_no, f.po_number, invMerchantOf(f), f.filename].join(' ').toLowerCase().includes(q))
    .sort((a, b) => String(b.invoice_date || b.created_at).localeCompare(String(a.invoice_date || a.created_at)));
  const sum = key => rows.reduce((t, f) => t + (parseFloat(f[key]) || 0), 0);
  document.getElementById('invRegisterSummary').textContent = rows.length
    ? `${rows.length} invoice${rows.length > 1 ? 's' : ''} · Net ${formatPounds(sum('invoice_net'))} · VAT ${formatPounds(sum('invoice_vat'))} · Total ${formatPounds(sum('invoice_gross'))}`
    : 'No invoices found.';
  const canDelete = isOwnerOrAdminUser(currentUser);
  // Repeats: same invoice number, or same net + total + date. "Not a duplicate" (dup_dismissed) takes an invoice out of the check.
  const allInv = allPdfs.filter(f => f.file_type === 'invoice');
  // Parts of one invoice split across jobs share a split group, and a labour invoice for a different week is a different invoice: neither is a repeat
  const notRepeat = (f, o) => (f.split_group && f.split_group === o.split_group) || (isLabourInvoice(f) && isLabourInvoice(o) && f.week_start && o.week_start && f.week_start !== o.week_start);
  const sameInvoice = (f, o) => {
    if (notRepeat(f, o)) return false;
    const n1 = String(f.invoice_no || '').trim().toLowerCase(), n2 = String(o.invoice_no || '').trim().toLowerCase();
    if (n1 && n1 === n2) return true;
    const a = parseFloat(f.invoice_net), b = parseFloat(o.invoice_net), ga = parseFloat(f.invoice_gross), gb = parseFloat(o.invoice_gross);
    if ([a, b, ga, gb].some(isNaN)) return false;
    return Math.abs(a - b) < 0.005 && Math.abs(ga - gb) < 0.005 && (!f.invoice_date || !o.invoice_date || f.invoice_date === o.invoice_date);
  };
  const dupMatch = f => f.dup_dismissed ? null : allInv.find(o => String(o.id) !== String(f.id) && !o.dup_dismissed && sameInvoice(f, o)) || null;
  body.innerHTML = rows.map(f => {
    const site = invSiteById(f.site_id);
    const unassigned = !site;
    const match = dupMatch(f);
    const dup = !!match;
    const matchSite = match ? invSiteById(match.site_id) : null;
    const rowStyle = dup ? DUP_ROW_STYLE : unassigned ? 'background: rgba(245, 158, 11, 0.18); box-shadow: inset 4px 0 0 var(--warning);' : '';
    return `<tr${rowStyle ? ` style="${rowStyle}"` : ''}>
      <td>${diaryEsc(formatUKDate(f.invoice_date || f.created_at))}</td>
      <td data-label="Invoice">${diaryEsc(f.invoice_no || '-')}${dup ? DUP_BADGE + `<div style="font-size: 0.72rem; color: #fca5a5;">Matches ${diaryEsc(match.invoice_no ? 'invoice ' + match.invoice_no : match.filename)} on ${diaryEsc(matchSite ? matchSite.address : 'no job yet')}</div>` : ''}${f.source === 'email' ? `<div style="font-size: 0.72rem; color: var(--text-muted);">📧 Emailed${f.needs_review && f.review_reason ? ' - ' + diaryEsc(f.review_reason) : ''}</div>` : ''}</td>
      <td data-label="Merchant">${diaryEsc(invMerchantOf(f) || '-')}${isLabourInvoice(f) ? `<div style="font-size: 0.72rem; color: var(--text-muted);">👷 Labour${f.contractor_id ? ' - ' + diaryEsc((allUsers.find(u => String(u.id) === String(f.contractor_id)) || {}).full_name || '') : ''}${f.week_start ? ' - w/c ' + diaryEsc(formatUKDate(f.week_start)) : ''}</div>` : ''}${f.split_group ? `<div style="font-size: 0.72rem; color: var(--text-muted);">✂️ part of ${formatPounds(f.split_total_net)} invoice</div>` : ''}</td>
      <td data-label="PO">${diaryEsc(String(f.po_number || '').startsWith('INV-') ? 'No PO' : f.po_number)}</td>
      <td data-label="Job">${unassigned ? '<div style="color: var(--warning); font-weight: 700; font-size: 0.8rem;">⚠️ Not attributed to a job</div>' : diaryEsc(site.address)}</td>
      <td data-label="Net £"><strong>${diaryEsc(formatPounds(f.invoice_net) || '-')}</strong></td>
      <td data-label="VAT £">${diaryEsc(formatPounds(f.invoice_vat) || '-')}</td>
      <td data-label="Total £">${diaryEsc(formatPounds(f.invoice_gross) || '-')}</td>
      <td style="white-space: nowrap;">${dup ? `<button type="button" class="btn btn-outline btn-sm inv-keep" data-id="${diaryEsc(f.id)}" title="This is a different invoice - keep it">Not a duplicate</button> ` : ''}<a class="btn btn-outline btn-sm" href="/files/${encodeURIComponent(f.id)}" target="_blank" data-fileview="1" data-name="${diaryEsc(f.filename || 'invoice.pdf')}">Open</a>${!site || site === OVERHEAD_SITE ? ` <button type="button" class="btn ${site ? 'btn-outline' : 'btn-primary'} btn-sm inv-assign" data-id="${diaryEsc(f.id)}">${site ? 'Change job' : 'Attach to job'}</button>` : ''}${canDelete ? ` <button type="button" class="btn btn-danger btn-sm inv-delete" data-id="${diaryEsc(f.id)}">Delete</button>` : ''}</td>
    </tr>`;
  }).join('');
  body.querySelectorAll('.inv-assign').forEach(b => b.addEventListener('click', () => openAssignInvoice(b.dataset.id)));
  body.querySelectorAll('.inv-delete').forEach(b => b.addEventListener('click', () => deleteInvoice(b.dataset.id)));
  body.querySelectorAll('.inv-keep').forEach(b => b.addEventListener('click', async () => {
    const f = allPdfs.find(x => String(x.id) === String(b.dataset.id));
    if (!f || !db) return;
    await db.collection('pdfs').doc(String(f.id)).update({ dup_dismissed: true }).catch(err => alert('Could not save: ' + err.message));
    f.dup_dismissed = true;
    renderInvoiceRegister();
    showGreenToast('✅ Kept - marked as not a duplicate');
  }));
}

// ---- Attach an unassigned invoice to a job ----
async function openAssignInvoice(fileId) {
  const f = allPdfs.find(x => String(x.id) === String(fileId));
  if (!f) return;
  document.getElementById('invAssignOverlay')?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay active';
  overlay.id = 'invAssignOverlay';
  const close = () => overlay.remove();
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.innerHTML = `<div class="modal-card"><div class="modal-header"><h3>Attach invoice to a job</h3></div>
    <p style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 10px;">${diaryEsc(invMerchantOf(f) || f.filename)} · ${diaryEsc(f.invoice_no || 'no invoice no.')} · ${diaryEsc(formatPounds(f.invoice_net) || '-')} net</p>
    <div id="invAssignSuggest" style="margin-bottom: 12px;">⏳ Reading the invoice for an address...</div>
    <select id="invAssignSite" class="form-control">${invSiteOptions('', true)}</select>
    <div style="display: flex; gap: 8px; margin-top: 14px; justify-content: flex-end;">
      <button type="button" class="btn btn-outline" id="invAssignCancel">Cancel</button>
      <button type="button" class="btn btn-primary" id="invAssignSave">Attach</button>
    </div></div>`;
  document.body.appendChild(overlay);
  const sel = overlay.querySelector('#invAssignSite');
  overlay.querySelector('#invAssignCancel').addEventListener('click', close);
  overlay.querySelector('#invAssignSave').addEventListener('click', async ev => {
    if (!sel.value) { alert('Choose the job.'); return; }
    ev.target.disabled = true;
    try { await assignInvoiceToSite(f, sel.value); close(); showGreenToast('🧾 Invoice attached to the job'); }
    catch (err) { alert('Could not attach: ' + err.message); ev.target.disabled = false; }
  });
  // suggestions: read the PDF text, plus the merchant and file name
  let text = [invMerchantOf(f), f.filename].join(' ');
  try {
    const res = await fetch(await siteFileUrl(f));
    const blob = await res.blob();
    const lines = await extractPdfLines(new File([blob], f.filename || 'invoice.pdf', { type: 'application/pdf' }));
    text += ' ' + lines.join(' ');
  } catch (err) { console.warn('Could not read invoice text', err); }
  const box = overlay.querySelector('#invAssignSuggest');
  if (!box) return;
  const guesses = suggestSites(text, allSites, 3);
  if (!guesses.length) { box.innerHTML = '<span style="color: var(--text-muted); font-size: 0.85rem;">No address found on the invoice - choose the job below.</span>'; return; }
  box.innerHTML = `<div style="font-size: 0.8rem; color: var(--text-muted); margin-bottom: 6px;">Could be:</div>` + guesses.map(g =>
    `<button type="button" class="btn btn-outline inv-guess" data-id="${diaryEsc(g.site.id)}" style="display: block; width: 100%; text-align: left; margin-bottom: 6px;">${diaryEsc(g.site.address)}${g.site.is_archived ? ' (archived)' : ''} <small style="color: var(--text-muted);">- invoice mentions "${diaryEsc(g.hits.join(', '))}"</small></button>`).join('');
  box.querySelectorAll('.inv-guess').forEach(b => b.addEventListener('click', () => { sel.value = b.dataset.id; }));
  if (guesses.length === 1 || guesses[0].score > guesses[1].score * 1.5) sel.value = String(guesses[0].site.id);
}

async function assignInvoiceToSite(f, siteId) {
  const site = invSiteById(siteId);
  if (!site) throw new Error('Job not found');
  // an invoice imported with no job (or an emailed one with no price found) has no cost on any job yet
  if (f.invoice_net == null || isNaN(parseFloat(f.invoice_net))) {
    const typed = prompt('The price was not found on this invoice. Enter the net price (ex VAT):');
    const net = parseFloat(String(typed || '').replace(/[£,\s]/g, ''));
    if (isNaN(net)) throw new Error('A net price is needed to cost the invoice');
    f.invoice_net = Math.round(net * 100) / 100;
    await db.collection('pdfs').doc(String(f.id)).update({ invoice_net: f.invoice_net });
  }
  await db.collection('pdfs').doc(String(f.id)).update({ site_id: String(site.id), needs_review: false });
  f.site_id = String(site.id); f.needs_review = false;
  const po = allPOs.find(p => p.po_number === f.po_number);
  if (po) {
    await db.collection('purchase_orders').doc(po.po_number).update({ site_id: String(site.id), site_address: site.address });
    po.site_id = String(site.id); po.site_address = site.address;
  } else {
    const poNumber = f.po_number || `INV-${String(f.invoice_no || f.id).replace(/[^A-Za-z0-9]/g, '')}`;
    const fields = await recalcPoFromInvoices(poNumber, [f]);
    await db.collection('purchase_orders').doc(poNumber).set({
      po_number: poNumber, seq: null, site_id: String(site.id), site_address: site.address,
      requested_by_id: String(currentUser.id), requested_by_name: currentUser.full_name,
      merchant: f.merchant || 'Unknown merchant', description: `${isLabourInvoice(f) ? 'Labour invoice' : 'Invoice'} ${f.invoice_no || ''} (no PO)`.trim(), est_value: null,
      created_at: new Date().toISOString(), ...fields
    });
    if (f.po_number !== poNumber) { await db.collection('pdfs').doc(String(f.id)).update({ po_number: poNumber }); f.po_number = poNumber; }
  }
  renderInvoiceRegister();
}

async function deleteInvoice(fileId) {
  const f = allPdfs.find(x => String(x.id) === String(fileId));
  if (!f || !isOwnerOrAdminUser(currentUser) || !confirm('Delete this invoice and take its cost off the job?')) return;
  const sharedFile = f.storage_path && allPdfs.some(x => x.id !== f.id && x.storage_path === f.storage_path);
  if (f.storage_path && !sharedFile && typeof firebase.storage === 'function') {
    await getStorageForBucket(f.storage_bucket || STORAGE_BUCKETS[0]).ref(f.storage_path).delete().catch(console.warn);
  }
  await db.collection('pdfs').doc(String(f.id)).delete();
  allPdfs = allPdfs.filter(x => String(x.id) !== String(f.id));
  const po = allPOs.find(p => p.po_number === f.po_number);
  if (po) {
    const remaining = allPdfs.filter(x => x.file_type === 'invoice' && x.po_number === po.po_number);
    if (String(po.po_number).startsWith('INV-') && remaining.length === 0) {
      await db.collection('purchase_orders').doc(po.po_number).delete().catch(console.warn);
    } else {
      await db.collection('purchase_orders').doc(po.po_number).update(await recalcPoFromInvoices(po.po_number)).catch(console.warn);
    }
  }
  renderInvoiceRegister();
}

function setupInvoiceListeners() {
  document.getElementById('invBatchInput').addEventListener('change', handleInvoiceBatchPicked);
  document.getElementById('btnInvImportSelected').addEventListener('click', handleImportSelectedInvoices);
  document.getElementById('btnInvImportAll').addEventListener('click', handleImportAllInvoices);
  document.getElementById('invTickAll').addEventListener('change', ev => {
    invBatch.forEach(i => { if (i.status === 'ready') i.selected = ev.target.checked; });
    renderInvBatch();
  });
  ['invSearch', 'invFilterSite', 'invFilterMerchant'].forEach(id => {
    document.getElementById(id).addEventListener(id === 'invSearch' ? 'input' : 'change', renderInvoiceRegister);
  });
}


// -------------------------------------------------------------------
// FINANCE (Owner / Admin / Manager only)
// Stored in finance_jobs / finance_costs / finance_rates, which are only ever loaded for management
// logins, never for operatives. Day rates are kept out of the users collection for the same reason.
// -------------------------------------------------------------------
let financeJobs = {};
let financeCosts = [];
let financeVariations = [];
let financeRates = {};
let financePay = {};
let financeHourly = {};   // direct employees on an hourly rate: { rate, hpd }
function isDirectPay(opId) { const p = financePay[String(opId)]; return p === 'hourly' || p === 'direct'; }
let financeUnsubs = [];

function startFinanceSync() {
  if (financeUnsubs.length || !db || !currentUser || !isManagementUser(currentUser)) return;
  financeUnsubs.push(listenWithRetry('finance_jobs', onErr => db.collection('finance_jobs').onSnapshot(snap => {
    financeJobs = {};
    snap.docs.forEach(d => { financeJobs[d.id] = d.data(); });
    refreshFinanceViews();
    fsMarkReady('finance_jobs');
  }, onErr)));
  financeUnsubs.push(listenWithRetry('finance_costs', onErr => db.collection('finance_costs').onSnapshot(snap => {
    financeCosts = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    refreshFinanceViews();
    fsMarkReady('finance_costs');
  }, onErr)));
  financeUnsubs.push(listenWithRetry('finance_variations', onErr => db.collection('finance_variations').onSnapshot(snap => {
    financeVariations = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    refreshFinanceViews();
    fsMarkReady('finance_variations');
  }, onErr)));
  financeUnsubs.push(listenWithRetry('customer_invoices', onErr => db.collection('customer_invoices').onSnapshot(snap => {
    customerInvoices = snap.docs.map(d => ({ ...d.data(), id: d.id }));
    refreshFinanceViews();
    fsMarkReady('customer_invoices');
  }, onErr)));
  financeUnsubs.push(listenWithRetry('finance_rates', onErr => db.collection('finance_rates').onSnapshot(snap => {
    financeRates = {};
    financePay = {};
    financeHourly = {};
    snap.docs.forEach(d => {
      const data = d.data();
      const pt = ['price', 'hourly', 'direct'].includes(data.pay_type) ? data.pay_type : 'day';
      financePay[d.id] = pt;
      if (pt === 'hourly') {
        // an hourly rate is turned into a cost per full day (hours per day, 8 unless set); AM or PM shifts are half
        const hr = parseFloat(data.hourly_rate), hpd = parseFloat(data.hours_per_day) || 8;
        financeHourly[d.id] = { rate: isNaN(hr) ? null : hr, hpd };
        if (!isNaN(hr)) financeRates[d.id] = Math.round(hr * hpd * 100) / 100;
      } else {
        const v = parseFloat(data.day_rate);
        if (!isNaN(v)) financeRates[d.id] = v;
      }
    });
    refreshFinanceViews();
    fsMarkReady('finance_rates');
  }, onErr)));
}

function stopFinanceSync() {
  financeUnsubs.forEach(u => u());
  financeUnsubs = [];
  financeJobs = {};
  financeCosts = [];
  financeVariations = [];
  financeRates = {};
  financePay = {};
  financeHourly = {};
  customerInvoices = [];
  // forget what was loaded so the next login never publishes from half-loaded data
  ['finance_jobs', 'finance_costs', 'finance_variations', 'finance_rates', 'customer_invoices', 'pos'].forEach(n => fsReady.delete(n));
  clearTimeout(fsTimer);
  fsLast = null;
}

let uiRefreshPending = false;

// True while the user is typing in a box inside this container (so we don't redraw it under them)
function isTypingIn(containerId) {
  const a = document.activeElement;
  const box = document.getElementById(containerId);
  return !!(a && box && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && box.contains(a));
}

// ---- Finance summary for GVD Logic ----
// GVD Logic (the job register) shows each linked job's cost from here. The figures come from computeSiteFinance, the same
// calculation as the Finance tab, so the two apps always agree. Written only by a management user, only once every source
// the calculation needs has loaded (never from cached or half-loaded data), and only for jobs whose figures have changed.
const FS_NEEDED = ['sites', 'shifts', 'pdfs', 'pos', 'settings', 'finance_jobs', 'finance_costs', 'finance_variations', 'finance_rates', 'customer_invoices'];
const fsReady = new Set();
let fsTimer = null;
let fsLast = null;   // site id -> signature of what is already stored
const fsSig = o => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));
const fs2 = n => n == null || isNaN(n) ? null : Math.round(n * 100) / 100;
function fsMarkReady(name) {
  dataArrived(arguments[0]);
  fsReady.add(name);
  if (!db || !currentUser || !isManagementUser(currentUser) || !FS_NEEDED.every(n => fsReady.has(n))) return;
  clearTimeout(fsTimer);
  fsTimer = setTimeout(publishFinanceSummary, 5000);
}
async function publishFinanceSummary() {
  try {
    if (!db || !currentUser || !isManagementUser(currentUser)) return;
    if (appSettings.finance_engine === 'server') return;   // the server works the figures out now (functions/financeEngine.js)
    if (!fsLast) {
      fsLast = {};
      const snap = await db.collection('finance_summary').get();
      snap.forEach(d => { const x = { ...d.data() }; delete x.updated_at; fsLast[d.id] = fsSig(x); });
    }
    const writes = [];
    allSites.forEach(site => {
      const f = computeSiteFinance(site);
      const rec = {
        site_id: String(site.id), site_address: site.address || '',
        value: fs2(f.value), variations_approved: fs2(f.variationsApproved), total_cost: fs2(f.totalCost), profit: fs2(f.profit),
        materials_invoiced: fs2(f.invoiced), labour_invoiced: fs2(f.labourInvoiced), labour_day_rate: fs2(f.labour),
        on_order: fs2(f.onOrder), extras: fs2(f.extras), labour_planned: fs2(f.labourPlanned)
      };
      const sig = fsSig(rec);
      if (fsLast[rec.site_id] !== sig) writes.push({ rec, sig });
    });
    for (let i = 0; i < writes.length; i += 400) {
      const batch = db.batch();
      writes.slice(i, i + 400).forEach(w => batch.set(db.collection('finance_summary').doc(w.rec.site_id), { ...w.rec, updated_at: new Date().toISOString() }));
      await batch.commit();
      writes.slice(i, i + 400).forEach(w => { fsLast[w.rec.site_id] = w.sig; });
    }
  } catch (err) { console.warn('Finance summary publish failed:', err); }
}

function refreshFinanceViews() {
  if (!currentUser || !isManagementUser(currentUser)) return;
  if (fsReady.size) { clearTimeout(fsTimer); if (FS_NEEDED.every(n => fsReady.has(n))) fsTimer = setTimeout(publishFinanceSummary, 5000); }
  const v = document.getElementById('view-finance');
  if (v && v.style.display !== 'none') renderFinanceView();
  if (activeSiteId) {
    const site = allSites.find(x => parseInt(x.id) === parseInt(activeSiteId));
    if (site) renderSiteFinance(site);
  }
}

function money(v) {
  const n = parseFloat(v) || 0;
  return (n < 0 ? '-£' : '£') + Math.abs(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Cost every booked shift so that a person's cost on any one day can NEVER exceed their day rate, however many jobs
 * they are booked on. The day is two halves (AM, PM). An AM shift uses the morning, a PM shift the afternoon, an
 * all-day shift both. Each half is worth half the day rate and is shared equally between the shifts using it:
 *   4 AM jobs on £200        -> £100 for the morning, £25 each
 *   2 all-day jobs on £200   -> £200 for the day, £100 each
 *   all-day + AM on £200     -> £200 for the day: £150 and £50
 * Worked in whole pence (largest remainder), so the shares add up to exactly the person's cost for the day.
 * Returns a Map of shift -> { frac (share of a day), pence, overlap (booked on more than one job in the same half) }.
 */
function allocateShiftCosts() {
  const groups = {};
  allShifts.forEach(sh => {
    if (!sh.operative_id || sh.is_drying_day) return;
    const k = `${sh.operative_id}|${sh.shift_date}`;
    (groups[k] = groups[k] || []).push(sh);
  });
  const out = new Map();
  Object.keys(groups).forEach(k => {
    const shifts = groups[k].slice().sort((x, y) => String(x.site_id).localeCompare(String(y.site_id)) || String(x.id).localeCompare(String(y.id)));
    const usesAm = sh => sh.shift_period !== 'pm';
    const usesPm = sh => sh.shift_period !== 'am';
    const am = shifts.filter(usesAm).length;
    const pm = shifts.filter(usesPm).length;
    const dayFrac = (am > 0 ? 0.5 : 0) + (pm > 0 ? 0.5 : 0);
    const opId = String(shifts[0].operative_id);
    const rate = financeRates[opId];
    const paid = financePay[opId] !== 'price' && rate != null;
    const totalPence = paid ? Math.round(rate * 100 * dayFrac) : 0;
    const weights = shifts.map(sh => (usesAm(sh) ? 0.5 / am : 0) + (usesPm(sh) ? 0.5 / pm : 0));
    const raw = weights.map(w => (dayFrac ? totalPence * w / dayFrac : 0));
    const pence = raw.map(Math.floor);
    let left = totalPence - pence.reduce((t, v) => t + v, 0);
    raw.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((x, y) => y.r - x.r || x.i - y.i).forEach(o => { if (left > 0) { pence[o.i]++; left--; } });
    shifts.forEach((sh, i) => out.set(sh, {
      frac: weights[i],
      pence: pence[i],
      overlap: (usesAm(sh) && am > 1) || (usesPm(sh) && pm > 1),
    }));
  });
  return out;
}

function computeSiteFinance(site) {
  const sid = String(site.id);
  const pos = allPOs.filter(po => String(po.site_id) === sid && po.status !== 'Cancelled');
  const invoicedAll = pos.filter(po => po.invoice_value != null).reduce((t, po) => t + (parseFloat(po.invoice_value) || 0), 0);
  // Operatives' invoices are labour, not materials
  const labourDocs = allPdfs.filter(f => isLabourInvoice(f) && String(f.site_id) === sid);
  const labourAllNet = labourDocs.reduce((t, f) => t + (parseFloat(f.invoice_net) || 0), 0);
  const labourInvoiced = Math.round(labourDocs.filter(labourInvoiceCounts).reduce((t, f) => t + (parseFloat(f.invoice_net) || 0), 0) * 100) / 100;
  const invoiced = Math.max(0, Math.round((invoicedAll - labourAllNet) * 100) / 100);
  const onOrder = pos.filter(po => po.invoice_value == null && po.est_value != null).reduce((t, po) => t + (parseFloat(po.est_value) || 0), 0);
  const extrasList = financeCosts.filter(c => String(c.site_id) === sid);
  const extras = extrasList.reduce((t, c) => t + (parseFloat(c.amount) || 0), 0);

  // Only shifts up to and including today count. Future (planned) shifts are shown separately and not costed.
  const todayKey = diaryDateKey(new Date());
  const byOp = {};
  let labour = 0, labourPlanned = 0;
  const noRate = new Set();
  // One person's cost on one day can never exceed their day rate: the day is worked out once per person across ALL sites
  // and shared out between the jobs (see allocateShiftCosts).
  const alloc = allocateShiftCosts();
  const cutoff = labourCutoff();
  let labourEstimate = 0;
  const doubleBooked = new Set();
  allShifts.filter(sh => String(sh.site_id) === sid && sh.operative_id && !sh.is_drying_day).forEach(sh => {
    const a = alloc.get(sh) || { frac: 0, pence: 0, overlap: false };
    const frac = a.frac;
    if ((sh.shift_date || '') >= cutoff && !isDirectPay(sh.operative_id)) {
      // from the cutoff, labour comes from invoices; the day-rate figure is only an estimate
      const r0 = financeRates[String(sh.operative_id)];
      if (financePay[String(sh.operative_id)] !== 'price' && r0 != null && (sh.shift_date || '') <= todayKey) labourEstimate += a.pence / 100;
      return;
    }
    if (a.overlap) {
      const u0 = allUsers.find(x => String(x.id) === String(sh.operative_id));
      doubleBooked.add(`${u0 ? u0.full_name : 'Unknown'} on ${sh.shift_date}`);
    }
    const rate = financeRates[String(sh.operative_id)];
    const priceWork = financePay[String(sh.operative_id)] === 'price';
    const isFuture = (sh.shift_date || '') > todayKey;
    const cost = priceWork || rate == null ? 0 : a.pence / 100;
    if (isFuture) { labourPlanned += cost; return; }
    const u = allUsers.find(x => String(x.id) === String(sh.operative_id));
    const name = u ? u.full_name : 'Unknown';
    if (rate == null && !priceWork) noRate.add(name);
    const row = byOp[sh.operative_id] = byOp[sh.operative_id] || { name, days: 0, cost: 0, priceWork };
    row.days = Math.round((row.days + frac) * 1000) / 1000;
    row.cost = Math.round((row.cost + cost) * 100) / 100;
    labour = Math.round((labour + cost) * 100) / 100;
  });

  // Job value = original quote + approved variations (omissions are negative). Pending ones are shown but not counted.
  const baseValue = financeJobs[sid] && financeJobs[sid].job_value != null ? parseFloat(financeJobs[sid].job_value) : null;
  const variations = financeVariations.filter(v => String(v.site_id) === sid).sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const variationsApproved = Math.round(variations.filter(v => v.status === 'approved').reduce((t, v) => t + (parseFloat(v.amount) || 0), 0) * 100) / 100;
  const variationsPending = Math.round(variations.filter(v => v.status === 'pending').reduce((t, v) => t + (parseFloat(v.amount) || 0), 0) * 100) / 100;
  const value = baseValue != null ? Math.round((baseValue + variationsApproved) * 100) / 100 : null;
  const totalCost = invoiced + labourInvoiced + onOrder + labour + extras;
  const profit = value != null ? value - totalCost : null;
  const margin = value ? (profit / value) * 100 : null;
  // Price-work people: what has been invoiced or logged against them on this job (already inside the totals above)
  const contractorTotals = {};
  allPdfs.filter(f => f.file_type === 'invoice' && String(f.site_id) === sid && f.contractor_id).forEach(f => {
    contractorTotals[f.contractor_id] = (contractorTotals[f.contractor_id] || 0) + (parseFloat(f.invoice_net) || 0);
  });
  extrasList.filter(c => c.contractor_id).forEach(c => {
    contractorTotals[c.contractor_id] = (contractorTotals[c.contractor_id] || 0) + (parseFloat(c.amount) || 0);
  });
  const contractors = Object.keys(contractorTotals).map(id => {
    const u = allUsers.find(x => String(x.id) === String(id));
    return { name: u ? u.full_name : 'Unknown', total: contractorTotals[id] };
  });
  return { contractors, value, baseValue, variations, variationsApproved, variationsPending, invoiced, labourInvoiced, labourEstimate, onOrder, labour, labourPlanned, extras, extrasList, byOp: Object.values(byOp), noRate: Array.from(noRate), doubleBooked: Array.from(doubleBooked), totalCost, profit, margin };
}

function profitColor(v) {
  return v == null ? 'var(--text-muted)' : v < 0 ? '#ef4444' : '#10b981';
}

function marginText(m) {
  return m == null || isNaN(m) ? '-' : m.toFixed(1) + '%';
}

// ---- Per-site Finance tab ----
function renderSiteFinance(site) {
  const host = document.getElementById('financeTabContainer');
  if (!host) return;
  if (isTypingIn('financeTabContainer')) { uiRefreshPending = true; return; }
  if (!currentUser || !isManagementUser(currentUser)) { host.innerHTML = ''; return; }
  const f = computeSiteFinance(site);

  const row = (label, val, sub) => `<tr><td>${label}${sub ? `<div style="font-size: 0.75rem; color: var(--text-muted);">${sub}</div>` : ''}</td><td style="text-align: right; white-space: nowrap;">${val}</td></tr>`;
  const labourRows = f.byOp.map(o => `<tr><td>${diaryEsc(o.name)}</td><td>${o.days} day${o.days === 1 ? '' : 's'}</td><td style="text-align: right;">${o.priceWork ? '<span style="color: var(--text-muted);">Price work - see invoices</span>' : money(o.cost)}</td></tr>`).join('');
  const dupIds = findDuplicateCostIds(f.extrasList);
  const costRows = f.extrasList.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.created_at || '').localeCompare(String(a.created_at || ''))).map(c => `<tr${dupIds.has(c.id) ? ` style="${DUP_ROW_STYLE}"` : ''}>
      <td>${diaryEsc(formatUKDate(c.date))}</td><td>${diaryEsc(c.description)}${dupIds.has(c.id) ? DUP_BADGE : ''}<div style="font-size: 0.75rem; color: var(--text-muted);">${diaryEsc(c.category || '')}</div></td>
      <td style="text-align: right;">${money(c.amount)}</td>
      <td style="white-space: nowrap;"><button type="button" class="btn btn-outline btn-sm fin-edit-cost" data-id="${diaryEsc(c.id)}" style="padding: 2px 8px;">Edit</button> <button type="button" class="btn btn-danger btn-sm fin-del-cost" data-id="${diaryEsc(c.id)}" style="padding: 2px 8px;">Delete</button></td></tr>`).join('');

  const fjT = financeJobs[String(site.id)] || {};
  const trackerInput = (key, label, type, ph) => `<label style="font-size: 0.75rem; color: var(--text-muted); display: block;">${label}<input type="${type}" class="form-control fin-track" data-key="${key}" value="${diaryEsc(fjT[key] || '')}"${ph ? ` placeholder="${ph}"` : ''} style="margin-top: 2px;"></label>`;
  host.innerHTML = `
    <div class="site-card" style="margin-bottom: 16px;">
      <h4 style="margin-bottom: 8px;">Job tracker <span style="font-weight: 400; font-size: 0.8rem; color: var(--text-muted);">- used by the finance reports. Install and completion dates come from the planner; only fill in dates here to override them.</span></h4>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px;">
        ${trackerInput('client', 'Client', 'text', 'e.g. Stoke City Council')}
        ${trackerInput('client_po', 'Client PO', 'text', '')}
        ${trackerInput('handover_date', 'Handover docs sent', 'date')}
        ${trackerInput('paid_date', 'Date paid', 'date')}
        ${trackerInput('install_override', 'Install date (override)', 'date')}
        ${trackerInput('completion_override', 'Completion date (override)', 'date')}
      </div>
      <label style="display: flex; gap: 8px; align-items: center; margin-top: 10px; cursor: pointer;"><input type="checkbox" id="finTrackIssues"${fjT.flag_issues ? ' checked' : ''}> <strong>Flag as ISSUES</strong></label>
      <input type="text" class="form-control fin-track" data-key="issue_note" value="${diaryEsc(fjT.issue_note || '')}" placeholder="What is the issue? (shows in the reports)" style="margin-top: 6px;">
    </div>
    <div class="site-card" style="margin-bottom: 16px;">
      <div style="display: flex; gap: 12px; align-items: center; flex-wrap: wrap;">
        <label for="finJobValue" style="font-weight: 700;">Original quote £ ex VAT</label>
        <input type="text" inputmode="decimal" autocomplete="off" id="finJobValue" class="form-control" step="0.01" min="0" value="${f.value != null ? f.value : ''}" placeholder="e.g. 10000" style="width: 180px;">
      </div>
      ${f.value == null ? '<p style="color: var(--warning); font-size: 0.85rem; margin-top: 8px;">Enter the original quote to see profit and margin.</p>' : ''}
      ${f.baseValue != null && f.variations.length ? `<p style="margin-top: 8px; font-size: 0.9rem;">Quote ${money(f.baseValue)} ${f.variationsApproved < 0 ? '−' : '+'} variations ${money(Math.abs(f.variationsApproved))} = <strong>current job value ${money(f.value)}</strong>${f.variationsPending ? ` <span style="color: var(--warning);">(${money(f.variationsPending)} of pending variations not included)</span>` : ''}</p>` : ''}
      ${isOwnerOrAdminUser(currentUser) ? `<div style="margin-top: 12px;"><button type="button" class="btn btn-primary" id="finCreateInvoice" style="width: auto;">🧾 Create invoice for ${f.value != null ? money(f.value) : 'the job'}</button></div>` : ''}
    </div>
    <div class="site-card" style="margin-bottom: 16px;">
      <h4 style="margin-bottom: 4px;">Variations</h4>
      <p style="color: var(--text-muted); font-size: 0.8rem; margin-bottom: 8px;">Extra or omitted works agreed after the quote. Approved variations change the job value, and so profit, margin and the invoice. Use a minus for omissions.</p>
      ${f.variations.length ? `<div style="overflow-x: auto; margin-bottom: 10px;"><table class="rep-table"><thead><tr><th>Ref</th><th>Date</th><th>Description of works</th><th style="text-align: right;">Amount</th><th>Status</th><th></th></tr></thead><tbody>${f.variations.map((v, i) => `<tr>
        <td><strong>${diaryEsc(v.ref || 'VO' + (i + 1))}</strong></td><td>${diaryEsc(formatUKDate(v.date))}</td><td style="white-space: normal;">${diaryEsc(v.description)}</td>
        <td style="text-align: right; white-space: nowrap; ${parseFloat(v.amount) < 0 ? 'color: #ef4444;' : ''}">${money(v.amount)}</td>
        <td><select class="form-control fin-var-status" data-id="${diaryEsc(v.id)}" style="min-height: 30px; padding: 2px 6px; width: auto;"><option value="approved"${v.status === 'approved' ? ' selected' : ''}>Approved</option><option value="pending"${v.status === 'pending' ? ' selected' : ''}>Pending</option><option value="rejected"${v.status === 'rejected' ? ' selected' : ''}>Rejected</option></select></td>
        <td style="white-space: nowrap;"><button type="button" class="btn btn-outline btn-sm fin-var-edit" data-id="${diaryEsc(v.id)}" style="padding: 2px 8px;">Edit</button> <button type="button" class="btn btn-danger btn-sm fin-var-del" data-id="${diaryEsc(v.id)}" style="padding: 2px 8px;">✕</button></td></tr>`).join('')}</tbody></table></div>` : ''}
      <form id="finVarForm" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px;">
        <input type="text" id="finVarDesc" class="form-control" placeholder="Description of the works" required style="grid-column: span 2;">
        <input type="text" inputmode="decimal" autocomplete="off" id="finVarAmount" class="form-control" placeholder="£ ex VAT (minus to omit)" required>
        <input type="date" id="finVarDate" class="form-control" value="${diaryDateKey(new Date())}" required>
        <select id="finVarStatus" class="form-control"><option value="approved">Approved</option><option value="pending">Pending</option></select>
        <button type="submit" class="btn btn-primary">+ Add variation</button>
      </form>
    </div>
    ${(() => {
      const invs = customerInvoices.filter(i => String(i.site_id) === String(site.id)).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
      if (!invs.length) return '';
      return `<div class="site-card" style="margin-bottom: 16px;"><h4 style="margin-bottom: 8px;">Invoices raised</h4><table class="planner-table" style="min-width: 0;"><tbody>${invs.map(i => `<tr>
        <td><strong>${diaryEsc(i.number)}</strong><div style="font-size: 0.75rem; color: var(--text-muted);">${diaryEsc(formatUKDate(i.invoice_date))} · ${diaryEsc(i.customer_name)}</div></td>
        <td style="text-align: right; white-space: nowrap;">${money((i.total_pence || 0) / 100)}${i.cis_applied ? `<div style="font-size: 0.7rem; color: var(--text-muted);">CIS ${i.cis_rate}% · payable ${money((i.payable_pence || 0) / 100)}</div>` : ''}</td>
        <td style="text-align: right;"><button type="button" class="btn btn-outline btn-sm ci-download" data-id="${diaryEsc(i.id)}" style="padding: 2px 10px;">PDF</button></td></tr>`).join('')}</tbody></table></div>`;
    })()}

    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 16px;">
      <div class="site-card"><div style="font-size: 0.75rem; color: var(--text-muted);">JOB VALUE</div><div style="font-size: 1.3rem; font-weight: 800;">${f.value != null ? money(f.value) : '-'}</div></div>
      <div class="site-card"><div style="font-size: 0.75rem; color: var(--text-muted);">TOTAL COST</div><div style="font-size: 1.3rem; font-weight: 800;">${money(f.totalCost)}</div></div>
      <div class="site-card"><div style="font-size: 0.75rem; color: var(--text-muted);">${f.profit != null && f.profit < 0 ? 'LOSS' : 'PROFIT'}</div><div style="font-size: 1.3rem; font-weight: 800; color: ${profitColor(f.profit)};">${f.profit != null ? money(f.profit) : '-'}</div></div>
      <div class="site-card"><div style="font-size: 0.75rem; color: var(--text-muted);">MARGIN</div><div style="font-size: 1.3rem; font-weight: 800; color: ${profitColor(f.profit)};">${marginText(f.margin)}</div></div>
    </div>

    <div class="site-card" style="margin-bottom: 16px;">
      <h4 style="margin-bottom: 8px;">Where the money goes</h4>
      <table class="planner-table" style="min-width: 0;"><tbody>
        ${row('Materials invoiced', money(f.invoiced), 'From imported invoices (ex VAT)')}
        ${row('Materials on order', money(f.onOrder), 'POs raised but not yet invoiced (estimates)')}
        ${row('Labour (day rates)', money(f.labour), labourFromInvoices() ? `Shifts before ${formatUKDate(labourCutoff())} only` : (f.labourPlanned > 0 ? `Shifts up to today only. ${money(f.labourPlanned)} of future shifts not counted yet` : 'Shifts up to and including today'))}
        ${labourFromInvoices() ? row('Labour invoiced', money(f.labourInvoiced), `From operatives' weekly invoices (ex VAT) for weeks from ${formatUKDate(labourCutoff())}.${f.labourEstimate ? ` For reference only, days booked since then at day rates would be about ${money(f.labourEstimate)} - not counted` : ''}`) : ''}
        ${row('Extra costs', money(f.extras))}
        ${row('<strong>Total cost</strong>', '<strong>' + money(f.totalCost) + '</strong>')}
      </tbody></table>
      ${f.doubleBooked && f.doubleBooked.length ? `<p style="color: var(--warning); font-size: 0.85rem; margin-top: 8px;">⚠️ Booked on more than one job at the same time: ${diaryEsc(f.doubleBooked.join('; '))}. Their day rate is shared between those jobs, never charged twice.</p>` : ''}
      ${f.noRate.length ? `<p style="color: var(--warning); font-size: 0.85rem; margin-top: 8px;">⚠️ No day rate set for: ${diaryEsc(f.noRate.join(', '))}. Their shifts cost £0 until a rate is added (Admin Settings, or the Finance page).</p>` : ''}
    </div>

    <div class="site-card" style="margin-bottom: 16px;">
      <h4 style="margin-bottom: 8px;">Labour on this job</h4>
      ${labourRows ? `<table class="planner-table" style="min-width: 0;"><tbody>${labourRows}</tbody></table>` : '<p style="color: var(--text-muted);">No shifts with a day rate yet.</p>'}
    </div>

    <div class="site-card">
      <h4 style="margin-bottom: 8px;">Extra costs</h4>
      <form id="finSiteCostForm" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; margin-bottom: 10px;">
        <input type="text" id="finSiteCostDesc" class="form-control" placeholder="Description" required>
        <select id="finSiteCostCategory" class="form-control"><option>Materials</option><option>Plant / equipment hire</option><option>Subcontractor</option><option>Waste / skips</option><option>Travel / fuel</option><option>Other</option></select>
        <input type="text" inputmode="decimal" autocomplete="off" id="finSiteCostAmount" class="form-control" step="0.01" min="0" placeholder="£ ex VAT" required>
        <input type="date" id="finSiteCostDate" class="form-control" value="${diaryDateKey(new Date())}" required>
        <button type="submit" class="btn btn-primary">+ Add cost</button>
      </form>
      ${costRows ? `<div style="overflow: auto; max-height: 300px; border: 1px solid var(--border-color); border-radius: var(--radius-sm);"><table class="planner-table" style="min-width: 0;"><tbody>${costRows}</tbody></table></div>` : '<p style="color: var(--text-muted);">No extra costs logged.</p>'}
    </div>`;

  host.querySelector('#finJobValue').addEventListener('change', ev => saveJobValue(site.id, ev.target.value));
  const saveTrack = (patch) => db.collection('finance_jobs').doc(String(site.id)).set({ site_id: String(site.id), ...patch, updated_at: new Date().toISOString() }, { merge: true }).catch(err => alert('Could not save: ' + err.message));
  host.querySelectorAll('.fin-track').forEach(inp => inp.addEventListener('change', () => saveTrack({ [inp.dataset.key]: inp.value.trim() || null })));
  host.querySelector('#finTrackIssues').addEventListener('change', ev => saveTrack({ flag_issues: ev.target.checked }));
  host.querySelector('#finVarForm').addEventListener('submit', ev => {
    ev.preventDefault();
    addVariation(site.id, host.querySelector('#finVarDesc').value, host.querySelector('#finVarAmount').value, host.querySelector('#finVarDate').value, host.querySelector('#finVarStatus').value);
  });
  host.querySelectorAll('.fin-var-status').forEach(sel => sel.addEventListener('change', () => db.collection('finance_variations').doc(sel.dataset.id).update({ status: sel.value, updated_by: currentUser.full_name, updated_at: new Date().toISOString() }).catch(err => alert('Could not save: ' + err.message))));
  host.querySelectorAll('.fin-var-edit').forEach(b => b.addEventListener('click', () => editVariation(b.dataset.id)));
  host.querySelectorAll('.fin-var-del').forEach(b => b.addEventListener('click', () => deleteVariation(b.dataset.id)));
  const ciBtn = host.querySelector('#finCreateInvoice');
  if (ciBtn) ciBtn.addEventListener('click', () => openCustomerInvoiceModal(site.id));
  host.querySelectorAll('.ci-download').forEach(b => b.addEventListener('click', () => {
    const rec = customerInvoices.find(x => x.id === b.dataset.id);
    if (rec) ciDownloadPdf(rec).catch(e => alert('Could not create the PDF: ' + e.message));
  }));
  host.querySelector('#finSiteCostForm').addEventListener('submit', ev => {
    ev.preventDefault();
    addFinanceCost(site.id, host.querySelector('#finSiteCostDesc').value, host.querySelector('#finSiteCostCategory').value,
      host.querySelector('#finSiteCostAmount').value, host.querySelector('#finSiteCostDate').value);
  });
  host.querySelectorAll('.fin-del-cost').forEach(b => b.addEventListener('click', () => deleteFinanceCost(b.dataset.id)));
  host.querySelectorAll('.fin-edit-cost').forEach(b => b.addEventListener('click', () => openCostEdit(b.dataset.id)));
}

async function saveJobValue(siteId, raw) {
  if (!db || !isManagementUser(currentUser)) return;
  const v = raw === '' ? null : parseFloat(raw);
  await db.collection('finance_jobs').doc(String(siteId)).set({ site_id: String(siteId), job_value: isNaN(v) ? null : v, updated_at: new Date().toISOString() }, { merge: true })
    .catch(err => alert('Could not save: ' + err.message));
}

// Labour is costed from the operatives' weekly invoices (default). 'day_rate' puts the old automatic day-rate costing back.
function labourFromInvoices() { return appSettings.labour_costing !== 'day_rate'; }
// Invoice-based labour starts on this date (a Monday). Earlier shifts keep costing at day rates, exactly as before.
function labourCutoff() { return labourFromInvoices() ? (appSettings.labour_invoices_from || '2026-10-19') : '9999-12-31'; }
// A labour invoice counts if it covers a week from the cutoff on, or is for a price-work person (always counted), or has no week recorded (older invoices).
// An invoice for an earlier week from someone on day rates would double count shifts already costed, so it is left out.
function labourInvoiceCounts(f) {
  if (!isLabourInvoice(f)) return false;
  if (!f.week_start || f.week_start >= labourCutoff()) return true;
  return financePay[String(f.contractor_id)] === 'price';
}
function isLabourInvoice(f) { return f.file_type === 'invoice' && (f.cost_type === 'labour' || !!f.contractor_id); }

function priceWorkUsers() {
  return allUsers.filter(u => u.status === 'Active' && !isDirectPay(u.id) && (labourFromInvoices() || financePay[String(u.id)] === 'price'))
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
}

// Costs on the same job with the same description and amount - flagged for admin to review
function findDuplicateCostIds(costs) {
  const groups = {};
  costs.forEach(c => {
    const key = [c.site_id, String(c.description || '').trim().toLowerCase(), Math.round((parseFloat(c.amount) || 0) * 100)].join('|');
    (groups[key] = groups[key] || []).push(c.id);
  });
  const dup = new Set();
  Object.values(groups).forEach(ids => { if (ids.length > 1) ids.forEach(id => dup.add(id)); });
  return dup;
}
const DUP_ROW_STYLE = 'background: rgba(239, 68, 68, 0.18); box-shadow: inset 4px 0 0 var(--danger);';
const DUP_BADGE = ' <span style="color: #fca5a5; font-size: 0.72rem; font-weight: 700; white-space: nowrap;">⚠️ Possible duplicate - review</span>';

async function addFinanceCost(siteId, description, category, amount, date) {
  if (!db || !isManagementUser(currentUser)) return;
  const amt = parseFloat(amount);
  if (!description.trim() || isNaN(amt) || !date) { alert('Please fill in the description, amount and date.'); return; }
  const id = 'cost_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  await db.collection('finance_costs').doc(id).set({
    site_id: String(siteId), description: description.trim(), category, amount: Math.round(amt * 100) / 100, date,
    added_by: currentUser.full_name, created_at: new Date().toISOString()
  }).catch(err => alert('Could not save: ' + err.message));
  showGreenToast('Cost added');
}

async function deleteFinanceCost(id) {
  if (!db || !isManagementUser(currentUser) || !confirm('Delete this cost?')) return;
  await db.collection('finance_costs').doc(String(id)).delete().catch(console.warn);
}

// ---- Full Finance page ----
function renderFinanceView(force) {
  if (!currentUser || !isManagementUser(currentUser)) return;
  if (!force && isTypingIn('view-finance')) { uiRefreshPending = true; return; }
  const statusF = document.getElementById('finFilterStatus').value;
  const q = (document.getElementById('finSearch').value || '').toLowerCase();
  const sites = allSites
    .filter(siteInScope)
    .filter(s => statusF === 'all' || (statusF === 'archived' ? s.is_archived : !s.is_archived))
    .filter(s => !q || String(s.address).toLowerCase().includes(q))
    .sort((a, b) => String(a.address).localeCompare(String(b.address)));
  const data = sites.map(s => ({ site: s, f: computeSiteFinance(s) }));

  const tot = data.reduce((t, d) => {
    if (d.f.value != null) { t.value += d.f.value; t.costOfValued += d.f.totalCost; }
    t.cost += d.f.totalCost;
    return t;
  }, { value: 0, cost: 0, costOfValued: 0 });
  const profit = tot.value - tot.costOfValued;
  const margin = tot.value ? profit / tot.value * 100 : null;
  const box = (label, val, color) => `<div class="site-card"><div style="font-size: 0.75rem; color: var(--text-muted);">${label}</div><div style="font-size: 1.3rem; font-weight: 800;${color ? ` color: ${color};` : ''}">${val}</div></div>`;
  document.getElementById('finSummary').innerHTML =
    box('TOTAL JOB VALUE (jobs with a value)', money(tot.value)) + box('TOTAL COST (all shown jobs)', money(tot.cost)) +
    box(profit < 0 ? 'LOSS (jobs with a value)' : 'PROFIT (jobs with a value)', money(profit), profitColor(profit)) + box('MARGIN', marginText(margin), profitColor(profit));

  document.getElementById('finJobsBody').innerHTML = data.length ? data.map(({ site, f }) => `<tr class="fin-job-row" data-site="${diaryEsc(site.id)}" style="cursor: pointer;">
      <td><strong>${diaryEsc(site.address)}</strong>${site.is_archived ? ' <small>(archived)</small>' : ''}</td>
      <td data-label="Job value">${f.value != null ? money(f.value) : '<span style="color: var(--warning);">not set</span>'}${f.variations.some(v => v.status === 'approved') ? `<div style="font-size: 0.7rem; color: var(--text-muted);">incl. ${money(f.variationsApproved)} variations</div>` : ''}</td>
      <td data-label="Materials invoiced">${money(f.invoiced)}</td><td data-label="On order">${money(f.onOrder)}</td><td data-label="Labour">${money(f.labour + f.labourInvoiced)}</td><td data-label="Extra costs">${money(f.extras)}</td>
      <td data-label="Total cost"><strong>${money(f.totalCost)}</strong></td>
      <td data-label="Profit / loss" style="color: ${profitColor(f.profit)}; font-weight: 700;">${f.profit != null ? money(f.profit) : '-'}</td>
      <td data-label="Margin" style="color: ${profitColor(f.profit)}; font-weight: 700;">${marginText(f.margin)}</td></tr>`).join('')
    : '<tr><td colspan="9" style="color: var(--text-muted);">No jobs found.</td></tr>';
  document.querySelectorAll('.fin-job-row').forEach(r => r.addEventListener('click', () => openSiteFinance(r.dataset.site)));

  // Cost form site list + ledger
  const costSite = document.getElementById('finCostSite');
  const prev = costSite.value;
  costSite.innerHTML = allSites.filter(s => !s.is_archived && inBranch(s)).map(s => `<option value="${diaryEsc(s.id)}">${diaryEsc(s.address)}</option>`).join('');
  if (prev) costSite.value = prev;
  const dateEl = document.getElementById('finCostDate');
  if (!dateEl.value) dateEl.value = diaryDateKey(new Date());
  // Ledger: newest first, optionally one job, scrolls inside its own box
  const costFilter = document.getElementById('finCostFilterSite');
  const prevFilter = costFilter.value;
  costFilter.innerHTML = '<option value="">All jobs</option>' + allSites.filter(inBranch).map(x => `<option value="${diaryEsc(x.id)}">${diaryEsc(x.address)}</option>`).join('');
  costFilter.value = prevFilter;
  const ledger = financeCosts.filter(c => (!costFilter.value || String(c.site_id) === costFilter.value) && inBranch(allSites.find(s => String(s.id) === String(c.site_id))))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const ledgerDupIds = findDuplicateCostIds(financeCosts);
  const ledgerDupCount = ledger.filter(c => ledgerDupIds.has(c.id)).length;
  const ledgerTotal = ledger.reduce((t, c) => t + (parseFloat(c.amount) || 0), 0);
  document.getElementById('finCostsCount').textContent = `${ledger.length} cost${ledger.length === 1 ? '' : 's'} · ${money(ledgerTotal)} · newest first${ledgerDupCount ? ` · ⚠️ ${ledgerDupCount} possible duplicate${ledgerDupCount === 1 ? '' : 's'} highlighted` : ''}`;
  document.getElementById('finCostsBody').innerHTML = ledger.map(c => {
      const site = allSites.find(s => String(s.id) === String(c.site_id));
      const isDup = ledgerDupIds.has(c.id);
      return `<tr${isDup ? ` style="${DUP_ROW_STYLE}"` : ''}><td>${diaryEsc(formatUKDate(c.date))}</td><td data-label="Job">${diaryEsc(site ? site.address : 'Unknown job')}</td><td data-label="Description">${diaryEsc(c.description)}${isDup ? DUP_BADGE : ''}</td><td data-label="Category">${diaryEsc(c.category || '')}</td><td data-label="Amount">${money(c.amount)}</td>
        <td style="white-space: nowrap;"><button type="button" class="btn btn-outline btn-sm fin-edit-cost" data-id="${diaryEsc(c.id)}" style="padding: 2px 8px;">Edit</button> <button type="button" class="btn btn-danger btn-sm fin-del-cost" data-id="${diaryEsc(c.id)}" style="padding: 2px 8px;">Delete</button></td></tr>`;
    }).join('') || '<tr><td colspan="6" style="color: var(--text-muted);">No extra costs logged.</td></tr>';
  document.querySelectorAll('#finCostsBody .fin-del-cost').forEach(b => b.addEventListener('click', () => deleteFinanceCost(b.dataset.id)));
  document.querySelectorAll('#finCostsBody .fin-edit-cost').forEach(b => b.addEventListener('click', () => openCostEdit(b.dataset.id)));

  updateLabourModeUi();
  // Day rates (Owner / Admin can edit)
  const canEditRates = isOwnerOrAdminUser(currentUser);
  document.getElementById('finRatesCard').style.display = '';
  document.getElementById('finRatesBody').innerHTML = allUsers.filter(u => u.status === 'Active' && inBranch(u))
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name))).map(u => {
      const pt = financePay[String(u.id)] || 'day';
      const price = pt === 'price';
      const hourly = pt === 'hourly';
      const rate = financeRates[String(u.id)];
      const hh = financeHourly[String(u.id)] || {};
      const ptLabel = { day: 'Day rate', price: 'Price work', hourly: 'Hourly - direct employee', direct: 'Day rate - direct employee' };
      return `<tr>
        <td>${diaryEsc(u.full_name)}</td><td data-label="Role">${diaryEsc(u.role)}</td>
        <td data-label="Paid by">${canEditRates
          ? `<select class="form-control fin-paytype" data-user="${diaryEsc(u.id)}" style="min-height: 32px; padding: 2px 8px; width: auto;">${Object.keys(ptLabel).map(k => `<option value="${k}"${pt === k ? ' selected' : ''}>${ptLabel[k]}</option>`).join('')}</select>`
          : ptLabel[pt]}</td>
        <td data-label="Rate">${price ? '<span style="color: var(--text-muted);">invoiced</span>' : hourly
          ? (canEditRates
            ? `<input type="text" inputmode="decimal" autocomplete="off" class="form-control fin-hourly" data-user="${diaryEsc(u.id)}" value="${hh.rate != null ? hh.rate : ''}" placeholder="£ per hour" style="width: 110px; min-height: 32px; padding: 2px 8px; display: inline-block;"> × <input type="text" inputmode="decimal" autocomplete="off" class="form-control fin-hpd" data-user="${diaryEsc(u.id)}" value="${hh.hpd || 8}" style="width: 60px; min-height: 32px; padding: 2px 8px; display: inline-block;"> h/day <span style="color: var(--text-muted); font-size: 0.75rem;">${rate != null ? '= ' + money(rate) + ' a day' : ''}</span>`
            : (hh.rate != null ? `${money(hh.rate)}/h × ${hh.hpd || 8}h` : 'not set'))
          : canEditRates
          ? `<input type="text" inputmode="decimal" autocomplete="off" class="form-control fin-rate" data-user="${diaryEsc(u.id)}" value="${rate != null ? rate : ''}" placeholder="not set" style="width: 140px; min-height: 32px; padding: 2px 8px;">`
          : (rate != null ? money(rate) : 'not set')}</td></tr>`;
    }).join('');
  document.querySelectorAll('.fin-rate').forEach(inp => inp.addEventListener('change', () => {
    const v = inp.value === '' ? null : parseFloat(inp.value);
    if (v == null || !isNaN(v)) db.collection('finance_rates').doc(String(inp.dataset.user)).set({ user_id: String(inp.dataset.user), day_rate: v }, { merge: true }).catch(console.warn);
  }));
  const saveHourly = user => {
    const r = document.querySelector(`.fin-hourly[data-user="${user}"]`), h = document.querySelector(`.fin-hpd[data-user="${user}"]`);
    const rate = r && r.value !== '' ? parseFloat(r.value) : null, hpd = h && h.value !== '' ? parseFloat(h.value) : 8;
    if ((rate != null && isNaN(rate)) || isNaN(hpd)) return;
    db.collection('finance_rates').doc(String(user)).set({ user_id: String(user), hourly_rate: rate, hours_per_day: hpd }, { merge: true }).catch(console.warn);
  };
  document.querySelectorAll('.fin-hourly, .fin-hpd').forEach(inp => inp.addEventListener('change', () => saveHourly(inp.dataset.user)));
  document.querySelectorAll('.fin-paytype').forEach(sel => sel.addEventListener('change', () => {
    db.collection('finance_rates').doc(String(sel.dataset.user)).set({ user_id: String(sel.dataset.user), pay_type: sel.value }, { merge: true }).catch(console.warn);
  }));
}

function openSiteFinance(siteId) {
  showView('view-projects');
  loadProjectPage(parseInt(siteId));
  const tabBtn = document.getElementById('tabFinanceBtn');
  if (tabBtn) tabBtn.click();
}

function openCostEdit(id) {
  const c = financeCosts.find(x => String(x.id) === String(id));
  if (!c || !isManagementUser(currentUser)) return;
  document.getElementById('costEditId').value = c.id;
  document.getElementById('costEditSite').innerHTML = allSites.map(x => `<option value="${diaryEsc(x.id)}"${String(x.id) === String(c.site_id) ? ' selected' : ''}>${diaryEsc(x.address)}${x.is_archived ? ' (archived)' : ''}</option>`).join('');
  document.getElementById('costEditDesc').value = c.description || '';
  document.getElementById('costEditCategory').value = c.category || 'Other';
  document.getElementById('costEditAmount').value = c.amount != null ? c.amount : '';
  document.getElementById('costEditDate').value = c.date || diaryDateKey(new Date());
  openModal('modalCostEdit');
}

async function handleSaveCostEdit(e) {
  e.preventDefault();
  if (!db || !isManagementUser(currentUser)) return;
  const id = document.getElementById('costEditId').value;
  const amt = parseFloat(String(document.getElementById('costEditAmount').value).replace(/[£,\s]/g, ''));
  if (isNaN(amt)) { alert('Please enter a valid amount.'); return; }
  await db.collection('finance_costs').doc(String(id)).update({
    site_id: document.getElementById('costEditSite').value,
    description: document.getElementById('costEditDesc').value.trim(),
    category: document.getElementById('costEditCategory').value,
    amount: Math.round(amt * 100) / 100,
    date: document.getElementById('costEditDate').value,
    edited_by: currentUser.full_name,
    edited_at: new Date().toISOString()
  }).catch(err => { alert('Could not save: ' + err.message); });
  closeModal('modalCostEdit');
  showGreenToast('Cost updated');
}

function updateLabourModeUi() {
  const sel = document.getElementById('finLabourMode');
  if (!sel) return;
  sel.value = labourFromInvoices() ? 'invoices' : 'day_rate';
  sel.disabled = !isOwnerOrAdminUser(currentUser);
  const fromEl = document.getElementById('finLabourFrom');
  if (fromEl) { fromEl.value = appSettings.labour_invoices_from || '2026-10-19'; fromEl.style.display = labourFromInvoices() ? '' : 'none'; fromEl.disabled = !isOwnerOrAdminUser(currentUser); }
  document.getElementById('finLabourModeHelp').textContent = labourFromInvoices()
    ? "Shifts from the start date below no longer cost anything by themselves: each operative's weekly invoice is imported on the Invoices tab and its amounts are added to the jobs it covers. Earlier shifts keep their day-rate cost, so past jobs are unchanged. Direct employees (set to Hourly or Direct below) are always costed from their shifts."
    : 'Every booked shift (up to today) costs the person\'s day rate against the job, automatically. Operatives set to price work are costed from their invoices.';
  const rates = document.getElementById('finRatesCard');
  if (rates) rates.style.opacity = '';
}

async function addVariation(siteId, description, amountRaw, date, status) {
  if (!db || !isManagementUser(currentUser)) return;
  const amt = parseFloat(String(amountRaw).replace(/[£,\s]/g, ''));
  if (isNaN(amt) || amt === 0) { alert('Enter the variation amount (use a minus for an omission).'); return; }
  if (!String(description).trim()) { alert('Describe the works.'); return; }
  const sid = String(siteId);
  const n = financeVariations.filter(v => String(v.site_id) === sid).reduce((m, v) => Math.max(m, parseInt(String(v.ref || '').replace(/\D/g, '')) || 0), 0) + 1;
  const id = 'var_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  await db.collection('finance_variations').doc(id).set({
    id, site_id: sid, ref: 'VO' + n, description: String(description).trim(), amount: Math.round(amt * 100) / 100,
    date: date || diaryDateKey(new Date()), status: status === 'pending' ? 'pending' : 'approved',
    created_by: currentUser.full_name, created_at: new Date().toISOString()
  }).catch(err => alert('Could not save: ' + err.message));
  showGreenToast(`Variation VO${n} added`);
}
function editVariation(id) {
  const v = financeVariations.find(x => x.id === id);
  if (!v) return;
  const desc = prompt('Description of the works:', v.description || '');
  if (desc === null) return;
  const amtRaw = prompt('Amount £ ex VAT (minus for an omission):', v.amount);
  if (amtRaw === null) return;
  const amt = parseFloat(String(amtRaw).replace(/[£,\s]/g, ''));
  if (isNaN(amt) || !desc.trim()) { alert('Description and a valid amount are needed.'); return; }
  db.collection('finance_variations').doc(id).update({ description: desc.trim(), amount: Math.round(amt * 100) / 100, updated_by: currentUser.full_name, updated_at: new Date().toISOString() }).catch(err => alert('Could not save: ' + err.message));
}
function deleteVariation(id) {
  const v = financeVariations.find(x => x.id === id);
  if (!v || !confirm(`Delete variation ${v.ref || ''} (${money(v.amount)})? The job value will change.`)) return;
  db.collection('finance_variations').doc(id).delete().catch(err => alert('Could not delete: ' + err.message));
}

function updateUserModalPayUi() {
  const pt = document.getElementById('userModalPayType').value;
  document.getElementById('userModalRateLabel').textContent = pt === 'hourly' ? 'Hourly rate £' : 'Day rate £';
  document.getElementById('userModalHoursWrap').style.display = pt === 'hourly' ? '' : 'none';
}

function setupFinanceListeners() {
  document.getElementById('userModalPayType').addEventListener('change', updateUserModalPayUi);
  document.getElementById('finLabourFrom').addEventListener('change', async ev => {
    if (!isOwnerOrAdminUser(currentUser)) return;
    const v = ev.target.value;
    if (!v || new Date(v + 'T12:00:00').getDay() !== 1) { alert('Pick a Monday so whole weeks switch over together.'); updateLabourModeUi(); return; }
    if (!confirm(`Invoice-based labour will apply to shifts from ${formatUKDate(v)}. Shifts before that cost day rates. Continue?`)) { updateLabourModeUi(); return; }
    appSettings.labour_invoices_from = v;
    try { await db.collection('settings').doc('app').set({ labour_invoices_from: v }, { merge: true }); showGreenToast('Start date updated'); } catch (err) { alert('Could not save: ' + err.message); }
    refreshFinanceViews(); renderActiveView(); updateLabourModeUi();
  });
  document.getElementById('finLabourMode').addEventListener('change', async ev => {
    if (!isOwnerOrAdminUser(currentUser)) return;
    const v = ev.target.value === 'day_rate' ? 'day_rate' : 'invoices';
    if (!confirm(v === 'invoices' ? 'Cost labour from weekly invoices from the start date? Shifts from that date will stop costing day rates.' : 'Go back to automatic day-rate labour costing? Shift costs will be counted again in every job and report.')) { updateLabourModeUi(); return; }
    appSettings.labour_costing = v;
    try { await db.collection('settings').doc('app').set({ labour_costing: v }, { merge: true }); showGreenToast('Labour costing updated'); }
    catch (err) { alert('Could not save: ' + err.message); }
    refreshFinanceViews(); renderActiveView(); updateLabourModeUi();
  });
  document.getElementById('finCostFilterSite').addEventListener('change', renderFinanceView);
  document.getElementById('costEditForm').addEventListener('submit', handleSaveCostEdit);
  document.getElementById('btnCostEditDelete').addEventListener('click', async () => {
    const id = document.getElementById('costEditId').value;
    closeModal('modalCostEdit');
    await deleteFinanceCost(id);
  });
  // Tidy typed amounts like "£1,250.50" into plain numbers
  document.addEventListener('change', ev => {
    const t = ev.target;
    if (t && t.tagName === 'INPUT' && t.getAttribute('inputmode') === 'decimal') t.value = t.value.replace(/[£,\s]/g, '');
  }, true);
  // Redraw anything that was held back while typing
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!uiRefreshPending || isTypingIn('view-finance') || isTypingIn('financeTabContainer') || isTypingIn('poTabContainer') || isTypingIn('plannerTableBody')) return;
      uiRefreshPending = false;
      refreshFinanceViews();
      renderActiveView();
      if (activeSiteId) {
        const site = allSites.find(x => parseInt(x.id) === parseInt(activeSiteId));
        if (site) renderPOTab(site);
      }
    }, 200);
  });

  document.getElementById('finFilterStatus').addEventListener('change', renderFinanceView);
  document.getElementById('finSearch').addEventListener('input', renderFinanceView);
  document.getElementById('finCostForm').addEventListener('submit', ev => {
    ev.preventDefault();
    addFinanceCost(document.getElementById('finCostSite').value, document.getElementById('finCostDesc').value,
      document.getElementById('finCostCategory').value, document.getElementById('finCostAmount').value, document.getElementById('finCostDate').value);
    document.getElementById('finCostDesc').value = '';
    document.getElementById('finCostAmount').value = '';
  });
}


// Open the planner or labour sheet in a window of its own, so they can sit on two screens
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-newwin]');
  if (!b) return;
  const w = window.open(location.pathname + '?view=' + b.dataset.newwin, 'gvd_' + b.dataset.newwin, 'popup=yes,width=1500,height=950');
  if (w) w.focus();
});
