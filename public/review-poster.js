// Social media poster from 5-star reviews (Feedback page). Data protection: the poster never carries a customer's name, address or
// contact details; emails, phone numbers and postcodes are stripped from the comment, and every quote can be checked before it is made.
const RP_W = 1080, RP_H = 1350, RP_MAX = 4, RP_FOOT = 'gvd_poster_footer';
const rpScrub = t => String(t || '')
  .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '…')
  .replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, '…')
  .replace(/(?:\+44\s?|\b0)(?:\d[\s-]?){9,10}\b/g, '…')
  .replace(/\s+/g, ' ').trim();
// words from the customer's own name or address that also appear in their comment
const rpMentions = (f, text) => [...new Set(`${f.customer_name || ''} ${f.customer_address || ''} ${f.site_address || ''}`.split(/[^A-Za-z']+/))]
  .filter(w => w.length > 3 && !/^(road|street|avenue|close|drive|lane|court|house|flat|grove|crescent|place|stoke|trent|great|good|very|work)$/i.test(w))
  .filter(w => new RegExp(`\\b${w}\\b`, 'i').test(text));

function rpWrap(ctx, text, width) {
  const lines = []; let line = '';
  text.split(' ').forEach(word => {
    const next = line ? line + ' ' + word : word;
    if (line && ctx.measureText(next).width > width) { lines.push(line); line = word; } else line = next;
  });
  if (line) lines.push(line);
  return lines;
}
function rpBox(ctx, x, y, w, h, r, fill) {
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
}
const rpFont = (px, weight = 400, style = '') => `${style} ${weight} ${px}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif`;

function rpDraw(canvas, quotes, total, footer, logo) {
  canvas.width = RP_W; canvas.height = RP_H;
  const ctx = canvas.getContext('2d');
  const bg = ctx.createLinearGradient(0, 0, 0, RP_H); bg.addColorStop(0, '#16264a'); bg.addColorStop(1, '#0b1428');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, RP_W, RP_H);
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  rpBox(ctx, RP_W / 2 - 105, 44, 210, 210, 36, '#ffffff');
  if (logo) ctx.drawImage(logo, RP_W / 2 - 95, 54, 190, 190);
  ctx.fillStyle = '#ffffff'; ctx.font = rpFont(64, 800); ctx.fillText('What our customers say', RP_W / 2, 340);
  ctx.fillStyle = '#f5b301'; ctx.font = rpFont(64); ctx.fillText('★ ★ ★ ★ ★', RP_W / 2, 418);
  ctx.fillStyle = '#c7d2e5'; ctx.font = rpFont(32, 600); ctx.fillText(`${total} five-star review${total === 1 ? '' : 's'} from our customers`, RP_W / 2, 468);

  const top = 505, bottom = 1225, gap = 22, x = 60, w = RP_W - 120, pad = 36, foot = 52;
  let size = 42, blocks = [];
  const room = bottom - top - gap * (quotes.length - 1);
  for (; size >= 24; size -= 2) {
    ctx.font = rpFont(size, 500);
    blocks = quotes.map(q => rpWrap(ctx, `“${q}”`, w - pad * 2));
    if (blocks.reduce((t, l) => t + l.length * size * 1.34 + pad + foot, 0) <= room) break;
  }
  if (size < 24) {   // still too long: share the lines out and end each cut quote with an ellipsis
    size = 24; ctx.font = rpFont(size, 500);
    const each = Math.max(1, Math.floor((room / quotes.length - pad - foot) / (size * 1.34)));
    blocks = blocks.map(l => (l.length > each ? [...l.slice(0, each - 1), l[each - 1].replace(/\W*\w*$/, '') + '…”'] : l));
  }
  const heights = blocks.map(l => l.length * size * 1.34 + pad + foot);
  let y = top + Math.max(0, (bottom - top - heights.reduce((t, h) => t + h, 0) - gap * (quotes.length - 1)) / 2);
  blocks.forEach((lines, i) => {
    rpBox(ctx, x, y, w, heights[i], 26, '#ffffff');
    ctx.textAlign = 'center'; ctx.fillStyle = '#111c33'; ctx.font = rpFont(size, 500);
    lines.forEach((line, n) => ctx.fillText(line, RP_W / 2, y + pad + size * 0.8 + n * size * 1.34));
    ctx.fillStyle = '#f5b301'; ctx.font = rpFont(24); ctx.textAlign = 'right'; ctx.fillText('★★★★★', RP_W / 2 - 8, y + heights[i] - 20);
    ctx.fillStyle = '#64748b'; ctx.font = rpFont(24, 700); ctx.textAlign = 'left'; ctx.fillText('GVD customer', RP_W / 2 + 8, y + heights[i] - 20);
    y += heights[i] + gap;
  });
  ctx.textAlign = 'center'; ctx.fillStyle = '#ffffff'; ctx.font = rpFont(38, 800); ctx.fillText('GVD CONTRACTS', RP_W / 2, footer ? 1282 : 1300);
  if (footer) { ctx.fillStyle = '#c7d2e5'; ctx.font = rpFont(28, 500); ctx.fillText(footer, RP_W / 2, 1322, RP_W - 100); }
}

function openReviewPoster() {
  if (!isManagementUser(currentUser)) return;
  const five = allFeedback.filter(f => f.rating === 5 && String(f.comment || '').trim());
  const total = allFeedback.filter(f => f.rating === 5).length;
  if (!five.length) { alert('There are no 5-star reviews with a comment yet.'); return; }
  // reviews where the customer agreed to publicity come first
  five.sort((a, b) => (b.publicity_ok === true) - (a.publicity_ok === true));
  let footer = ''; try { footer = localStorage.getItem(RP_FOOT) || ''; } catch (e) { /* private window */ }
  document.getElementById('modalPoster')?.remove();
  const m = document.createElement('div');
  m.className = 'modal-overlay active'; m.id = 'modalPoster';
  m.innerHTML = `<div class="modal-card rp-card">
    <div class="modal-header"><h3>Social media poster</h3><button type="button" class="close-btn" aria-label="Close">&times;</button></div>
    <p class="rp-note">Names and addresses are never put on the poster. Choose up to ${RP_MAX} reviews, and take out anything in the words that could identify a person (including names of your own team, unless they are happy).</p>
    <div class="rp-cols">
      <div>
        <div class="rp-list">${five.map((f, i) => {
          const text = rpScrub(f.comment), hit = rpMentions(f, text);
          return `<div class="rp-item"><label><input type="checkbox" data-rp="${i}" ${i < 3 ? 'checked' : ''}> <b>${diaryEsc(f.customer_name || 'Customer')}</b> <small>${fbDate(f.created_at)}</small></label>
            <span class="rp-tag ${f.publicity_ok === true ? 'yes' : ''}">${f.publicity_ok === true ? 'Agreed to publicity' : 'Not asked about publicity'}</span>
            ${hit.length ? `<span class="rp-tag warn">Check: mentions ${diaryEsc(hit.join(', '))}</span>` : ''}
            <textarea class="form-control" data-rp-text="${i}" rows="3">${diaryEsc(text)}</textarea></div>`;
        }).join('')}</div>
        <label class="rp-foot">Line under the company name (optional)<input type="text" class="form-control" id="rpFooter" maxlength="70" placeholder="e.g. website or phone number" value="${diaryEsc(footer)}"></label>
      </div>
      <div>
        <canvas id="rpCanvas"></canvas>
        <div class="rp-actions"><button type="button" class="btn btn-primary" id="rpShare">📤 Share</button><button type="button" class="btn btn-secondary" id="rpSave">⬇️ Download</button></div>
      </div>
    </div></div>`;
  document.body.appendChild(m);
  const canvas = m.querySelector('#rpCanvas');
  let logo = null;
  const picked = () => [...m.querySelectorAll('[data-rp]:checked')].map(c => rpScrub(m.querySelector(`[data-rp-text="${c.dataset.rp}"]`).value)).filter(Boolean);
  const draw = () => {
    const q = picked();
    m.querySelector('#rpShare').disabled = m.querySelector('#rpSave').disabled = !q.length;
    rpDraw(canvas, q, total, m.querySelector('#rpFooter').value.trim(), logo);
  };
  m.addEventListener('input', e => {
    if (e.target.id === 'rpFooter') { try { localStorage.setItem(RP_FOOT, e.target.value); } catch (err) { /* private window */ } }
    draw();
  });
  m.addEventListener('change', e => {
    if (e.target.dataset.rp !== undefined && m.querySelectorAll('[data-rp]:checked').length > RP_MAX) { e.target.checked = false; alert(`Up to ${RP_MAX} reviews fit on one poster.`); }
    draw();
  });
  m.querySelector('.close-btn').addEventListener('click', () => m.remove());
  const file = () => new Promise(done => canvas.toBlob(b => done(new File([b], 'GVD-reviews.png', { type: 'image/png' })), 'image/png'));
  const save = f => { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
  m.querySelector('#rpSave').addEventListener('click', async () => save(await file()));
  m.querySelector('#rpShare').addEventListener('click', async () => {
    const f = await file();
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      try { await navigator.share({ files: [f] }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    save(f);
  });
  const img = new Image();
  img.onload = () => { logo = img; draw(); };
  img.src = '/gvd-logo.png';
  draw();
}
document.getElementById('fbPosterBtn')?.addEventListener('click', openReviewPoster);
