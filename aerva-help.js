// aerva-help.js — the Resolution Center (index.html?view=help).
//
// Everyone can read the help topics, the contact options and what each
// badge means. Raising and following a request needs an Aerva account.
//
//   ?view=help                          the Resolution Center home
//   ?view=help&topic=<id>               one help topic
//   ?view=help&new=1[&category=<key>][&order=<id>][&listing=<id>]
//                                       raise a request (signed in)
//   ?view=help&mine=1                   My requests
//   ?view=help&request=SR-12345678      one request and its conversation
//   ?view=help&signin=1[&problem=<key>] "Can't sign in?" — a request WITHOUT
//                                       an account (suspended, locked out
//                                       after an email change, no codes);
//                                       api/guest-auth.js mode
//                                       'support-signed-out'
//   ?view=help&request=SR-…&key=<key>   that request's private page, no
//                                       sign-in: the thread, status and a
//                                       reply box (guest-auth.js modes
//                                       'support-signed-out-view' / '-reply').
//                                       The key is moved from the address bar
//                                       into sessionStorage on load.
//   ?view=help&newlink=1[&request=SR-…] "Get a new link" (mode
//                                       'support-signed-out-new-link')
//
// The words (topics, badges, contact numbers, commitments) live in
// aerva-policies.js under AERVA_POLICIES.support. The requests themselves
// are served by api/guest-profile.js (modes support*), backed by
// api/_support.js.
//
// aerva.js calls AervaHelp.show() for ?view=help after hiding the other
// views. Moving between pages of the Resolution Center does not reload the
// page (history.pushState), so the back button works as expected.
(function(){
  'use strict';

  var API = (window.AERVA_API || 'https://aerva-in.vercel.app');
  var MAX_FILES = 5, MAX_FILE_BYTES = 8 * 1024 * 1024;
  var SUBJECT_MAX = 120, BODY_MIN = 20, BODY_MAX = 4000;
  var FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
  var SO_BODY_MIN = 20, SO_BODY_MAX = 2000;     // "Can't sign in?" (api/_support.js)

  var root = null;
  var options = null;          // supportOptions, once per page load
  var popWired = false;
  var soTimer = null;          // the private page checks for replies while open

  // ------------------------------------------------------------------ helpers
  function token(){ try{ return localStorage.getItem('aerva_guest_session'); }catch(e){ return null; } }
  function esc(t){
    return String(t == null ? '' : t).replace(/[&<>"']/g, function(c){
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // Hosting help is for hosts and co-hosts only (owner, 24 Nov 2026:
  // "hosting policies should be revealed only to those who are hosts or
  // cohost"). aerva.js sets AERVA_SEES_HOST_POLICIES from the session.
  function seesHost(){ return window.AERVA_SEES_HOST_POLICIES === true; }
  function S(){
    var s = (window.AERVA_POLICIES && window.AERVA_POLICIES.support) || {};
    if(seesHost()) return s;
    return Object.assign({}, s, { topics: (s.topics || []).filter(function(t){ return t.group !== 'host'; }) });
  }
  function params(){ return new URLSearchParams(window.location.search); }
  function helpUrl(qs){ return 'index.html?view=help' + (qs ? '&' + qs : ''); }
  function policyUrl(id){
    if(id === 'terms') return 'index.html?view=terms';
    if(id === 'privacy') return 'index.html?view=privacy';
    return 'index.html?view=policies&doc=' + encodeURIComponent(id);
  }
  function policyTitle(id){
    if(id === 'terms') return 'Terms of Service';
    if(id === 'privacy') return 'Privacy Policy';
    var d = ((window.AERVA_POLICIES || {}).documents || []).filter(function(x){ return x.id === id; })[0];
    if(d && d.audience === 'hosts' && !seesHost()) return null;
    if(id === 'host-agreement' && !seesHost()) return null;
    return d ? d.title : null;
  }
  function topicFor(category){
    return (S().topics || []).filter(function(t){ return t.category === category; })[0] || null;
  }
  function categoryLabel(key){
    var c = (S().categories || []).filter(function(x){ return x.key === key; })[0];
    return c ? c.label : key;
  }
  function fmtDate(v){
    if(!v) return '';
    var d = new Date(v);
    if(isNaN(d)) return '';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function fmtDateTime(v){
    if(!v) return '';
    var d = new Date(v);
    if(isNaN(d)) return '';
    return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function dayOnly(v){
    // Booking dates are calendar dates: show them as written, never shifted by time zone.
    var s = String(v || '').slice(0, 10);
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if(!m) return '';
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }
  function fileName(url){
    try{
      var last = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'file');
      // Vercel adds "-<random>" before the extension; keep it readable.
      return last.replace(/-[A-Za-z0-9]{20,}(\.[a-z0-9]+)$/i, '$1');
    }catch(e){ return 'file'; }
  }
  function isImage(url){ return /\.(jpe?g|png|webp)$/i.test(String(url).split('?')[0]); }
  function phoneDigits(v){ return String(v || '').replace(/[^\d+]/g, ''); }
  function whatsappLink(v){
    var d = String(v || '').replace(/\D/g, '');
    if(d.length === 10) d = '91' + d;    // an Indian mobile written without +91
    return 'https://wa.me/' + d;
  }

  // The private link's key: kept for this tab only, never in the address bar.
  function soKeyGet(ref){ try{ return sessionStorage.getItem('aerva_sr_key:' + ref) || ''; }catch(e){ return ''; } }
  function soKeySet(ref, key){ try{ sessionStorage.setItem('aerva_sr_key:' + ref, key); }catch(e){} }
  function soKeyDrop(ref){ try{ sessionStorage.removeItem('aerva_sr_key:' + ref); }catch(e){} }
  function soLink(ref, key){
    var base = window.location.origin && /^https?:/.test(window.location.origin) ? window.location.origin + window.location.pathname.replace(/[^/]*$/, '') : 'https://aerva.in/';
    return base + 'index.html?view=help&request=' + encodeURIComponent(ref) + '&key=' + encodeURIComponent(key);
  }
  // A private page: kept out of search engines, and no address sent onwards.
  function privatePage(){
    [['robots', 'noindex, nofollow'], ['referrer', 'no-referrer']].forEach(function(m){
      var el = document.querySelector('meta[name="' + m[0] + '"]');
      if(!el){ el = document.createElement('meta'); el.setAttribute('name', m[0]); document.head.appendChild(el); }
      el.setAttribute('content', m[1]);
    });
  }
  // guest-auth.js, without a session (the signed-out request modes).
  async function soApi(mode, body){
    var res = await fetch(API + '/api/guest-auth', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      referrerPolicy: 'no-referrer', body: JSON.stringify(Object.assign({ mode: mode }, body)) });
    var data = {};
    try{ data = await res.json(); }catch(e){ data = {}; }
    if(!res.ok){
      var err = new Error(data.error || 'Something went wrong. Please try again in a few minutes.');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function api(method, query, body){
    var headers = { 'Authorization': 'Bearer ' + (token() || '') };
    if(body) headers['Content-Type'] = 'application/json';
    var res = await fetch(API + '/api/guest-profile' + (query ? '?' + query : ''), {
      method: method, headers: headers, body: body ? JSON.stringify(body) : undefined
    });
    var data = {};
    try{ data = await res.json(); }catch(e){ data = {}; }
    if(!res.ok){
      var err = new Error(data.error || 'Something went wrong. Please try again in a few minutes.');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function uploadFiles(files){
    var mod = await import('https://esm.sh/@vercel/blob/client');
    var out = [];
    for(var i = 0; i < files.length; i++){
      var f = files[i];
      var r = await mod.upload(f.name, f, {
        access: 'public', handleUploadUrl: API + '/api/blob-upload',
        clientPayload: JSON.stringify({ purpose: 'support-evidence', token: token() || '' })
      });
      out.push(r.url);
    }
    return out;
  }

  // Moving within the Resolution Center: no reload.
  function go(qs, replace){
    var url = helpUrl(qs);
    try{ history[replace ? 'replaceState' : 'pushState']({ aervaHelp: true }, '', url); }
    catch(e){ window.location.href = url; return; }
    render();
    window.scrollTo(0, 0);
  }

  // Any link inside the view marked data-help="qs" moves without a reload.
  function wireLinks(scope){
    scope.querySelectorAll('a[data-help]').forEach(function(a){
      a.addEventListener('click', function(e){
        if(e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;   // new tab: let it be
        e.preventDefault();
        go(a.getAttribute('data-help'));
      });
    });
    if(scope === root) wireSupportButtons();
  }
  function hlink(qs, label, cls){
    return '<a href="' + esc(helpUrl(qs)) + '" data-help="' + esc(qs) + '"' + (cls ? ' class="' + cls + '"' : '') + '>' + label + '</a>';
  }

  function statusChip(status, label){
    return '<span class="hc-status hc-status-' + esc(status) + '">' + esc(label || status) + '</span>';
  }

  // The four states of a request, as one strip (owner, 12 Nov 2026,
  // suggestion 10): a thread shows the conversation; what people want to
  // know at a glance is where it stands and whose turn it is.
  //   received → with Aerva → your turn → resolved
  // 'done' is behind it, 'now' is where it is, and the step it is on says
  // by when something happens.
  function statusStrip(r){
    var st = r.status;
    var at = st === 'open' ? 1 : st === 'in_progress' ? 1 : st === 'waiting_on_you' ? 2 : 3;
    var byWhen = st === 'open' || st === 'in_progress'
      ? (r.firstReplyBy ? 'Aerva replies by ' + fmtDateTime(r.firstReplyBy) : 'Aerva replies within 48 hours')
      : st === 'waiting_on_you' ? 'Your turn — reply below whenever you are ready'
      : st === 'resolved' ? (r.autoCloseAt ? 'Closes by itself on ' + fmtDateTime(r.autoCloseAt) + ' unless you say otherwise' : 'Tell us if it is not sorted')
      : 'Closed';
    var steps = ['Received', 'With Aerva', 'Your turn', st === 'closed' ? 'Closed' : 'Resolved'];
    // "Your turn" is skipped where it never happened, rather than shown as done.
    return '<div class="hc-strip" aria-label="Where this request stands">'
      + steps.map(function(label, i){
          var cls = i < at ? 'is-done' : i === at ? 'is-now' : '';
          if(i === 2 && st !== 'waiting_on_you' && at < 2) cls = '';
          return '<span class="hc-strip-step ' + cls + '">' + esc(label) + '</span>';
        }).join('')
      + '</div><p class="hc-strip-by">' + esc(byWhen) + '</p>';
  }

  // -------------------------------------------------------------- page frame
  function frame(active, inner){
    var signedIn = !!token();
    var tabs = [
      ['', 'Help topics', 'home'],
      ['new=1', 'Raise a request', 'new'],
      ['mine=1', 'My requests', 'mine']
    ];
    return '<nav class="hc-tabs" aria-label="Resolution Center">' + tabs.map(function(t){
      return '<a href="' + esc(helpUrl(t[0])) + '" data-help="' + esc(t[0]) + '"' + (active === t[2] ? ' aria-current="page"' : '') + '>' + esc(t[1]) + '</a>';
    }).join('') + (signedIn ? '' : '<a href="' + esc(loginUrl()) + '" class="hc-tabs-login">Log in</a>') + '</nav>' + inner;
  }
  function loginUrl(){ return 'guest-login.html?next=' + encodeURIComponent(window.location.href); }

  function emergencyBar(){
    var s = S();
    return s.emergency ? '<p class="hc-emergency" role="note"><strong>Emergency?</strong> ' + esc(s.emergency) + ' Use <button type="button" class="hc-inline-link" data-open-support>Start a chat</button> for the fastest answer, or ' + hlink('new=1&category=safety', 'raise a request') + '.</p>' : '';
  }

  // The ways to reach support. A blank number hides that option.
  function contactBlock(){
    var c = S().contacts || {};
    var cards = [];
    // Aerva Support in Messages: the assistant answers at once; an agent
    // (chat, call or call back) once it has tried.
    cards.push('<div class="hc-contact hc-contact-primary">'
      + '<h3>Chat with Aerva Support</h3>'
      + '<p>Get an answer straight away from our assistant, which knows our policies and your bookings. If it cannot sort it out, speak to an agent — by chat or phone.</p>'
      + '<button type="button" class="btn solid" data-open-support>Start a chat</button></div>');
    cards.push('<div class="hc-contact">'
      + '<h3>Raise a request</h3>'
      + '<p>A written request with a reference number, tracked from start to finish, with a reply within 48 hours. Best for anything about a booking, a stay or a payout.</p>'
      + hlink('new=1', 'Raise a request', 'btn') + '</div>');
    // Signed out: a way in for someone who cannot sign in at all.
    if(!token()){
      cards.push('<div class="hc-contact hc-contact-signin">'
        + '<h3>Can’t sign in?</h3>'
        + '<p>Account suspended, your email changed without your permission, or sign-in codes not arriving? Tell us here — you do not need an account.</p>'
        + hlink('signin=1', 'Can’t sign in?', 'btn')
        + '<p class="hc-muted hc-small hc-newlink">Already sent one? ' + hlink('newlink=1', 'Get a new link to it', 'hc-linkbtn') + '</p></div>');
    }
    if(c.tollFree){
      cards.push('<div class="hc-contact"><h3>Call us, toll-free</h3>'
        + '<p>Speak to our support team. Have your booking or request reference ready.</p>'
        + '<a class="btn" href="tel:' + esc(phoneDigits(c.tollFree)) + '">' + esc(c.tollFree) + '</a></div>');
    }
    if(c.whatsapp){
      cards.push('<div class="hc-contact"><h3>WhatsApp</h3>'
        + '<p>Message our support team on WhatsApp. We never ask for payment there.</p>'
        + '<a class="btn" href="' + esc(whatsappLink(c.whatsapp)) + '" target="_blank" rel="noopener">Chat on WhatsApp</a></div>');
    }
    return '<div class="hc-contacts">' + cards.join('') + '</div>'
      + (c.hours ? '<p class="hc-hours">Support team: ' + esc(c.hours) + '. Requests can be raised at any hour.</p>' : '');
  }

  function wireSupportButtons(){
    root.querySelectorAll('[data-open-support]').forEach(function(b){
      if(b.__wired) return; b.__wired = true;
      b.addEventListener('click', function(){ if(window.aervaOpenSupportChat) window.aervaOpenSupportChat(); });
    });
  }

  // ------------------------------------------------------------------- home
  function renderHome(){
    var s = S();
    var groups = [['guest', 'For guests'], ['host', 'For hosts'], ['everyone', 'For everyone']];
    var topics = s.topics || [];
    var html = '<div class="privacy-eyebrow">Help</div>'
      + '<h1 class="policies-title">Resolution Center</h1>'
      + '<p class="hc-intro">' + esc(s.intro || '') + '</p>'
      + emergencyBar()
      + contactBlock()
      + '<div id="hcMineSummary"></div>'
      + '<h2 class="hc-h2">Help topics</h2>'
      + '<div class="hc-search"><label for="hcSearch">Search help topics</label><input type="search" id="hcSearch" placeholder="For example: refund, deposit, extra guest" autocomplete="off"><p class="hc-muted hc-small" id="hcSearchNone" hidden>No topic matches. Try another word, or raise a request.</p></div>'
      + groups.map(function(g){
          var list = topics.filter(function(t){ return t.group === g[0]; });
          if(!list.length) return '';
          var cards = '<div class="hc-topics">'
            + list.map(function(t){
                var words = [t.title, t.summary || ''].concat((t.sections || []).map(function(sec){ return sec.title + ' ' + sec.points.join(' '); })).join(' ').toLowerCase();
                return '<a class="hc-topic" href="' + esc(helpUrl('topic=' + t.id)) + '" data-help="topic=' + esc(t.id) + '" data-words="' + esc(words) + '">'
                  + '<span class="hc-topic-title">' + esc(t.title) + '</span>'
                  + '<span class="hc-topic-summary">' + esc(t.summary || '') + '</span></a>';
              }).join('') + '</div>';
          // Hosting topics are folded away: most people here are guests.
          if(g[0] === 'host') return '<details class="hc-group hc-group-fold"><summary class="hc-group-title">Hosting help <span>' + list.length + ' topics</span></summary>' + cards + '</details>';
          return '<div class="hc-group"><h3 class="hc-group-title">' + esc(g[1]) + '</h3>' + cards + '</div>';
        }).join('')
      + '<h2 class="hc-h2">How a request works</h2>'
      + '<ol class="hc-steps">' + (s.process || []).map(function(p){
          return '<li><strong>' + esc(p.title) + '</strong><span>' + esc(p.text) + '</span></li>';
        }).join('') + '</ol>'
      + '<h2 class="hc-h2">Our commitments</h2>'
      + '<div class="hc-commitments">' + (s.commitments || []).map(function(c){
          return '<div class="hc-commitment"><strong>' + esc(c.title) + '</strong><span>' + esc(c.text) + '</span></div>';
        }).join('') + '</div>'
      + '<p class="policy-note">The rules behind every answer: <a href="index.html?view=policies">Aerva Policies</a> · <a href="index.html?view=terms">Terms of Service</a> · <a href="index.html?view=privacy">Privacy</a></p>';
    root.innerHTML = frame('home', html);
    wireLinks(root);
    wireSupportButtons();
    var search = document.getElementById('hcSearch');
    if(search) search.addEventListener('input', function(){
      var q = search.value.trim().toLowerCase(); var any = false;
      root.querySelectorAll('.hc-group').forEach(function(grp){
        var shown = 0;
        grp.querySelectorAll('.hc-topic').forEach(function(a){
          var hit = !q || q.split(/\s+/).every(function(w){ return (a.getAttribute('data-words') || '').indexOf(w) !== -1; });
          a.hidden = !hit; if(hit) shown++;
        });
        grp.hidden = !shown; if(shown) any = true;
        if(grp.tagName === 'DETAILS') grp.open = !!q && shown > 0;
      });
      var none = document.getElementById('hcSearchNone'); if(none) none.hidden = any;
    });
    document.title = 'Resolution Center — Aerva';
    if(token()) loadMineSummary();
  }

  async function loadMineSummary(){
    var box = document.getElementById('hcMineSummary');
    if(!box) return;
    try{
      var data = await api('GET', 'mode=supportRequests');
      var list = data.requests || [];
      if(!list.length) return;
      var open = list.filter(function(r){ return r.status !== 'resolved' && r.status !== 'closed'; }).length;
      var unread = list.filter(function(r){ return r.unread; }).length;
      box.innerHTML = '<div class="hc-mine-summary"><div><strong>My requests</strong><span>'
        + esc(open + ' open') + (unread ? ' · <b class="hc-unread-text">' + esc(unread + ' new ' + (unread === 1 ? 'reply' : 'replies')) + '</b>' : '')
        + '</span></div>' + hlink('mine=1', 'View my requests', 'btn') + '</div>';
      wireLinks(box);
    }catch(e){ /* the summary is a convenience; the rest of the page stands */ }
  }

  // ------------------------------------------------------------------ topic
  function renderTopic(id){
    var t = (S().topics || []).filter(function(x){ return x.id === id; })[0];
    if(!t){ go('', true); return; }
    var groupLabel = { guest: 'For guests', host: 'For hosts', everyone: 'For everyone' }[t.group] || 'Help';
    var docs = (t.docs || []).map(function(d){ var title = policyTitle(d); return title ? '<li><a href="' + esc(policyUrl(d)) + '">' + esc(title) + '</a></li>' : ''; }).join('');
    var html = '<p class="policy-back">' + hlink('', '‹ Resolution Center') + '</p>'
      + '<div class="privacy-eyebrow">' + esc(groupLabel) + '</div>'
      + '<h1 class="policies-title">' + esc(t.title) + '</h1>'
      + '<p class="hc-intro">' + esc(t.summary || '') + '</p>'
      + (t.id === 'safety' || t.id === 'stay-problem' || t.id === 'guest-conduct' ? emergencyBar() : '')
      + (t.sections || []).map(function(sec){
          return '<div class="policy-section"><h2>' + esc(sec.title) + '</h2><ul>'
            + sec.points.map(function(p){ return '<li>' + esc(p) + '</li>'; }).join('') + '</ul></div>';
        }).join('')
      + (t.badges ? badgesBlock() : '')
      + (docs ? '<div class="policy-section"><h2>Related policies</h2><ul class="hc-doclinks">' + docs + '</ul></div>' : '')
      + '<div class="hc-cta"><div><h3>Still need help?</h3><p>Raise a request and our support team will reply within 48 hours.</p></div>'
      + hlink('new=1&category=' + encodeURIComponent(t.category), 'Raise a request', 'btn solid') + '</div>';
    root.innerHTML = frame('home', html);
    wireLinks(root);
    wireSupportButtons();
    document.title = t.title + ' — Aerva Resolution Center';
  }

  function badgesBlock(){
    return (S().badges || []).map(function(g){
      return '<div class="policy-section hc-badges"><h2>' + esc(g.group) + '</h2>'
        + (g.intro ? '<p class="hc-badges-intro">' + esc(g.intro) + '</p>' : '')
        + '<dl>' + g.items.map(function(b){ return '<div class="hc-badge-row"><dt>' + esc(b.name) + '</dt><dd>' + esc(b.text) + '</dd></div>'; }).join('') + '</dl></div>';
    }).join('');
  }

  // ------------------------------------------------------- raise a request
  function signInPanel(what){
    return '<div class="hc-signin"><h2>Log in to ' + esc(what) + '</h2>'
      + '<p>Requests are tied to your Aerva account, so we can see your bookings and keep you updated. It also keeps your details private.</p>'
      + '<a class="btn solid" href="' + esc(loginUrl()) + '">Log in or create an account</a>'
      + '<p class="hc-muted">Can’t sign in? ' + hlink('signin=1', 'Tell us here — no account needed') + '.</p>'
      + '</div>';
  }

  async function renderNew(){
    var q = params();
    var head = '<p class="policy-back">' + hlink('', '‹ Resolution Center') + '</p>'
      + '<h1 class="policies-title">Raise a request</h1>'
      + '<p class="hc-intro">Tell us what happened. You will receive a reference number straight away, and a reply from our support team within 48 hours.</p>'
      + emergencyBar();
    document.title = 'Raise a request — Aerva Resolution Center';
    if(!token()){ root.innerHTML = frame('new', head + signInPanel('raise a request')); wireLinks(root); return; }
    root.innerHTML = frame('new', head + '<p class="hc-muted">Loading your bookings…</p>');
    wireLinks(root);
    try{
      if(!options) options = await api('GET', 'mode=supportOptions');
    }catch(e){
      if(e.status === 401){ root.innerHTML = frame('new', head + signInPanel('raise a request')); wireLinks(root); return; }
      root.innerHTML = frame('new', head + '<p class="hc-error">' + esc(e.message) + '</p>');
      wireLinks(root); return;
    }
    var o = options;
    var cats = S().categories || [];
    var want = q.get('category') || '';
    var opt = function(c){ return '<option value="' + esc(c.key) + '"' + (c.key === want ? ' selected' : '') + '>' + esc(c.label) + '</option>'; };
    var catSelect = '<option value="">Choose…</option>'
      + '<optgroup label="Bookings and stays">' + cats.filter(function(c){ return c.audience === 'guest'; }).map(opt).join('') + '</optgroup>'
      + (o.isHost ? '<optgroup label="Hosting">' + cats.filter(function(c){ return c.audience === 'host'; }).map(opt).join('') + '</optgroup>' : '')
      + '<optgroup label="Everyone">' + cats.filter(function(c){ return c.audience === 'both'; }).map(opt).join('') + '</optgroup>';
    var wantOrder = String(q.get('order') || '');
    var bLabel = function(b){
      return esc(b.name || 'Booking') + ' · ' + esc(dayOnly(b.arrival)) + (b.departure ? ' – ' + esc(dayOnly(b.departure)) : '')
        + (b.code ? ' · ' + esc(b.code) : ' · #' + esc(b.id)) + (b.status && b.status !== 'paid' ? ' (' + esc(b.status) + ')' : '');
    };
    var bookings = (o.bookings || []), hostBookings = (o.hostBookings || []);
    var listings = (o.isHost && o.listings) || [];
    var chosen = { order: String(q.get('order') || ''), listing: String(q.get('listing') || '') };
    var ruleFor = function(key){ return cats.filter(function(c){ return c.key === key; })[0] || null; };

    var form = '<form class="hc-form" id="hcForm" novalidate>'
      + '<div class="hc-field"><label for="hcCategory">What is it about?</label><select id="hcCategory" required>' + catSelect + '</select>'
      + '<p class="hc-hint" id="hcTopicHint"></p></div>'
      + '<div id="hcLinks"></div>'
      + '<div class="hc-field"><label for="hcSubject">Title</label><input type="text" id="hcSubject" maxlength="' + SUBJECT_MAX + '" placeholder="For example: No hot water since check-in" autocomplete="off"></div>'
      + '<div class="hc-field"><label for="hcBody">What happened?</label>'
      + '<textarea id="hcBody" rows="8" maxlength="' + BODY_MAX + '" placeholder="What happened, when, what you have tried, and what you would like to happen."></textarea>'
      + '<p class="hc-hint"><span id="hcCount">0</span> / ' + BODY_MAX + '</p></div>'
      + filePicker('hcFiles')
      + '<label class="hc-check"><input type="checkbox" id="hcCallback">'
      + '<span>Please call me back</span></label>'
      + '<div class="hc-field hc-callback" id="hcCallbackField" hidden><label for="hcCallbackPhone">Phone number to call</label>'
      + '<input type="tel" id="hcCallbackPhone" inputmode="tel" autocomplete="tel" maxlength="20" placeholder="+91 98765 43210" value="' + esc(o.phone || '') + '">'
      + '<p class="hc-hint">Our support team will call you on this number. Add the country code if it is not an Indian number.</p></div>'
      + '<p class="hc-error" id="hcError" role="alert" hidden></p>'
      + '<div class="hc-actions"><button type="submit" class="btn solid" id="hcSubmit">Send request</button>'
      + (o.email ? '<span class="hc-muted">We will email ' + esc(o.email) + ' with your reference number.</span>' : '') + '</div>'
      + '</form>';
    var aside = '<aside class="hc-tips"><h3>For a quick answer</h3><ul>' + (S().tips || []).map(function(t){ return '<li>' + esc(t) + '</li>'; }).join('') + '</ul></aside>';
    root.innerHTML = frame('new', head + '<div class="hc-new">' + form + aside + '</div>');
    wireLinks(root);

    var cat = document.getElementById('hcCategory');
    var hint = document.getElementById('hcTopicHint');
    var showHint = function(){
      var t = topicFor(cat.value);
      hint.innerHTML = t ? 'Before you send: ' + hlink('topic=' + t.id, esc(t.title)) + ' may already answer it.' : '';
      wireLinks(hint);
    };
    cat.addEventListener('change', showHint); showHint();

    // Which booking or listing: follows the category. A guest topic offers
    // the person's own trips; a host topic offers bookings at their listings,
    // or their listings. A booking already names its listing, so once one is
    // chosen the listing field goes. Same rules as api/_support.js.
    var links = document.getElementById('hcLinks');
    var linkProblem = '';
    var drawLinks = function(){
      var r = ruleFor(cat.value);
      linkProblem = '';
      if(!r){ links.innerHTML = ''; return; }
      var html = '';
      var mine = r.bookingAs === 'host' ? [] : bookings;
      var theirs = r.bookingAs === 'guest' ? [] : hostBookings;
      var eligible = mine.concat(theirs);
      if(!eligible.some(function(b){ return String(b.id) === chosen.order; })) chosen.order = '';
      if(r.booking !== 'none'){
        if(eligible.length){
          var bOpt = function(b){ return '<option value="' + esc(b.id) + '"' + (String(b.id) === chosen.order ? ' selected' : '') + '>' + bLabel(b) + '</option>'; };
          html += '<div class="hc-field"><label for="hcOrder">' + (r.bookingAs === 'host' ? 'Which booking at your listing?' : 'Which booking?')
            + (r.booking === 'optional' ? ' <span class="label-hint">(optional)</span>' : '') + '</label><select id="hcOrder">'
            + '<option value="">' + (r.booking === 'required' ? 'Choose…' : 'Not about a booking') + '</option>'
            + (mine.length ? (theirs.length ? '<optgroup label="My trips">' : '') + mine.map(bOpt).join('') + (theirs.length ? '</optgroup>' : '') : '')
            + (theirs.length ? (mine.length ? '<optgroup label="Bookings at my listings">' : '') + theirs.map(bOpt).join('') + (mine.length ? '</optgroup>' : '') : '')
            + '</select></div>';
        } else if(r.booking === 'required'){
          linkProblem = r.bookingAs === 'host' ? 'There are no bookings at your listings to choose. Choose another topic, such as “Something else”.'
                                               : 'You have no bookings to choose for this. Choose another topic, such as “Something else”.';
          html += '<p class="hc-hint hc-link-note">' + esc(linkProblem) + '</p>';
        }
      }
      if(!listings.some(function(l){ return String(l.id) === chosen.listing; })) chosen.listing = '';
      if(r.listing !== 'none' && !chosen.order){
        if(listings.length){
          html += '<div class="hc-field"><label for="hcListing">Which listing?' + (r.listing === 'optional' ? ' <span class="label-hint">(optional)</span>' : '') + '</label>'
            + '<select id="hcListing"><option value="">' + (r.listing === 'required' ? 'Choose…' : 'Not about a listing') + '</option>'
            + listings.map(function(l){ return '<option value="' + esc(l.id) + '"' + (String(l.id) === chosen.listing ? ' selected' : '') + '>' + esc(l.name || ('Listing #' + l.id)) + '</option>'; }).join('')
            + '</select></div>';
        } else if(r.listing === 'required'){
          linkProblem = 'This is about a listing, and your account has none. Choose another topic, such as “Something else”.';
          html += '<p class="hc-hint hc-link-note">' + esc(linkProblem) + '</p>';
        }
      }
      links.innerHTML = html;
      var orderEl = document.getElementById('hcOrder'), listingEl = document.getElementById('hcListing');
      if(orderEl) orderEl.addEventListener('change', function(){ chosen.order = orderEl.value; if(chosen.order) chosen.listing = ''; drawLinks(); });
      if(listingEl) listingEl.addEventListener('change', function(){ chosen.listing = listingEl.value; });
    };
    cat.addEventListener('change', drawLinks); drawLinks();
    var body = document.getElementById('hcBody'), count = document.getElementById('hcCount');
    body.addEventListener('input', function(){ count.textContent = body.value.length; });
    var picked = wireFilePicker('hcFiles');
    var cb = document.getElementById('hcCallback'), cbField = document.getElementById('hcCallbackField');
    cb.addEventListener('change', function(){
      cbField.hidden = !cb.checked;
      if(cb.checked){ var ph = document.getElementById('hcCallbackPhone'); if(!ph.value) ph.focus(); }
    });

    document.getElementById('hcForm').addEventListener('submit', async function(e){
      e.preventDefault();
      var errEl = document.getElementById('hcError');
      var btn = document.getElementById('hcSubmit');
      var fail = function(msg){ errEl.textContent = msg; errEl.hidden = false; btn.disabled = false; btn.textContent = 'Send request'; };
      errEl.hidden = true;
      var subject = document.getElementById('hcSubject').value.trim();
      var text = body.value.trim();
      if(!cat.value) return fail('Choose what your request is about.');
      var rule = ruleFor(cat.value) || {};
      if(linkProblem) return fail(linkProblem);
      if(rule.booking === 'required' && !chosen.order) return fail('Choose the booking this is about.');
      if(rule.listing === 'required' && !chosen.order && !chosen.listing) return fail('Choose the listing this is about.');
      var cbPhone = (document.getElementById('hcCallbackPhone').value || '').trim();
      if(cb.checked && cbPhone.replace(/\D/g, '').length < 8) return fail('Enter the phone number we should call you on.');
      if(subject.length < 4) return fail('Please give your request a short title.');
      if(text.length < BODY_MIN) return fail('Please describe what happened in a few sentences, so we can help the first time.');
      btn.disabled = true;
      var urls = [];
      try{
        if(picked.files.length){ btn.textContent = 'Uploading files…'; urls = await uploadFiles(picked.files); }
      }catch(err){ return fail('A file could not be uploaded: ' + (err && err.message ? err.message : 'please try again') + '.'); }
      btn.textContent = 'Sending…';
      try{
        var out = await api('POST', '', {
          mode: 'supportCreate', category: cat.value, subject: subject, description: text,
          orderId: (rule.booking !== 'none' && chosen.order) || null,
          listingId: (rule.listing !== 'none' && !chosen.order && chosen.listing) || null,
          attachments: urls, callback: cb.checked, callbackPhone: cb.checked ? cbPhone : undefined
        });
        renderSent(out.ref, o.email);
      }catch(err){
        if(err.status === 401) return fail('Please log in again, then send your request.');
        fail(err.message);
      }
    });
  }

  function renderSent(ref, email){
    var html = '<div class="hc-sent">'
      + '<div class="privacy-eyebrow">Request received</div>'
      + '<h1 class="policies-title">Thank you. We are looking into it.</h1>'
      + '<p class="hc-ref">Your reference number <strong>' + esc(ref) + '</strong></p>'
      + '<p>' + (email ? 'A confirmation is on its way to ' + esc(email) + '. ' : '') + 'A member of our support team will reply within 48 hours, usually much sooner. We will email you whenever we reply.</p>'
      + '<div class="hc-actions">' + hlink('request=' + encodeURIComponent(ref), 'View your request', 'btn solid') + hlink('', 'Back to the Resolution Center', 'btn') + '</div>'
      + '</div>';
    try{ history.replaceState({ aervaHelp: true }, '', helpUrl('request=' + encodeURIComponent(ref))); }catch(e){}
    // Shown in place; the address already points at the request, so a refresh opens it.
    root.innerHTML = frame('new', html);
    wireLinks(root);
    window.scrollTo(0, 0);
  }

  // A file picker: images and PDFs, up to MAX_FILES, 8 MB each.
  function filePicker(id){
    return '<div class="hc-field"><label for="' + id + '">Photos or documents <span class="label-hint">(optional · up to ' + MAX_FILES + ' · JPG, PNG, WebP or PDF · 8 MB each)</span></label>'
      + '<input type="file" id="' + id + '" multiple accept="image/jpeg,image/png,image/webp,application/pdf" class="hc-file-input">'
      + '<ul class="hc-file-list" id="' + id + 'List"></ul><p class="hc-error" id="' + id + 'Err" hidden></p></div>';
  }
  function wireFilePicker(id){
    var input = document.getElementById(id), list = document.getElementById(id + 'List'), err = document.getElementById(id + 'Err');
    var state = { files: [] };
    var draw = function(){
      list.innerHTML = state.files.map(function(f, i){
        return '<li><span>' + esc(f.name) + ' <span class="hc-muted">(' + Math.max(1, Math.round(f.size / 1024)) + ' KB)</span></span>'
          + '<button type="button" data-i="' + i + '" aria-label="Remove ' + esc(f.name) + '">Remove</button></li>';
      }).join('');
      list.querySelectorAll('button').forEach(function(b){
        b.addEventListener('click', function(){ state.files.splice(Number(b.getAttribute('data-i')), 1); draw(); });
      });
    };
    input.addEventListener('change', function(){
      err.hidden = true;
      var problems = [];
      Array.prototype.forEach.call(input.files || [], function(f){
        if(FILE_TYPES.indexOf(f.type) < 0) problems.push('“' + f.name + '” is not a JPG, PNG, WebP or PDF.');
        else if(f.size > MAX_FILE_BYTES) problems.push('“' + f.name + '” is larger than 8 MB.');
        else if(state.files.length >= MAX_FILES) problems.push('Up to ' + MAX_FILES + ' files.');
        else state.files.push(f);
      });
      input.value = '';
      if(problems.length){ err.textContent = problems.filter(function(p, i, a){ return a.indexOf(p) === i; }).join(' '); err.hidden = false; }
      draw();
    });
    return state;
  }

  // ------------------------------------------------------------ my requests
  async function renderMine(){
    var head = '<p class="policy-back">' + hlink('', '‹ Resolution Center') + '</p><h1 class="policies-title">My requests</h1>';
    document.title = 'My requests — Aerva Resolution Center';
    if(!token()){ root.innerHTML = frame('mine', head + signInPanel('see your requests')); wireLinks(root); return; }
    root.innerHTML = frame('mine', head + '<p class="hc-muted">Loading…</p>');
    wireLinks(root);
    var list;
    try{ list = (await api('GET', 'mode=supportRequests')).requests || []; }
    catch(e){
      if(e.status === 401){ root.innerHTML = frame('mine', head + signInPanel('see your requests')); wireLinks(root); return; }
      root.innerHTML = frame('mine', head + '<p class="hc-error">' + esc(e.message) + '</p>'); wireLinks(root); return;
    }
    var body = !list.length
      ? '<div class="hc-empty"><p>You have not raised any requests.</p>' + hlink('new=1', 'Raise a request', 'btn solid') + '</div>'
      : '<ul class="hc-list">' + list.map(function(r){
          return '<li><a href="' + esc(helpUrl('request=' + encodeURIComponent(r.ref))) + '" data-help="request=' + esc(encodeURIComponent(r.ref)) + '" class="hc-row' + (r.unread ? ' is-unread' : '') + '">'
            + '<span class="hc-row-main"><span class="hc-row-subject">' + (r.unread ? '<span class="hc-dot" aria-label="New reply"></span>' : '') + esc(r.subject) + '</span>'
            + '<span class="hc-row-meta">' + esc(r.ref) + ' · ' + esc(r.categoryLabel) + (r.bookingName ? ' · ' + esc(r.bookingName) : r.listingName ? ' · ' + esc(r.listingName) : '') + '</span></span>'
            + '<span class="hc-row-side">' + statusChip(r.status, r.statusLabel) + '<span class="hc-row-date">Updated ' + esc(fmtDate(r.updatedAt)) + '</span></span>'
            + '</a></li>';
        }).join('') + '</ul>'
        + '<p class="hc-muted">' + hlink('new=1', 'Raise a new request') + '</p>';
    root.innerHTML = frame('mine', head + body);
    wireLinks(root);
  }

  // -------------------------------------------------------- one request
  async function renderRequest(ref){
    var head = '<p class="policy-back">' + hlink('mine=1', '‹ My requests') + '</p>';
    document.title = ref + ' — Aerva Resolution Center';
    if(!token()){
      root.innerHTML = frame('mine', head + signInPanel('see this request')
        + '<p class="hc-muted">Raised it with “Can’t sign in?”? Open it with the private link we gave you, or ' + hlink('newlink=1&request=' + encodeURIComponent(ref), 'get a new link') + '.</p>');
      wireLinks(root); return;
    }
    root.innerHTML = frame('mine', head + '<p class="hc-muted">Loading…</p>');
    wireLinks(root);
    var r;
    try{ r = (await api('GET', 'mode=supportRequest&ref=' + encodeURIComponent(ref))).request; }
    catch(e){
      if(e.status === 401){ root.innerHTML = frame('mine', head + signInPanel('see this request')); wireLinks(root); return; }
      root.innerHTML = frame('mine', head + '<p class="hc-error">' + esc(e.message) + '</p>'); wireLinks(root); return;
    }
    drawRequest(r);
  }

  function drawRequest(r){
    var head = '<p class="policy-back">' + hlink('mine=1', '‹ My requests') + '</p>';
    var about = r.bookingName ? 'Booking: ' + esc(r.bookingName) + (r.bookingCode ? ' · confirmation code ' + esc(r.bookingCode) : r.orderId ? ' (#' + esc(r.orderId) + ')' : '')
              : r.listingName ? 'Listing: ' + esc(r.listingName) : '';
    var thread = (r.messages || []).map(function(m){
      var who = m.from === 'you' ? 'You' : m.from;
      var cls = m.from === 'you' ? 'is-you' : m.from === 'Aerva Support' ? 'is-support' : 'is-system';
      var files = (m.files || []).map(function(u){
        return isImage(u)
          ? '<a href="' + esc(u) + '" target="_blank" rel="noopener" class="hc-thumb"><img src="' + esc(u) + '" alt="' + esc(fileName(u)) + '" loading="lazy"></a>'
          : '<a href="' + esc(u) + '" target="_blank" rel="noopener" class="hc-filelink">' + esc(fileName(u)) + '</a>';
      }).join('');
      // The assistant conversation that older chat requests carry is not a
      // message anyone wrote — it is a record of the whole exchange. It
      // folds away behind a line saying what it is, rather than sitting in
      // the thread as one enormous bubble signed by the wrong person
      // (owner, 22 Nov 2026: "AI conversation is confusing here").
      if(m.kind === 'transcript'){
        return '<li class="hc-msg is-transcript"><details><summary>Your earlier conversation with the assistant · '
          + esc(fmtDateTime(m.at)) + '</summary><pre class="hc-transcript">' + esc(m.body) + '</pre></details></li>';
      }
      if(cls === 'is-system') return '<li class="hc-msg is-system"><span>' + esc(m.body) + ' · ' + esc(fmtDateTime(m.at)) + '</span></li>';
      return '<li class="hc-msg ' + cls + '"><div class="hc-msg-head"><strong>' + esc(who) + '</strong><span>' + esc(fmtDateTime(m.at)) + '</span></div>'
        + '<div class="hc-msg-body">' + esc(m.body) + '</div>' + (files ? '<div class="hc-msg-files">' + files + '</div>' : '') + '</li>';
    }).join('');
    var statusNote = {
      open: 'We have your request. A member of our support team will reply within 48 hours of when you raised it.',
      in_progress: 'Our support team is looking into this.',
      waiting_on_you: 'We need something from you. Please reply below.',
      resolved: '',
      closed: r.autoClosed ? 'Closed automatically 48 hours after it was resolved, with no feedback. If you need more help, raise a new request and mention ' + r.ref + '.'
        : 'This request is closed. If you need more help, raise a new request and mention ' + r.ref + '.'
    }[r.status] || '';
    // Resolved: is it? Their answer closes it (with a rating), or opens it again.
    var stars = function(name){
      return '<div class="hc-stars" role="radiogroup" aria-label="Your rating">' + [5, 4, 3, 2, 1].map(function(n){
        return '<label><input type="radio" name="' + name + '" value="' + n + '"><span aria-hidden="true">★</span><span class="hc-sr">' + n + ' of 5</span></label>';
      }).join('') + '</div>';
    };
    var closesBy = r.autoCloseAt ? fmtDateTime(r.autoCloseAt) : '';
    var feedbackCard = r.askFeedback
      ? '<div class="hc-feedback" id="hcFeedback"><h2>We have marked this resolved. Is it?</h2>'
        + '<p class="hc-muted">Tell us before it closes' + (closesBy ? ' — it closes by itself on ' + esc(closesBy) + ' if we do not hear from you' : '') + '.</p>'
        + '<div class="hc-actions"><button type="button" class="btn solid" data-fb="yes">Yes, it is resolved</button><button type="button" class="btn" data-fb="no">No, something is still wrong</button></div>'
        + '<div class="hc-fb-panel" id="hcFbYes" hidden><p><strong>How did we do?</strong></p>' + stars('hcRating')
        + '<div class="hc-field"><label for="hcFbComment">Anything to add? <span class="label-hint">(optional)</span></label><textarea id="hcFbComment" rows="3" maxlength="1000"></textarea></div>'
        + '<button type="button" class="btn solid" id="hcFbConfirm">Confirm and close</button></div>'
        + '<div class="hc-fb-panel" id="hcFbNo" hidden><div class="hc-field"><label for="hcFbWhat">What is still not right?</label><textarea id="hcFbWhat" rows="4" maxlength="1000"></textarea></div>'
        + '<button type="button" class="btn solid" id="hcFbReopen">Open it again</button></div>'
        + '<p class="hc-error" id="hcFbErr" role="alert" hidden></p></div>'
      : '';
    var feedbackDone = r.status === 'closed' && r.feedback && r.feedback.resolved
      ? '<p class="hc-status-note hc-status-note-resolved">Your rating: <span class="hc-stars-static">' + '★★★★★'.slice(0, r.feedback.rating) + '<span>' + '★★★★★'.slice(r.feedback.rating) + '</span></span>'
        + (r.feedback.comment ? ' — “' + esc(r.feedback.comment) + '”' : '') + '. Thank you.</p>' : '';
    var reply = r.canReply
      ? '<form class="hc-form hc-reply" id="hcReplyForm" novalidate><div class="hc-field"><label for="hcReply">Reply</label>'
        + '<textarea id="hcReply" rows="5" maxlength="' + BODY_MAX + '" placeholder="Add information, answer our question, or tell us it is sorted."></textarea></div>'
        + filePicker('hcReplyFiles')
        + '<p class="hc-error" id="hcReplyErr" role="alert" hidden></p>'
        + '<div class="hc-actions"><button type="submit" class="btn solid" id="hcReplyBtn">Send reply</button>'
        + (r.canClose && !r.askFeedback ? '<button type="button" class="btn hc-close-btn" id="hcCloseBtn">Close this request</button>' : '') + '</div></form>'
        + (r.canClose && !r.askFeedback ? '<div class="hc-feedback" id="hcCloseCard" hidden><h2>Close this request</h2><p class="hc-muted">Before you close it, tell us how we did.</p>'
          + stars('hcCloseRating')
          + '<div class="hc-field"><label for="hcCloseComment">Anything to add? <span class="label-hint">(optional)</span></label><textarea id="hcCloseComment" rows="3" maxlength="1000"></textarea></div>'
          + '<div class="hc-actions"><button type="button" class="btn solid" id="hcCloseConfirm">Close with this rating</button><button type="button" class="btn" id="hcCloseCancel">Keep it open</button></div>'
          + '<p class="hc-error" id="hcCloseErr" role="alert" hidden></p></div>' : '')
      : '';
    // Aerva cancelling a booking for this host: they confirm (or decline) here.
    var hcx = r.hostCancel, rupees = function(n){ return '\u20B9' + Math.round(Number(n) || 0).toLocaleString('en-IN'); };
    var hostCancelCard = !hcx ? '' : hcx.status === 'pending'
      ? '<div class="hc-feedback" id="hcHostCancel"><h2>Confirm the cancellation of ' + esc(hcx.booking || ('booking #' + hcx.orderId)) + '</h2>'
        + '<ul class="hc-muted" style="text-align:left; line-height:1.6;">'
        + '<li>Everything the guest paid — <strong>' + esc(rupees(hcx.refund)) + '</strong> (the booking, GST, Aerva\u2019s service fee and any deposit) — goes back to them: any deposit to their payment method, the rest held for them as Aerva credit, which they can use or have refunded at any time.</li>'
        + '<li>It counts as one of your cancellations.</li>'
        + (hcx.couponAmount > 0
          ? '<li>Check-in is within 48 hours, so you must first pay for an Aerva coupon worth <strong>' + esc(rupees(hcx.couponAmount)) + '</strong> (10% of the booking) for the guest. '
            + (hcx.couponPaid ? 'You have paid it; it is sent to the guest automatically once the booking is cancelled.' : 'You pay it here when you confirm; it is sent to the guest automatically once the booking is cancelled.')
            + ' Aerva does not pay it or deduct it later, and what you pay is not refunded.</li>'
          : '<li>No coupon is needed: check-in is more than 48 hours away.</li>')
        + '</ul><p class="hc-muted">Nothing is cancelled until you confirm' + (hcx.needsPayment ? ' and your payment goes through' : '') + '. This cannot be undone.</p>'
        + '<div class="hc-actions"><button type="button" class="btn solid" id="hcHostCancelYes">' + (hcx.needsPayment ? 'Pay ' + esc(rupees(hcx.couponAmount)) + ' and confirm' : 'Confirm the cancellation') + '</button><button type="button" class="btn" id="hcHostCancelNo">Do not cancel</button></div>'
        + '<p class="hc-error" id="hcHostCancelErr" role="alert" hidden></p></div>'
      : '<p class="hc-status-note">' + esc(hcx.status === 'confirmed'
          ? 'You confirmed the cancellation. Everything the guest paid is held for them as Aerva credit.' + (hcx.couponAmount > 0 ? ' The ' + rupees(hcx.couponAmount) + ' coupon you paid for is sent to the guest automatically.' : '')
          : hcx.status === 'declined' ? 'You chose not to cancel. The booking stays as it is.' : 'This cancellation was not completed. Aerva Support will follow up.') + '</p>';
    var html = head
      + '<div class="hc-req-head"><div><div class="privacy-eyebrow">' + esc(r.ref) + ' · ' + esc(r.categoryLabel) + '</div>'
      + '<h1 class="policies-title hc-req-title">' + esc(r.subject) + '</h1>'
      + '<p class="hc-muted">' + (about ? about + ' · ' : '') + 'Raised ' + esc(fmtDate(r.createdAt))
      + (r.callbackPhone ? ' · We will call you on ' + esc(r.callbackPhone) : '') + '</p></div>'
      + statusChip(r.status, r.statusLabel) + '</div>'
      + statusStrip(r)
      + (statusNote ? '<p class="hc-status-note hc-status-note-' + esc(r.status) + '">' + esc(statusNote) + '</p>' : '')
      + (r.status === 'resolved' ? '<div class="hc-actions hc-not-sorted"><button type="button" class="btn" id="hcNotSorted">No — this isn’t resolved</button></div>' : '')
      + hostCancelCard
      + feedbackDone
      + feedbackCard
      + '<h2 class="hc-timeline-title">Timeline</h2><ol class="hc-thread">' + thread + '</ol>'
      + reply
      + (!r.canReply ? '<div class="hc-actions">' + hlink('new=1', 'Raise a new request', 'btn solid') + '</div>' : '');
    root.innerHTML = frame('mine', html);
    wireLinks(root);
    // "This isn't resolved", one tap from the banner (owner, 12 Nov 2026,
    // suggestion 11): the same thing the feedback card does, or the reply
    // box where there is no card.
    var notSorted = document.getElementById('hcNotSorted');
    if(notSorted) notSorted.addEventListener('click', function(){
      var no = document.querySelector('[data-fb="no"]');
      if(no){ no.click(); var w = document.getElementById('hcFbWhat'); if(w){ w.focus(); w.scrollIntoView({ block: 'center' }); } return; }
      var ta = document.getElementById('hcReply');
      if(ta){ ta.value = ta.value || 'This is not resolved: '; ta.focus(); ta.scrollIntoView({ block: 'center' }); }
    });
    [['hcHostCancelYes', true], ['hcHostCancelNo', false]].forEach(function(p){
      var b = document.getElementById(p[0]); if(!b) return;
      b.addEventListener('click', async function(){
        var err = document.getElementById('hcHostCancelErr'); err.hidden = true;
        var both = [document.getElementById('hcHostCancelYes'), document.getElementById('hcHostCancelNo')];
        var busy = function(on){ both.forEach(function(x){ if(x) x.disabled = on; }); };
        var fail = function(m){ err.textContent = m; err.hidden = false; busy(false); };
        var answer = async function(payment){
          try{ drawRequest((await api('POST', '', { mode: 'hostCancelAnswer', ref: r.ref, accept: p[1], payment: payment || undefined })).request); }
          catch(e){ fail(e.message); }
        };
        if(!p[1]) { busy(true); return answer(); }
        if(!confirm('Cancel this booking now? Everything the guest paid is held for them as Aerva credit.' + (hcx.couponAmount > 0 ? (hcx.needsPayment ? ' You pay ' : ' You have paid ') + rupees(hcx.couponAmount) + ' for the guest’s coupon; it is not refunded.' : ''))) return;
        busy(true);
        if(!hcx.needsPayment) return answer();
        // Within 48 hours of check-in: the host pays the guest's coupon first
        // (Razorpay). The booking is cancelled only once the payment is verified.
        var buy;
        try{ buy = await api('POST', '', { mode: 'hostCancelPay', ref: r.ref }); }
        catch(e){ return fail(e.message); }
        if(buy.alreadyPaid) return answer();
        if(typeof Razorpay === 'undefined') return fail('Payment is not available right now. Please try again in a moment.');
        new Razorpay({
          key: buy.keyId, amount: buy.amount * 100, currency: 'INR', order_id: buy.razorpayOrderId,
          name: 'Aerva', description: 'Guest cancellation coupon', theme: { color: '#a9884f' },
          handler: function(resp){ answer({ couponId: buy.couponId, razorpay_order_id: resp.razorpay_order_id, razorpay_payment_id: resp.razorpay_payment_id, razorpay_signature: resp.razorpay_signature }); },
          modal: { ondismiss: function(){ busy(false); } }
        }).open();
      });
    });
    if(!r.canReply) return;

    var picked = wireFilePicker('hcReplyFiles');
    var form = document.getElementById('hcReplyForm');
    form.addEventListener('submit', async function(e){
      e.preventDefault();
      var err = document.getElementById('hcReplyErr'), btn = document.getElementById('hcReplyBtn');
      var text = document.getElementById('hcReply').value.trim();
      var fail = function(msg){ err.textContent = msg; err.hidden = false; btn.disabled = false; btn.textContent = 'Send reply'; };
      err.hidden = true;
      if(!text && !picked.files.length) return fail('Write your reply first.');
      btn.disabled = true;
      var urls = [];
      try{ if(picked.files.length){ btn.textContent = 'Uploading files…'; urls = await uploadFiles(picked.files); } }
      catch(x){ return fail('A file could not be uploaded: ' + (x && x.message ? x.message : 'please try again') + '.'); }
      btn.textContent = 'Sending…';
      try{
        var out = await api('POST', '', { mode: 'supportReply', ref: r.ref, text: text, attachments: urls });
        drawRequest(out.request);
      }catch(x){ fail(x.message); }
    });
    var rated = function(name){ var c = root.querySelector('input[name="' + name + '"]:checked'); return c ? Number(c.value) : 0; };
    var showErr = function(id, msg){ var e = document.getElementById(id); e.textContent = msg; e.hidden = false; };
    // Closing it themselves: the rating is asked first.
    // Picking a star clears the "choose a rating" message.
    Array.prototype.forEach.call(document.querySelectorAll('.hc-stars input'), function(el){
      el.addEventListener('change', function(){ ['hcFbErr', 'hcCloseErr'].forEach(function(id){ var e = document.getElementById(id); if(e) e.hidden = true; }); });
    });
    var closeBtn = document.getElementById('hcCloseBtn');
    if(closeBtn) closeBtn.addEventListener('click', function(){
      var card = document.getElementById('hcCloseCard'); card.hidden = false; closeBtn.hidden = true; card.scrollIntoView({ block: 'center' });
    });
    var closeCancel = document.getElementById('hcCloseCancel');
    if(closeCancel) closeCancel.addEventListener('click', function(){ document.getElementById('hcCloseCard').hidden = true; closeBtn.hidden = false; });
    var closeConfirm = document.getElementById('hcCloseConfirm');
    if(closeConfirm) closeConfirm.addEventListener('click', async function(){
      var n = rated('hcCloseRating');
      if(!n) return showErr('hcCloseErr', 'Choose a rating from 1 to 5 stars first.');
      closeConfirm.disabled = true;
      try{ drawRequest((await api('POST', '', { mode: 'supportClose', ref: r.ref, rating: n, comment: document.getElementById('hcCloseComment').value })).request); }
      catch(x){ closeConfirm.disabled = false; showErr('hcCloseErr', x.message); }
    });
    // Resolved: yes (rate and close) or no (open it again).
    root.querySelectorAll('[data-fb]').forEach(function(b){
      b.addEventListener('click', function(){
        document.getElementById('hcFbYes').hidden = b.getAttribute('data-fb') !== 'yes';
        document.getElementById('hcFbNo').hidden = b.getAttribute('data-fb') !== 'no';
        document.getElementById('hcFbErr').hidden = true;
      });
    });
    var fbConfirm = document.getElementById('hcFbConfirm');
    if(fbConfirm) fbConfirm.addEventListener('click', async function(){
      var n = rated('hcRating');
      if(!n) return showErr('hcFbErr', 'Choose a rating from 1 to 5 stars first.');
      fbConfirm.disabled = true;
      try{ drawRequest((await api('POST', '', { mode: 'supportFeedback', ref: r.ref, resolved: true, rating: n, comment: document.getElementById('hcFbComment').value })).request); }
      catch(x){ fbConfirm.disabled = false; showErr('hcFbErr', x.message); }
    });
    var fbReopen = document.getElementById('hcFbReopen');
    if(fbReopen) fbReopen.addEventListener('click', async function(){
      var what = document.getElementById('hcFbWhat').value.trim();
      if(what.length < 5) return showErr('hcFbErr', 'Tell us what is still not right, so we can pick it up again.');
      fbReopen.disabled = true;
      try{ drawRequest((await api('POST', '', { mode: 'supportFeedback', ref: r.ref, resolved: false, comment: what })).request); }
      catch(x){ fbReopen.disabled = false; showErr('hcFbErr', x.message); }
    });
  }

  // --------------------------------------------------------- can't sign in
  // A request without an account. The answer is the same whether or not the
  // email has an account. The person follows it on its private link
  // (renderKeyed); Aerva may also call them.
  function signinProblems(){
    var p = S().signinProblems;
    return (p && p.length) ? p : [
      { key: 'suspended', label: 'My account is suspended' },
      { key: 'email_changed', label: 'Someone changed my email / I’m locked out' },
      { key: 'no_codes', label: 'I don’t receive sign-in codes' },
      { key: 'other', label: 'Other sign-in problem' }
    ];
  }

  function renderSignin(){
    var want = params().get('problem') || '';
    var head = '<p class="policy-back">' + hlink('', '‹ Resolution Center') + '</p>'
      + '<div class="privacy-eyebrow">Aerva Support</div>'
      + '<h1 class="policies-title">Can’t sign in?</h1>'
      + '<p class="hc-intro">If your account is suspended, someone changed your email without your permission, or sign-in codes do not arrive, tell us here. You do not need to sign in. You will get a private link to follow your request and talk to Aerva Support, and we may call you.</p>';
    var form = '<form class="hc-form hc-signin-form" id="hcSoForm" novalidate>'
      + '<fieldset class="hc-field hc-radios"><legend>What is the problem?</legend>'
      + signinProblems().map(function(p){
          return '<label class="hc-check"><input type="radio" name="hcSoProblem" value="' + esc(p.key) + '"' + (p.key === want ? ' checked' : '') + '><span>' + esc(p.label) + '</span></label>';
        }).join('') + '</fieldset>'
      + '<div class="hc-field"><label for="hcSoEmail">Email on your Aerva account</label>'
      + '<input type="email" id="hcSoEmail" maxlength="254" autocomplete="email" inputmode="email" placeholder="you@example.com"></div>'
      + '<div class="hc-field"><label for="hcSoPhone">Phone number we can call</label>'
      + '<input type="tel" id="hcSoPhone" maxlength="20" autocomplete="tel" inputmode="tel" placeholder="+91 98765 43210">'
      + '<p class="hc-hint">Add the country code if it is not an Indian number.</p></div>'
      + '<div class="hc-field"><label for="hcSoContact">Email we can reach you at now <span class="label-hint">(optional)</span></label>'
      + '<input type="email" id="hcSoContact" maxlength="254" autocomplete="off" inputmode="email" placeholder="Only if it is different">'
      + '<p class="hc-hint">If you cannot use the email on your account any more. We will write to this one instead.</p></div>'
      + '<div class="hc-field"><label for="hcSoBody">What happened?</label>'
      + '<textarea id="hcSoBody" rows="6" maxlength="' + SO_BODY_MAX + '" placeholder="What you see when you try to sign in, since when, and anything that changed on your account."></textarea>'
      + '<p class="hc-hint"><span id="hcSoCount">0</span> / ' + SO_BODY_MAX + '</p></div>'
      // People never see or fill this; automated form-fillers do.
      + '<div class="hc-hp" aria-hidden="true"><label for="hcSoWebsite">Website</label><input type="text" id="hcSoWebsite" name="website" tabindex="-1" autocomplete="off"></div>'
      + '<p class="hc-error" id="hcSoError" role="alert" hidden></p>'
      + '<div class="hc-actions"><button type="submit" class="btn solid" id="hcSoSubmit">Send</button>'
      + '<span class="hc-muted">Aerva will never ask for your password or a sign-in code.</span></div>'
      + '</form>';
    root.innerHTML = frame('signin', head + form);
    wireLinks(root);
    document.title = 'Can’t sign in? — Aerva Resolution Center';
    var body = document.getElementById('hcSoBody'), count = document.getElementById('hcSoCount');
    body.addEventListener('input', function(){ count.textContent = body.value.length; });
    document.getElementById('hcSoForm').addEventListener('submit', async function(e){
      e.preventDefault();
      var errEl = document.getElementById('hcSoError'), btn = document.getElementById('hcSoSubmit');
      var fail = function(msg){ errEl.textContent = msg; errEl.hidden = false; btn.disabled = false; btn.textContent = 'Send'; };
      errEl.hidden = true;
      var picked = root.querySelector('input[name="hcSoProblem"]:checked');
      var email = document.getElementById('hcSoEmail').value.trim();
      var phone = document.getElementById('hcSoPhone').value.trim();
      var contact = document.getElementById('hcSoContact').value.trim();
      var text = body.value.trim();
      var looksEmail = function(v){ return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); };
      if(!picked) return fail('Choose what the problem is.');
      if(!looksEmail(email)) return fail('Enter the email address on your Aerva account.');
      if(phone.replace(/\D/g, '').length < 8) return fail('Enter a phone number we can call you on.');
      if(contact && !looksEmail(contact)) return fail('Enter a valid email address we can reach you at, or leave it empty.');
      if(text.length < SO_BODY_MIN) return fail('Please describe the problem in a few sentences (at least ' + SO_BODY_MIN + ' characters).');
      btn.disabled = true; btn.textContent = 'Sending…';
      try{
        var res = await fetch(API + '/api/guest-auth', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'support-signed-out', problem: picked.value, accountEmail: email, phone: phone,
            contactEmail: contact, description: text, website: document.getElementById('hcSoWebsite').value }) });
        var data = {};
        try{ data = await res.json(); }catch(x){ data = {}; }
        if(!res.ok) return fail(data.error || 'Your request could not be sent right now. Please try again in a few minutes.');
        renderSigninSent(data.ref, data.message, data.key);
      }catch(x){ fail('Your request could not be sent right now. Please check your connection and try again.'); }
    });
  }

  function renderSigninSent(ref, message, key){
    var link = key ? soLink(ref, key) : '';
    if(key) soKeySet(ref, key);
    var html = '<div class="hc-sent">'
      + '<div class="privacy-eyebrow">Request received</div>'
      + '<h1 class="policies-title">Thank you.</h1>'
      + '<p class="hc-ref">Your reference number <strong>' + esc(ref) + '</strong></p>'
      + '<p>' + esc(message || ('Thanks — reference ' + ref + '; Aerva will contact you by phone or at the email you gave.')) + '</p>'
      + (link
        ? '<div class="hc-so-link" id="hcSoLinkBox"><p><strong>Save this link — it’s how you follow your request.</strong> Read Aerva’s replies and answer them there, without signing in. We have emailed it to you too.</p>'
          + '<div class="hc-so-linkrow"><input type="text" id="hcSoLink" readonly value="' + esc(link) + '" aria-label="Your private link">'
          + '<button type="button" class="btn" id="hcSoCopy">Copy</button></div>'
          + '<p class="hc-muted hc-small">Do not share it: anyone with the link can read and reply to this request.</p></div>'
          + '<div class="hc-actions"><a class="btn solid" id="hcSoOpen" href="' + esc(helpUrl('request=' + encodeURIComponent(ref))) + '">Open your request</a>' + hlink('', 'Back to the Resolution Center', 'btn') + '</div>'
        : '<div class="hc-actions">' + hlink('', 'Back to the Resolution Center', 'btn') + '</div>')
      + '<p class="hc-muted">Keep the reference number. Aerva will never ask for your password or a sign-in code.</p>'
      + '</div>';
    root.innerHTML = frame('signin', html);
    wireLinks(root);
    var copy = document.getElementById('hcSoCopy');
    if(copy) copy.addEventListener('click', function(){
      var input = document.getElementById('hcSoLink');
      var done = function(){ copy.textContent = 'Copied'; setTimeout(function(){ copy.textContent = 'Copy'; }, 2000); };
      try{ navigator.clipboard.writeText(input.value).then(done, function(){ input.select(); document.execCommand('copy'); done(); }); }
      catch(e){ input.select(); try{ document.execCommand('copy'); done(); }catch(x){} }
    });
    var open = document.getElementById('hcSoOpen');
    if(open) open.addEventListener('click', function(e){ e.preventDefault(); go('request=' + encodeURIComponent(ref)); });
    window.scrollTo(0, 0);
  }

  // ------------------------------------------------ a signed-out request's private page
  async function renderKeyed(ref){
    privatePage();
    var q = params();
    var key = q.get('key') || '';
    if(key){
      soKeySet(ref, key);
      // Out of the address bar (and so out of history, bookmarks and screenshots).
      try{ history.replaceState({ aervaHelp: true }, '', helpUrl('request=' + encodeURIComponent(ref))); }catch(e){}
    } else key = soKeyGet(ref);
    document.title = ref + ' — Aerva Resolution Center';
    root.innerHTML = frame('signin', '<p class="hc-muted">Loading…</p>');
    var r;
    try{ r = (await soApi('support-signed-out-view', { ref: ref, key: key })).request; }
    catch(e){ return keyedError(ref, e); }
    drawKeyed(r, key);
  }

  function keyedError(ref, e){
    if(e.status === 404 || e.status === 410) soKeyDrop(ref);
    var html = '<div class="hc-sent">'
      + '<div class="privacy-eyebrow">' + esc(ref) + '</div>'
      + '<h1 class="policies-title">' + (e.status === 410 ? 'This request is closed' : 'This link does not work') + '</h1>'
      + '<p class="hc-error" role="alert">' + esc(e.message) + '</p>'
      + (e.status === 410
        ? '<div class="hc-actions">' + hlink('signin=1', 'Raise a new request', 'btn solid') + '</div>'
        : '<div class="hc-actions">' + hlink('newlink=1&request=' + encodeURIComponent(ref), 'Get a new link', 'btn solid') + hlink('', 'Resolution Center', 'btn') + '</div>')
      + '</div>';
    root.innerHTML = frame('signin', html);
    wireLinks(root);
  }

  function drawKeyed(r, key){
    var thread = (r.messages || []).map(function(m){
      var who = m.from === 'you' ? 'You' : m.from;
      var cls = m.from === 'you' ? 'is-you' : m.from === 'Aerva Support' ? 'is-support' : 'is-system';
      if(cls === 'is-system') return '<li class="hc-msg is-system"><span>' + esc(m.body) + ' · ' + esc(fmtDateTime(m.at)) + '</span></li>';
      return '<li class="hc-msg ' + cls + '"><div class="hc-msg-head"><strong>' + esc(who) + '</strong><span>' + esc(fmtDateTime(m.at)) + '</span></div>'
        + '<div class="hc-msg-body">' + esc(m.body) + '</div></li>';
    }).join('');
    var max = r.replyMax || SO_BODY_MAX;
    var statusNote = {
      open: 'We have your request. Aerva Support will reply here, usually within 48 hours, and may call you.',
      in_progress: 'Aerva Support is looking into this.',
      waiting_on_you: 'We need something from you. Please reply below.',
      resolved: 'We have marked this resolved. If something is still not right, reply below and it opens again.' + (r.autoCloseAt ? ' Otherwise it closes by itself on ' + fmtDateTime(r.autoCloseAt) + '.' : ''),
      closed: 'This request is closed.' + (r.linkEndsAt ? ' You can read it here until ' + fmtDate(r.linkEndsAt) + '.' : '') + ' Raise a new one if you still need help.'
    }[r.status] || '';
    var reply = r.canReply
      ? '<form class="hc-form hc-reply" id="hcSoReplyForm" novalidate><div class="hc-field"><label for="hcSoReply">Reply</label>'
        + '<textarea id="hcSoReply" rows="5" maxlength="' + max + '" placeholder="Answer our question, add details, or tell us it is sorted."></textarea>'
        + '<p class="hc-hint"><span id="hcSoReplyCount">0</span> / ' + max + '</p></div>'
        + '<p class="hc-error" id="hcSoReplyErr" role="alert" hidden></p>'
        + '<div class="hc-actions"><button type="submit" class="btn solid" id="hcSoReplyBtn">Send reply</button>'
        + '<button type="button" class="btn" id="hcSoRefresh">Check for replies</button></div></form>'
      : '<div class="hc-actions">' + hlink('signin=1', 'Raise a new request', 'btn solid') + '</div>';
    var html = '<p class="policy-back">' + hlink('', '‹ Resolution Center') + '</p>'
      + '<div class="hc-req-head"><div><div class="privacy-eyebrow">' + esc(r.ref) + ' · ' + esc(r.categoryLabel) + '</div>'
      + '<h1 class="policies-title hc-req-title">' + esc(r.subject) + '</h1>'
      + '<p class="hc-muted">Raised ' + esc(fmtDate(r.createdAt)) + ' without signing in'
      + (r.phoneEnding ? ' · We may call you on the number ending ' + esc(r.phoneEnding) : '') + '</p></div>'
      + statusChip(r.status, r.statusLabel) + '</div>'
      + statusStrip(r)
      + (statusNote ? '<p class="hc-status-note hc-status-note-' + esc(r.status) + '">' + esc(statusNote) + '</p>' : '')
      + '<h2 class="hc-timeline-title">Conversation</h2><ol class="hc-thread">' + thread + '</ol>'
      + reply
      + '<p class="hc-muted hc-small">This is your private page for this request — keep the link to yourself. Lost it, or think someone else has it? '
      + hlink('newlink=1&request=' + encodeURIComponent(r.ref), 'Get a new link') + ' (earlier links stop working). Aerva will never ask for your password or a sign-in code.</p>';
    root.innerHTML = frame('signin', html);
    wireLinks(root);
    if(!r.canReply) return;
    var ta = document.getElementById('hcSoReply'), count = document.getElementById('hcSoReplyCount');
    ta.addEventListener('input', function(){ count.textContent = ta.value.length; });
    var refresh = async function(){
      try{ drawKeyed((await soApi('support-signed-out-view', { ref: r.ref, key: key })).request, key); }
      catch(e){ keyedError(r.ref, e); }
    };
    document.getElementById('hcSoRefresh').addEventListener('click', refresh);
    // New replies show up by themselves while the page is open (not while typing).
    if(soTimer) clearInterval(soTimer);
    soTimer = setInterval(function(){
      var still = document.getElementById('hcSoReply');
      if(!still){ clearInterval(soTimer); soTimer = null; return; }
      if(document.visibilityState === 'visible' && !still.value) refresh();
    }, 60000);
    document.getElementById('hcSoReplyForm').addEventListener('submit', async function(e){
      e.preventDefault();
      var err = document.getElementById('hcSoReplyErr'), btn = document.getElementById('hcSoReplyBtn');
      var text = ta.value.trim();
      var fail = function(msg){ err.textContent = msg; err.hidden = false; btn.disabled = false; btn.textContent = 'Send reply'; };
      err.hidden = true;
      if(!text) return fail('Write your reply first.');
      if(text.length > max) return fail('Please keep your reply under ' + max + ' characters.');
      btn.disabled = true; btn.textContent = 'Sending…';
      try{ drawKeyed((await soApi('support-signed-out-reply', { ref: r.ref, key: key, text: text })).request, key); }
      catch(x){
        if(x.status === 404 || x.status === 410) return keyedError(r.ref, x);
        fail(x.message);
      }
    });
  }

  // "Get a new link": the reference and the email Aerva writes to. The answer
  // is the same whether or not they match.
  function renderNewLink(ref){
    var html = '<p class="policy-back">' + hlink('', '‹ Resolution Center') + '</p>'
      + '<div class="privacy-eyebrow">Aerva Support</div>'
      + '<h1 class="policies-title">Get a new link to your request</h1>'
      + '<p class="hc-intro">For a request raised with “Can’t sign in?”. Enter its reference number and the email address Aerva writes to about it (the one you gave to reach you, or your account email if you gave no other). We will email a new private link there. Earlier links stop working.</p>'
      + '<form class="hc-form hc-signin-form" id="hcNlForm" novalidate>'
      + '<div class="hc-field"><label for="hcNlRef">Reference number</label><input type="text" id="hcNlRef" maxlength="11" autocomplete="off" placeholder="SR-12345678" value="' + esc(ref) + '"></div>'
      + '<div class="hc-field"><label for="hcNlEmail">Email address</label><input type="email" id="hcNlEmail" maxlength="254" autocomplete="email" inputmode="email" placeholder="you@example.com"></div>'
      + '<p class="hc-error" id="hcNlErr" role="alert" hidden></p>'
      + '<p class="hc-status-note" id="hcNlDone" role="status" hidden></p>'
      + '<div class="hc-actions"><button type="submit" class="btn solid" id="hcNlBtn">Email me a new link</button></div></form>';
    root.innerHTML = frame('signin', html);
    wireLinks(root);
    document.title = 'Get a new link — Aerva Resolution Center';
    document.getElementById('hcNlForm').addEventListener('submit', async function(e){
      e.preventDefault();
      var err = document.getElementById('hcNlErr'), done = document.getElementById('hcNlDone'), btn = document.getElementById('hcNlBtn');
      var r = document.getElementById('hcNlRef').value.trim().toUpperCase(), em = document.getElementById('hcNlEmail').value.trim();
      err.hidden = true; done.hidden = true;
      if(!/^SR-\d{8}$/.test(r)) { err.textContent = 'Enter the reference number, like SR-12345678.'; err.hidden = false; return; }
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) { err.textContent = 'Enter the email address Aerva writes to about this request.'; err.hidden = false; return; }
      btn.disabled = true; btn.textContent = 'Sending…';
      try{
        var out = await soApi('support-signed-out-new-link', { ref: r, contactEmail: em });
        done.textContent = out.message || 'If the details match, we’ve emailed a new link.'; done.hidden = false;
      }catch(x){ err.textContent = x.message; err.hidden = false; }
      btn.disabled = false; btn.textContent = 'Email me a new link';
    });
  }

  // ----------------------------------------------------------------- router
  function render(){
    if(!root) return;
    if(soTimer){ clearInterval(soTimer); soTimer = null; }
    var q = params();
    if(q.get('signin')) return renderSignin();
    if(q.get('newlink')) return renderNewLink(q.get('request') || '');
    if(q.get('request')){
      var ref = String(q.get('request')).trim().toUpperCase();
      if(q.get('key') || soKeyGet(ref)) return renderKeyed(ref);
      return renderRequest(q.get('request'));
    }
    if(q.get('new')) return renderNew();
    if(q.get('mine')) return renderMine();
    if(q.get('topic')) return renderTopic(q.get('topic'));
    return renderHome();
  }

  function show(){
    var section = document.getElementById('helpView');
    root = document.getElementById('helpBody');
    if(!section || !root) return;
    section.style.display = 'block';
    document.body.classList.remove('showing-hero');
    if(!popWired){
      popWired = true;
      window.addEventListener('popstate', function(){
        if(params().get('view') === 'help' && section.style.display !== 'none'){ render(); }
      });
    }
    render();
    window.scrollTo(0, 0);
  }

  // Signed in as a host after the page was drawn: draw it again.
  function refresh(){ var v = document.getElementById('helpView'); if(v && v.style.display === 'block' && root) render(); }
  window.AervaHelp = { show: show, refresh: refresh };
})();
