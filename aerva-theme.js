// /aerva-theme.js
// Light or black, per device. Loaded at the very top of <head> on every
// page, without defer, so the page paints in the right theme the first time
// (no flash of white before it turns black).
//
// Owner, 23 Nov 2026: "provide me a black theme as well", in Account
// Settings for guests and hosts, and in the admin portal.
//
// HOW IT WORKS, and why this way. The pages carry some 1,600 fixed colours
// and aerva.js writes colours into the screens it builds, so a second
// hand-made palette would always be missing something. Instead the whole
// page is flipped once (light becomes dark, dark becomes light, the hues
// stay: Aerva's gold stays gold) and everything that is a picture is
// flipped back, so photos, maps, videos and the Razorpay window keep their
// colours. Tested: sky, skin, greenery and wood come back exact; only very
// vivid colours (a pure red) come back slightly softer, because the flip
// cannot hold colours brighter than the screen can show.
//
// The choice lives on this device only (localStorage). The site and the
// admin portal keep separate choices: <script src="aerva-theme.js"
// data-key="aerva_admin_theme"> on the admin page.
//
// Choices: 'light' (the default), 'black', 'device' (follows the phone or
// computer's own dark-mode setting).
(function () {
  'use strict';
  var me = document.currentScript;
  var KEY = (me && me.getAttribute('data-key')) || 'aerva_theme';
  var CHOICES = ['light', 'black', 'device'];
  var root = document.documentElement;

  var FLIP = 'invert(1) hue-rotate(180deg)';
  // Areas that are already dark by design and sit on photos keep their own
  // look: the home page's photo band, the see-through header over it, and
  // the charcoal footer. Flipping them would put dark text on a photo.
  var KEEP = '.filter-bg-wrap,body.showing-hero header:not(.scrolled),footer,.theme-keep';
  // The Aerva mark and small drawn icons are part of the page, not photos:
  // they are left out, so they follow the page (the dark mark becomes light
  // on black) and the page's own logo effects (white over the photo band,
  // white in the footer) still apply.
  var NOT_LOGO = ':not([src*="aerva-logo"]):not(.nav-logo img):not(.ah-logo img):not(.foot-logo img):not([src^="data:image/svg"])';
  var PICS = 'img' + NOT_LOGO + ',video,picture,canvas,iframe,embed,object,' +
    '[style*="url("]:not([style*="data:image/svg"]),.leaflet-tile-pane';
  // !important: the pages set "filter:none" on their photos in places (the
  // listing cards do, 23 Nov 2026), which would otherwise leave the photos
  // flipped, as negatives.
  var css =
    'html[data-theme="black"]{filter:' + FLIP + ';background:#fff;}' +
    // Pictures, and the dark-by-design areas, flip back to their true colours.
    'html[data-theme="black"] :is(' + PICS + ',' + KEEP + '){filter:' + FLIP + ' !important;}' +
    // ...but only once: anything inside something already flipped back stays as it is.
    'html[data-theme="black"] :is(' + KEEP + ',picture,[style*="url("]:not([style*="data:image/svg"]),.leaflet-tile-pane) ' +
      ':is(' + PICS + ',' + KEEP + '){filter:none !important;}' +
    // The picker that mount() draws.
    '.theme-picker{display:flex;flex-wrap:wrap;gap:10px 22px;margin-top:6px;}' +
    '.theme-choice{display:inline-flex;align-items:center;gap:8px;font-size:14px;cursor:pointer;min-height:44px;}' +
    '.theme-choice input{accent-color:#a9884f;width:18px;height:18px;margin:0;}';

  function read() {
    try { var v = localStorage.getItem(KEY); return CHOICES.indexOf(v) >= 0 ? v : 'light'; } catch (e) { return 'light'; }
  }
  var mq = null;
  try { mq = window.matchMedia('(prefers-color-scheme: dark)'); } catch (e) {}
  function isBlack(choice) {
    return choice === 'black' || (choice === 'device' && !!(mq && mq.matches));
  }
  // DIMMED BACKDROPS. Behind every pop-up sits a full-screen layer of
  // see-through dark (rgba(20,17,14,0.6) and the like, about 50 of them,
  // built in CSS, in markup and in script). Flipped, that dark turns into a
  // pale haze over the whole page. So in black mode, any full-screen layer
  // that is see-through and dark gets the opposite colour at the same
  // see-through level, which the flip turns back into the original dark.
  // Only elements that just changed are looked at, at most once a frame.
  var DIM = 'data-theme-dim';
  var CANDIDATES = '[class*="overlay"],[class*="Overlay"],[id*="verlay"],[class*="modal"],[class*="backdrop"],' +
    '[class*="scrim"],[class*="pop"],[class*="viewer"],[class*="sheet"],body>div';
  function darkSeeThrough(el) {
    if (!el || el.nodeType !== 1 || el.hasAttribute(DIM)) return null;
    if (el.closest && el.closest('.filter-bg-wrap,footer,.theme-keep,picture')) return null;
    var cs = getComputedStyle(el);
    if (cs.position !== 'fixed' || cs.display === 'none') return null;
    var m = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(cs.backgroundColor);
    if (!m) return null;
    var r = +m[1], g = +m[2], b = +m[3], a = +m[4];
    if (a < 0.15 || a > 0.98 || (r + g + b) / 3 > 90) return null;
    var box = el.getBoundingClientRect();
    if (box.width < innerWidth * 0.9 || box.height < innerHeight * 0.9) return null;
    return 'rgba(' + (255 - r) + ',' + (255 - g) + ',' + (255 - b) + ',' + a + ')';
  }
  function fixDim(el) {
    var c = darkSeeThrough(el);
    if (!c) return;
    el.setAttribute(DIM, el.style.getPropertyValue('background-color') || '');
    el.style.setProperty('background-color', c, 'important');
  }
  function undoDims() {
    var els = document.querySelectorAll('[' + DIM + ']');
    for (var i = 0; i < els.length; i++) {
      var was = els[i].getAttribute(DIM);
      els[i].style.removeProperty('background-color');
      if (was) els[i].style.setProperty('background-color', was);
      els[i].removeAttribute(DIM);
    }
  }
  var pending = [], queued = false, observer = null;
  function flush() {
    queued = false;
    if (root.getAttribute('data-theme') !== 'black') { pending = []; return; }
    var list = pending; pending = [];
    try {
      var c = document.querySelectorAll(CANDIDATES);
      for (var i = 0; i < c.length; i++) list.push(c[i]);
    } catch (e) {}
    for (var j = 0; j < list.length; j++) { try { fixDim(list[j]); } catch (e) {} }
  }
  function queue(el) {
    if (el && el.nodeType === 1) pending.push(el);
    if (!queued) { queued = true; (window.requestAnimationFrame || setTimeout)(flush); }
  }
  function watch(on) {
    if (on && !observer && window.MutationObserver) {
      observer = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          queue(muts[i].target);
          var add = muts[i].addedNodes;
          for (var k = 0; add && k < add.length; k++) queue(add[k]);
        }
      });
      var start = function () {
        if (!observer) return;
        observer.observe(document.body || root, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'open'] });
        queue(null);
      };
      if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
    } else if (!on && observer) {
      observer.disconnect(); observer = null; undoDims();
    }
  }

  function apply() {
    var choice = read();
    if (isBlack(choice)) root.setAttribute('data-theme', 'black');
    else root.removeAttribute('data-theme');
    watch(isBlack(choice));
    root.setAttribute('data-theme-choice', choice);
    try {
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', isBlack(choice) ? '#000000' : (meta.getAttribute('data-light') || meta.getAttribute('content')));
    } catch (e) {}
    try { window.dispatchEvent(new CustomEvent('aerva-theme', { detail: { choice: choice, black: isBlack(choice) } })); } catch (e) {}
  }

  try {
    var style = document.createElement('style');
    style.id = 'aervaThemeStyle';
    style.textContent = css;
    (document.head || root).appendChild(style);
  } catch (e) {}
  apply();

  // Another tab changed it, or the device switched dark mode on or off.
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(); });
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', apply);
    else if (mq.addListener) mq.addListener(apply);
  }

  window.AervaTheme = {
    get: read,
    isBlack: function () { return isBlack(read()); },
    set: function (choice) {
      if (CHOICES.indexOf(choice) < 0) choice = 'light';
      try { localStorage.setItem(KEY, choice); } catch (e) {}
      apply();
      return choice;
    },
    // A Light / Black / Same as my device picker, for any box on any page.
    mount: function (box) {
      if (!box) return;
      var labels = { light: 'Light', black: 'Black', device: 'Same as my device' };
      var name = 'aervaTheme' + Math.random().toString(36).slice(2, 8);
      box.innerHTML = '';
      var group = document.createElement('div');
      group.className = 'theme-picker';
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', 'Theme');
      CHOICES.forEach(function (c) {
        var lab = document.createElement('label');
        lab.className = 'theme-choice';
        var inp = document.createElement('input');
        inp.type = 'radio'; inp.name = name; inp.value = c;
        inp.checked = read() === c;
        inp.addEventListener('change', function () { if (inp.checked) window.AervaTheme.set(c); });
        lab.appendChild(inp);
        lab.appendChild(document.createTextNode(' ' + labels[c]));
        group.appendChild(lab);
      });
      box.appendChild(group);
      window.addEventListener('aerva-theme', function () {
        var cur = read();
        group.querySelectorAll('input').forEach(function (i) { i.checked = i.value === cur; });
      });
    }
  };
})();
