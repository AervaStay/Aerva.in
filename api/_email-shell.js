// /api/_email-shell.js — the Aerva mark on every email. Not an endpoint.
//
// Owner, 14 Nov 2026: "aerva logo should be part of every email."
//
// Forty-one files send email, each building its own HTML and posting it
// straight to Resend. Adding a header to forty-one bodies by hand would
// mean forty-one chances to get one wrong, and the forty-second sender
// written next week would go out bare.
//
// So the mark is added where every one of them already meets: the POST to
// Resend. Requiring this file once in a process brands everything that
// process sends, including senders added later, and the senders themselves
// need no change.
//
// IT IS INSTALLED AS A PROPERTY, NOT A REPLACEMENT. The test rig assigns
// global.fetch after the API modules load; a wrapper that captured the
// function it found would be thrown away by that assignment and the
// branding would quietly stop. A getter/setter pair keeps the wrapper in
// place and swaps what it calls underneath, so it survives whatever
// replaces fetch, in whatever order.
//
// It never throws and never delays: anything unexpected falls through to
// the original request with the original body.

const LOGO = 'https://aerva.in/aerva-logo.png';
const MARK = 'data-aerva-brand';          // already branded; do not do it twice

// The header, as email clients actually render it: inline styles only, a
// fixed width on the image, and alt text that still reads as Aerva when
// images are blocked — which is the default in most inboxes.
function header() {
  return `<div ${MARK}="1" style="text-align:center; padding:26px 0 18px; font-family:Georgia,'Times New Roman',serif;">
    <img src="${LOGO}" width="34" height="42" alt="Aerva" style="display:inline-block; border:0; outline:none; text-decoration:none; height:42px; width:34px;">
    <div class="aerva-word" style="font-size:13px; letter-spacing:0.3em; color:#1c1a17; margin-top:8px;">AERVA</div>
    <div style="font-family:Helvetica,Arial,sans-serif; font-size:9px; letter-spacing:0.2em; color:#8a6c39; margin-top:3px;">STAY ELEGANT</div>
  </div>
  <div style="height:1px; background:#e8e0d2; max-width:520px; margin:0 auto 22px;"></div>`;
}

// ---- White text when the phone is in dark mode (owner, 24 Nov 2026) ----
// "All emails should go in white text. Only logo remains as is."
// Two kinds of mail app, two ways:
//  1. Gmail and most phone apps turn a light email dark themselves: dark
//     text becomes white, but a mid-tone (the gold #8a6c39, the grey
//     #6e675d, the warning red) is left as it is — the gold lines in the
//     owner's screenshot. So every text colour in the body is written as
//     near-black: in light mode the email reads black (the site's own rule:
//     black text in the normal theme), and in dark mode the app turns all of
//     it white. Light text (on a dark button) is left alone.
//  2. Apple Mail and others that honour the email's own dark styles get
//     them: dark page, dark boxes, every word white.
// The header with the logo is not touched.
const INK = '#1c1a17';
function lum(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  if (h.length !== 6) return null;
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function inkText(html) {
  // style="… color: #xxx …" (not background-color / border-color)
  return html.replace(/(^|[;"'\s])color\s*:\s*(#[0-9a-fA-F]{3,6})\b/g, (m, pre, hex) => {
    const L = lum(hex);
    if (L == null || L > 0.7) return m;             // light text on a dark button: keep
    return `${pre}color:${INK}`;
  }).replace(/<font([^>]*)\scolor=("|')?#[0-9a-fA-F]{3,6}\2?/gi, `<font$1 color="${INK}"`)
    // links with no colour of their own would stay blue: written as text, underlined
    .replace(/<a\b(?![^>]*\bstyle=)/gi, `<a style="color:${INK}; text-decoration:underline;"`)
    .replace(/<a\b([^>]*\bstyle=")(?![^"]*\bcolor\s*:)/gi, `<a$1color:${INK}; text-decoration:underline; `);
}
const DARK = `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  @media (prefers-color-scheme: dark) {
    .aerva-mail { background:#141312 !important; }
    .aerva-mail .aerva-body, .aerva-mail .aerva-body *:not(img), .aerva-mail .aerva-word { color:#ffffff !important; border-color:#3a3631 !important; }
    .aerva-mail .aerva-body * { opacity:1 !important; }
    .aerva-mail .aerva-body div[style*="background"], .aerva-mail .aerva-body p[style*="background"], .aerva-mail .aerva-body td[style*="background"],
    .aerva-mail .aerva-body table[style*="background"], .aerva-mail .aerva-body span[style*="background"] { background:#24211e !important; }
  }
  [data-ogsc] .aerva-body, [data-ogsc] .aerva-body *:not(img) { color:#ffffff !important; }
</style>`;

function brand(html) {
  const body = String(html == null ? '' : html);
  if (!body.trim()) return body;                    // nothing to brand
  if (body.includes(MARK)) return body;             // already has it
  let inked = body;
  try { inked = inkText(body); } catch (e) { inked = body; }
  return `${DARK}<div class="aerva-mail" style="background:#ffffff; padding:8px 0;">${header()}<div class="aerva-body">${inked}</div></div>`;
}

// Is this the call that sends an email?
function isResend(input, init) {
  const url = typeof input === 'string' ? input : (input && (input.url || String(input))) || '';
  if (!url.startsWith('https://api.resend.com/emails')) return false;
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  return method === 'POST';
}

function brandedBody(body) {
  if (typeof body !== 'string' || !body) return null;
  let parsed;
  try { parsed = JSON.parse(body); } catch (e) { return null; }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.html !== 'string') return null;
  const next = brand(parsed.html);
  if (next === parsed.html) return null;
  parsed.html = next;
  try { return JSON.stringify(parsed); } catch (e) { return null; }
}

function install() {
  if (globalThis.__aervaEmailBrand) return;         // once per process
  let inner = globalThis.fetch;
  const wrapper = function (input, init) {
    try {
      if (init && isResend(input, init)) {
        const next = brandedBody(init.body);
        if (next != null) init = Object.assign({}, init, { body: next });
      }
    } catch (e) { /* an email that cannot be branded still goes out */ }
    return inner.apply(this, [input, init]);
  };
  try {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      get() { return wrapper; },
      // Whatever replaces fetch — the test rig, a polyfill — becomes what
      // the wrapper calls, rather than replacing the wrapper.
      set(v) { if (typeof v === 'function' && v !== wrapper) inner = v; }
    });
    globalThis.__aervaEmailBrand = true;
  } catch (e) {
    console.error('email branding could not be installed:', e.message);
  }
}

install();

module.exports = { brand, header, install, inkText, LOGO, MARK };
