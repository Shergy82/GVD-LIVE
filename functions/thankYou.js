// The thank-you email a customer gets after leaving a review (only when they gave an email address). The wording is fixed: the only thing
// taken from the form is their first name, cut down to letters, so the form cannot be used to send anyone else's message.
const path = require('path');
const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const firstName = n => {
  const w = (String(n || '').trim().split(/\s+/)[0] || '').replace(/[^\p{L}'-]/gu, '').slice(0, 30);
  return /^(mr|mrs|ms|miss|dr|mx)$/i.test(w) || !w ? '' : w.charAt(0).toUpperCase() + w.slice(1);
};

function thankYouEmail({ name, rating, company = {} }) {
  const hi = firstName(name) ? `Dear ${firstName(name)},` : 'Hello,';
  const good = rating >= 4;
  const lines = [
    'Thank you for taking the time to review our work. It means a lot to us.',
    good ? 'We are delighted to hear you were happy. Your kind words are passed on to the team, and they help us keep our standards high.'
      : 'Thank you for being honest with us. We take every comment seriously and will use yours to do better.',
    'Thank you again for allowing GVD Contracts to carry out the work at your property.'
  ];
  const contact = [company.phone, company.email, company.web].map(x => String(x || '').trim()).filter(Boolean);
  const text = `${hi}\n\n${lines.join('\n\n')}\n\nKind regards,\nGVD Contracts\n${contact.join('\n')}\n`;
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#f2f4f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f4f7;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1e293b">
<tr><td align="center" style="padding:26px 24px 14px"><img src="cid:gvdlogo" width="130" alt="GVD Contracts" style="display:block;border:0"></td></tr>
<tr><td style="height:5px;background:#2f5d3a;font-size:0;line-height:0">&nbsp;</td></tr>
<tr><td style="padding:28px 32px 8px;font-size:16px;line-height:1.6">
<h1 style="margin:0 0 16px;font-size:23px;text-align:center">Thank you for your review</h1>
${good ? `<p style="margin:0 0 18px;text-align:center;color:#f5b301;font-size:26px;letter-spacing:4px">${'★'.repeat(rating)}</p>` : ''}
<p style="margin:0 0 14px">${esc(hi)}</p>
${lines.map(l => `<p style="margin:0 0 14px">${esc(l)}</p>`).join('')}
<p style="margin:18px 0 22px">Kind regards,<br><b>GVD Contracts</b></p>
</td></tr>
<tr><td align="center" style="padding:16px 24px 22px;background:#f8fafc;font-size:13px;color:#64748b;line-height:1.7">${contact.map(esc).join('<br>')}${contact.length ? '<br>' : ''}You received this because you left us a review.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject: 'Thank you for your review | GVD Contracts', text, html, attachments: [{ filename: 'gvd-logo.png', path: path.join(__dirname, 'gvd-logo.png'), cid: 'gvdlogo' }] };
}
module.exports = { thankYouEmail, firstName };
