// /aerva-occasion-fx.js
// The occasion's effect in the home page's big photo — "Now showing" when it
// opens the page, else the photo band (#filterBgWrap) — and nowhere else. Owner, 23 Nov 2026: "Think of it like whatsapp theme or
// insta theme. I want to see some effects only where the wallpaper board
// is." The eleven looks were approved on the design canvas "Aerva occasion
// themes for the photo band" ("I like them all"), then: "give me options as
// well" — Admin → Occasions picks the effect, subtle or festive, and the
// greeting (or none) for each occasion.
//
// Reads window.AERVA_OCCASION, which index.html sets before anything paints
// (aerva-occasions.js + what Admin → Occasions saved, or a test from there).
//
// Kept light on purpose:
//  - everything is CSS animation on a few dozen small elements; no canvas,
//    no timers once drawn;
//  - fewer pieces on a phone, fewer again when "subtle";
//  - paused whenever the band is scrolled out of view;
//  - "reduce motion" on the phone or computer: the still decorations stay
//    (diyas, lanterns, garlands, the moon), nothing moves or falls;
//  - pointer-events: none, so nothing here can get in the way of a tap.
(function () {
  'use strict';

  var FX_ID = 'occasionFx';

  // A small seeded random, so each effect looks the same on every visit.
  function rng(seed) {
    var s = seed % 2147483647; if (s <= 0) s += 2147483646;
    return function () { s = s * 16807 % 2147483647; return (s - 1) / 2147483646; };
  }
  function between(r, a, b) { return a + (b - a) * r(); }
  function pick(r, list) { return list[Math.floor(r() * list.length)]; }
  function el(tag, style, html) {
    var e = document.createElement(tag);
    if (style) e.setAttribute('style', style);
    if (html) e.innerHTML = html;
    return e;
  }
  function px(n) { return Math.round(n) + 'px'; }
  function pct(n) { return (Math.round(n * 10) / 10) + '%'; }

  var KEYFRAMES =
    '@keyframes ofx-burst{0%{opacity:0;scale:0.2}15%{opacity:1}70%{opacity:0.8}100%{opacity:0;scale:1.25}}' +
    '@keyframes ofx-fall{0%{transform:translate(0,0) rotate(0)}100%{transform:translate(60px,var(--ofx-h)) rotate(540deg)}}' +
    '@keyframes ofx-snow{0%{transform:translate(0,0)}50%{transform:translate(25px,calc(var(--ofx-h) / 2))}100%{transform:translate(-10px,var(--ofx-h))}}' +
    '@keyframes ofx-petal{0%{transform:translate(0,0) rotate(0)}25%{transform:translate(20px,calc(var(--ofx-h) / 4)) rotate(120deg)}50%{transform:translate(-15px,calc(var(--ofx-h) / 2)) rotate(240deg)}100%{transform:translate(10px,var(--ofx-h)) rotate(480deg)}}' +
    '@keyframes ofx-rise{0%{transform:translateY(0) rotate(0);opacity:0}10%{opacity:0.85}100%{transform:translateY(calc(var(--ofx-h) * -1)) rotate(300deg);opacity:0}}' +
    '@keyframes ofx-spark{0%{transform:translateY(0);opacity:0}15%{opacity:1}100%{transform:translate(30px,calc(var(--ofx-h) * -0.9));opacity:0}}' +
    '@keyframes ofx-float{0%{transform:translateY(0);opacity:0}15%{opacity:1}100%{transform:translate(20px,calc(var(--ofx-h) * -1));opacity:0}}' +
    '@keyframes ofx-puff{0%{transform:translate(0,0) scale(0.6);opacity:0}15%{opacity:0.9}100%{transform:translate(var(--dx),calc(var(--ofx-h) * -0.7)) scale(1.6);opacity:0}}' +
    '@keyframes ofx-cloud{0%{transform:scale(0.9) translate(0,0)}100%{transform:scale(1.15) translate(40px,-30px)}}' +
    '@keyframes ofx-ribbon{0%{transform:rotate(-8deg) translateX(-60px)}100%{transform:rotate(-6deg) translateX(80px)}}' +
    '@keyframes ofx-sway{0%{transform:rotate(-3deg)}100%{transform:rotate(3deg)}}' +
    '@keyframes ofx-flicker{0%{transform:scale(0.92,1);opacity:0.85}100%{transform:scale(1.06,1.12);opacity:1}}' +
    '@keyframes ofx-twinkle{0%{opacity:0.2}100%{opacity:1}}' +
    '@keyframes ofx-glow{0%{filter:drop-shadow(0 0 10px rgba(244,223,166,0.5))}100%{filter:drop-shadow(0 0 26px rgba(244,223,166,0.95))}}' +
    '@keyframes ofx-spin{to{transform:rotate(360deg)}}' +
    '#' + FX_ID + '{position:absolute;inset:0;z-index:1;pointer-events:none;overflow:hidden;}' +
    '#' + FX_ID + '.ofx-paused *{animation-play-state:paused !important;}' +
    '#' + FX_ID + ' .ofx-big{position:absolute;}' +
    '@media (max-width:700px){#' + FX_ID + ' .ofx-big{opacity:0.45 !important;}}' +
    '@media (prefers-reduced-motion: reduce){#' + FX_ID + ' *{animation:none !important;}#' + FX_ID + ' .ofx-moving{display:none !important;}}' +
    '.occasion-greeting{display:inline-flex;align-items:center;gap:10px;margin-bottom:18px;padding:8px 16px;border-radius:999px;' +
      'background:rgba(17,14,11,0.55);border:1px solid var(--occasion-accent,#a9884f);color:#fdf8f2;font-size:12.5px;letter-spacing:0.14em;text-transform:uppercase;}' +
    '.occasion-greeting::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--occasion-accent,#a9884f);}';

  // How many pieces: the design was drawn for a 1280 px band.
  function count(n, ctx) {
    var k = Math.max(0.45, Math.min(1.2, ctx.width / 1280));
    if (ctx.subtle) k *= 0.45;
    return Math.max(4, Math.round(n * k));
  }

  // Falling or rising pieces: the shared engine for confetti, snow, petals,
  // sparks and lamps. style(r, i) gives each piece its look.
  function pieces(box, ctx, n, seed, anim, durA, durB, fromTop, look) {
    var r = rng(seed), m = count(n, ctx);
    for (var i = 0; i < m; i++) {
      var dur = between(r, durA, durB), delay = -between(r, 0, durB);
      var s = look(r, i);
      box.appendChild(el('span', 'position:absolute;left:' + pct(between(r, 0, 100)) + ';' +
        (fromTop ? 'top:-20px;' : 'bottom:-20px;') + s +
        'animation:' + anim + ' ' + dur.toFixed(1) + 's ' + (anim === 'ofx-rise' || anim === 'ofx-spark' || anim === 'ofx-float' ? 'ease-in' : 'linear') +
        ' ' + delay.toFixed(1) + 's infinite;')).className = 'ofx-moving';
    }
  }

  var EFFECTS = {
    newyear: function (box, ctx) {
      var spots = [[76, 20, '#f3d28a', 0], [90, 38, '#f6efe2', 1.1], [64, 12, '#e9b86a', 2.0], [84, 10, '#f6efe2', 2.8]];
      if (ctx.subtle) spots = spots.slice(0, 2);
      spots.forEach(function (sp) {
        var b = el('div', 'position:absolute;left:' + sp[0] + '%;top:' + sp[1] + '%;width:2px;height:2px;');
        b.className = 'ofx-moving';
        for (var k = 0; k < 12; k++) {
          b.appendChild(el('span', 'position:absolute;left:0;top:0;width:2px;height:46px;border-radius:2px;background:linear-gradient(' + sp[2] + ',transparent);' +
            'transform-origin:1px 0;transform:rotate(' + (k * 30) + 'deg);animation:ofx-burst 3.4s ease-out ' + sp[3] + 's infinite;'));
        }
        box.appendChild(b);
      });
      var cols = ['#e9c37a', '#f6efe2', '#d8a06a', '#c9a44f', '#f2dcc0'];
      pieces(box, ctx, 46, 1, 'ofx-fall', 5, 9, true, function (r) {
        var s = between(r, 5, 9);
        return 'width:' + px(s) + ';height:' + px(s * 0.45) + ';background:' + pick(r, cols) + ';border-radius:1px;opacity:0.9;';
      });
    },

    tricolour: function (box, ctx) {
      [['#ff9933', 12, 0], ['#ffffff', 19, 0.6], ['#138808', 26, 1.2]].forEach(function (rb) {
        var e = el('div', 'position:absolute;left:-15%;top:' + rb[1] + '%;width:130%;height:34px;border-radius:40px;' +
          'background:linear-gradient(90deg,transparent,' + rb[0] + ',transparent);opacity:' + (ctx.subtle ? 0.2 : 0.32) + ';filter:blur(6px);' +
          'transform:rotate(-8deg);animation:ofx-ribbon 7s ease-in-out ' + rb[2] + 's infinite alternate;');
        box.appendChild(e);
      });
      var c3 = ['#ff9933', '#ffffff', '#138808'];
      pieces(box, ctx, 30, 2, 'ofx-rise', 7, 12, false, function (r, i) {
        var s = between(r, 6, 11);
        return 'width:' + px(s) + ';height:' + px(s) + ';border-radius:60% 0 60% 0;background:' + c3[i % 3] + ';opacity:0.75;';
      });
      box.appendChild(el('div', 'position:absolute;left:0;right:0;bottom:0;height:4px;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));',
        '<span style="background:#ff9933"></span><span style="background:#ffffff"></span><span style="background:#138808"></span>'));
    },

    diwali: function (box, ctx) {
      box.appendChild(el('div', 'position:absolute;left:0;top:0;width:100%;height:160px;',
        '<svg width="100%" height="160" viewBox="0 0 1280 160" preserveAspectRatio="none" aria-hidden="true"><path d="M0 18 Q 160 70 320 22 T 640 22 T 960 22 T 1280 18" fill="none" stroke="rgba(240,201,138,0.55)" stroke-width="1.5"/></svg>'));
      var n = ctx.width < 700 ? 5 : 8;
      for (var i = 0; i < n; i++) {
        var drop = 40 + (i % 3) * 28;
        var d = el('div', 'position:absolute;left:' + pct(((i + 0.5) / n) * 100) + ';top:24px;display:flex;flex-direction:column;align-items:center;' +
          'transform-origin:top center;animation:ofx-sway ' + (4 + i % 3) + 's ease-in-out ' + (-i * 0.7).toFixed(1) + 's infinite alternate;',
          '<span style="width:1px;height:' + drop + 'px;background:rgba(240,201,138,0.5)"></span>' +
          '<span style="width:14px;height:22px;border-radius:50% 50% 50% 50% / 60% 60% 40% 40%;background:radial-gradient(circle at 50% 70%,#fff6c8,#ffbf3f 45%,#ff7a1a 80%);' +
            'box-shadow:0 0 22px 8px rgba(255,170,60,0.55);animation:ofx-flicker 1.' + (3 + i % 5) + 's ease-in-out infinite alternate"></span>' +
          '<span style="width:34px;height:14px;margin-top:-2px;border-radius:0 0 20px 20px;background:linear-gradient(#c8732c,#7a3a12)"></span>');
        box.appendChild(d);
      }
      pieces(box, ctx, 34, 3, 'ofx-spark', 6, 11, false, function (r) {
        var s = between(r, 3, 7);
        return 'width:' + px(s) + ';height:' + px(s) + ';border-radius:50%;background:#ffcf7a;box-shadow:0 0 10px 3px rgba(255,180,80,0.6);';
      });
    },

    holi: function (box, ctx) {
      [[-10, 50, '#ff4fa3', 40, 0], [76, -22, '#ffd23f', 40, 1.5], [80, 58, '#3fb6ff', 36, 3], [30, -30, '#5fd46a', 33, 4.5], [44, 66, '#b05cff', 30, 2.2]]
        .slice(0, ctx.subtle ? 3 : 5).forEach(function (c) {
          box.appendChild(el('span', 'position:absolute;left:' + c[0] + '%;top:' + c[1] + '%;width:' + c[3] + 'vw;height:' + c[3] + 'vw;max-width:560px;max-height:560px;border-radius:50%;' +
            'background:radial-gradient(circle,' + c[2] + ' 0%,transparent 65%);opacity:' + (ctx.subtle ? 0.3 : 0.45) + ';mix-blend-mode:screen;' +
            'animation:ofx-cloud 9s ease-in-out ' + c[4] + 's infinite alternate;'));
        });
      var r = rng(4), m = count(60, ctx), cols = ['#ff4fa3', '#ffd23f', '#3fb6ff', '#5fd46a', '#b05cff'];
      for (var i = 0; i < m; i++) {
        var left = i % 2 === 0, s = between(r, 4, 10);
        var e = el('span', 'position:absolute;left:' + pct(left ? between(r, 0, 14) : between(r, 86, 100)) + ';bottom:-10px;width:' + px(s) + ';height:' + px(s) + ';' +
          'border-radius:50%;background:' + pick(r, cols) + ';opacity:0.85;--dx:' + Math.round(between(r, 80, 380) * (left ? 1 : -1)) + 'px;' +
          'animation:ofx-puff ' + between(r, 3.5, 6).toFixed(1) + 's ease-out ' + (-between(r, 0, 6)).toFixed(1) + 's infinite;');
        e.className = 'ofx-moving';
        box.appendChild(e);
      }
    },

    eid: function (box, ctx) {
      var r = rng(5), m = count(70, ctx);
      for (var i = 0; i < m; i++) {
        var s = between(r, 1.5, 3.2);
        box.appendChild(el('span', 'position:absolute;left:' + pct(between(r, 0, 100)) + ';top:' + pct(between(r, 0, 55)) + ';width:' + s.toFixed(1) + 'px;height:' + s.toFixed(1) + 'px;' +
          'border-radius:50%;background:#fdf3d8;animation:ofx-twinkle ' + between(r, 2, 4.5).toFixed(1) + 's ease-in-out ' + (-between(r, 0, 4)).toFixed(1) + 's infinite alternate;'));
      }
      box.appendChild(el('div', 'position:absolute;right:12%;top:12%;width:110px;height:110px;border-radius:50%;box-shadow:22px 0 0 0 #f4dfa6;' +
        'filter:drop-shadow(0 0 18px rgba(244,223,166,0.7));transform:rotate(-25deg);animation:ofx-glow 5s ease-in-out infinite alternate;'));
      var lanterns = ctx.width < 700 ? [[58, 50, 0], [82, 90, 0.8]] : [[56, 60, 0], [66, 110, 0.8], [74, 40, 1.6], [93, 90, 0.4]];
      if (ctx.subtle) lanterns = lanterns.slice(0, 2);
      lanterns.forEach(function (l, i) {
        box.appendChild(el('div', 'position:absolute;left:' + l[0] + '%;top:0;display:flex;flex-direction:column;align-items:center;transform-origin:top center;' +
          'animation:ofx-sway 4.' + (i + 2) + 's ease-in-out ' + l[2] + 's infinite alternate;',
          '<span style="width:1px;height:' + l[1] + 'px;background:rgba(244,223,166,0.55)"></span>' +
          '<span style="width:10px;height:8px;background:#b88a3e;clip-path:polygon(50% 0,100% 100%,0 100%)"></span>' +
          '<span style="width:30px;height:42px;border:2px solid #c9a24f;border-radius:10px 10px 4px 4px;box-sizing:border-box;' +
            'background:radial-gradient(circle at 50% 60%,#ffe9a8,#f0a840 55%,rgba(120,60,10,0.6));box-shadow:0 0 26px 6px rgba(255,190,90,0.45)"></span>' +
          '<span style="width:18px;height:6px;background:#b88a3e;border-radius:0 0 6px 6px"></span>'));
      });
    },

    christmas: function (box, ctx) {
      var n = ctx.width < 700 ? 12 : 26, cols = ['#ff5b4f', '#ffd166', '#7bd389', '#6ec6ff'];
      box.appendChild(el('div', 'position:absolute;left:0;top:0;width:100%;height:80px;',
        '<svg width="100%" height="80" viewBox="0 0 1280 80" preserveAspectRatio="none" aria-hidden="true"><path d="M0 10 Q 213 60 426 14 T 852 14 T 1280 10" fill="none" stroke="rgba(30,40,30,0.9)" stroke-width="2"/></svg>'));
      for (var i = 0; i < n; i++) {
        var x = (i + 0.5) / n, y = 10 + 22 * Math.abs(Math.sin(x * 3 * Math.PI)), c = cols[i % 4];
        box.appendChild(el('span', 'position:absolute;left:' + pct(x * 100) + ';top:' + px(y) + ';width:9px;height:13px;border-radius:50%;background:' + c + ';' +
          'box-shadow:0 0 14px 4px ' + c + ';animation:ofx-twinkle 1.' + (2 + i % 7) + 's ease-in-out ' + (-(i % 5) * 0.3).toFixed(1) + 's infinite alternate;'));
      }
      pieces(box, ctx, 90, 6, 'ofx-snow', 7, 14, true, function (r) {
        var s = between(r, 2, 6);
        return 'width:' + s.toFixed(1) + 'px;height:' + s.toFixed(1) + 'px;border-radius:50%;background:#ffffff;opacity:' + between(r, 0.5, 0.95).toFixed(2) + ';';
      });
    },

    navratri: function (box, ctx) {
      var swags = ctx.width < 700 ? 4 : 8;
      for (var sw = 0; sw < swags; sw++) {
        var x0 = sw / swags;
        for (var k = 0; k < 9; k++) {
          var t = k / 8, c = k % 2 ? '#ff9f1c' : '#ffcf3f';
          box.appendChild(el('span', 'position:absolute;left:calc(' + pct((x0 + t / swags) * 100) + ' - 9px);top:' + px(6 + 48 * Math.sin(Math.PI * t)) + ';width:18px;height:18px;border-radius:50%;' +
            'background:radial-gradient(circle at 40% 35%,#ffe08a,' + c + ' 60%,#d9730d);box-shadow:0 2px 4px rgba(0,0,0,0.3);'));
        }
        box.appendChild(el('span', 'position:absolute;left:calc(' + pct((x0 + 0.5 / swags) * 100) + ' - 8px);top:62px;width:16px;height:30px;border-radius:0 100% 0 100%;background:#3f7d3a;' +
          'transform:rotate(45deg);animation:ofx-sway 3s ease-in-out ' + (-sw * 0.4).toFixed(1) + 's infinite alternate;'));
      }
      var petals = '';
      for (var a = 0; a < 360; a += 20) petals += '<ellipse cx="300" cy="150" rx="26" ry="120" fill="none" stroke="rgba(240,201,138,0.5)" stroke-width="1.2" transform="rotate(' + a + ' 300 300)"/>';
      var m = el('div', 'right:-6%;top:14%;width:min(600px,50vw);height:min(600px,50vw);opacity:' + (ctx.subtle ? 0.35 : 0.55) + ';animation:ofx-spin 60s linear infinite;',
        '<svg width="100%" height="100%" viewBox="0 0 600 600" aria-hidden="true">' + petals +
        '<circle cx="300" cy="300" r="60" fill="none" stroke="rgba(240,201,138,0.6)" stroke-width="1.2"/><circle cx="300" cy="300" r="250" fill="none" stroke="rgba(240,201,138,0.35)" stroke-width="1"/></svg>');
      m.className = 'ofx-big';
      box.appendChild(m);
    },

    ganesh: function (box, ctx) {
      var cols = ['#ff9f1c', '#ffb627', '#ff7b00', '#e85d04', '#ffd166'];
      pieces(box, ctx, 70, 8, 'ofx-petal', 6, 11, true, function (r) {
        var s = between(r, 8, 14);
        return 'width:' + px(s) + ';height:' + px(s * 0.7) + ';border-radius:70% 30% 70% 30%;background:' + pick(r, cols) + ';opacity:0.9;';
      });
      [0, 1].forEach(function (side) {
        for (var k = 0; k < 12; k++) {
          var t = k / 11, x = t * 260, y = 260 * t * t;
          box.appendChild(el('span', 'position:absolute;' + (side ? 'right' : 'left') + ':' + px(x) + ';top:' + px(y) + ';width:20px;height:20px;border-radius:50%;' +
            'background:radial-gradient(circle at 40% 35%,#ffe08a,' + (k % 2 ? '#ff9f1c' : '#e85d04') + ' 65%);'));
        }
      });
    },

    harvest: function (box, ctx) {
      var rings = '', defs = [[210, 24, '#ffcf3f'], [165, 20, '#ff7b00'], [120, 16, '#e6394f'], [78, 12, '#f4f1de'], [40, 8, '#ffb627']];
      defs.forEach(function (d) {
        for (var k = 0; k < d[1]; k++) {
          rings += '<ellipse cx="250" cy="' + (250 - d[0] + 18) + '" rx="12" ry="24" fill="' + d[2] + '" transform="rotate(' + (360 * k / d[1]).toFixed(1) + ' 250 250)" opacity="0.9"/>';
        }
      });
      var p = el('div', 'right:-4%;bottom:-12%;width:min(500px,42vw);height:min(500px,42vw);opacity:' + (ctx.subtle ? 0.6 : 1) + ';animation:ofx-spin 90s linear infinite;',
        '<svg width="100%" height="100%" viewBox="0 0 500 500" aria-hidden="true">' + rings + '<circle cx="250" cy="250" r="16" fill="#3f7d3a"/></svg>');
      p.className = 'ofx-big';
      box.appendChild(p);
      var cols = ['#ffcf3f', '#ff7b00', '#e6394f', '#f4f1de'];
      pieces(box, ctx, 36, 9, 'ofx-petal', 8, 13, true, function (r) {
        var s = between(r, 7, 12);
        return 'width:' + px(s) + ';height:' + px(s * 0.6) + ';border-radius:50%;background:' + pick(r, cols) + ';opacity:0.85;';
      });
    },

    charkha: function (box, ctx) {
      var spokes = '';
      for (var a = 0; a < 360; a += 30) {
        spokes += '<line x1="200" y1="200" x2="' + (200 + 150 * Math.cos(a * Math.PI / 180)).toFixed(1) + '" y2="' + (200 + 150 * Math.sin(a * Math.PI / 180)).toFixed(1) + '" stroke="rgba(253,248,242,0.45)" stroke-width="1.2"/>';
      }
      var w = el('div', 'right:6%;top:18%;width:min(400px,40vw);height:min(400px,40vw);opacity:' + (ctx.subtle ? 0.35 : 0.6) + ';animation:ofx-spin 80s linear infinite;',
        '<svg width="100%" height="100%" viewBox="0 0 400 400" aria-hidden="true"><circle cx="200" cy="200" r="150" fill="none" stroke="rgba(253,248,242,0.5)" stroke-width="1.5"/>' +
        '<circle cx="200" cy="200" r="20" fill="none" stroke="rgba(253,248,242,0.5)" stroke-width="1.5"/>' + spokes + '</svg>');
      w.className = 'ofx-big';
      box.appendChild(w);
    },

    lamps: function (box, ctx) {
      pieces(box, ctx, 26, 11, 'ofx-float', 10, 16, false, function (r) {
        var s = between(r, 10, 22);
        return 'width:' + px(s) + ';height:' + px(s) + ';border-radius:50%;background:radial-gradient(circle,#fff2c4 0%,#ffbf5a 45%,rgba(255,150,40,0) 70%);';
      });
      box.appendChild(el('span', 'position:absolute;left:0;right:0;bottom:0;height:200px;background:linear-gradient(transparent,rgba(255,170,70,0.18));'));
    }
  };

  // Where the big photo is: "Now showing" when it opens the page (the
  // combined home page, 23 Nov 2026), else the photo band.
  function target() {
    var sp = document.getElementById('spotlight');
    if (sp && !sp.hidden) return sp;
    var band = document.getElementById('filterBgWrap');
    return band && !band.classList.contains('is-compact') ? band : null;
  }

  function greetingChip(wrap, text) {
    var old = document.getElementById('occasionGreeting');
    if (old) old.remove();
    if (!text || !wrap) return;
    var chip = el('div');
    chip.id = 'occasionGreeting';
    chip.className = 'occasion-greeting';
    chip.textContent = text;
    var inner = wrap.querySelector('.wrap');
    if (inner) inner.insertBefore(chip, inner.firstChild);
  }

  function draw(occ) {
    var old = document.getElementById(FX_ID);
    if (old) old.remove();
    var oldChip = document.getElementById('occasionGreeting');
    if (oldChip) oldChip.remove();
    var wrap = target();
    if (!wrap) return;
    if (!document.getElementById('ofxStyle')) {
      var st = el('style'); st.id = 'ofxStyle'; st.textContent = KEYFRAMES;
      document.head.appendChild(st);
    }
    greetingChip(wrap, occ && occ.greeting);
    if (!occ || !occ.effect || occ.effect === 'none' || !EFFECTS[occ.effect]) return;
    var box = el('div');
    box.id = FX_ID;
    box.setAttribute('aria-hidden', 'true');
    box.setAttribute('data-effect', occ.effect);
    var ctx = { width: wrap.clientWidth || window.innerWidth, subtle: occ.strength === 'subtle' };
    box.style.setProperty('--ofx-h', (wrap.clientHeight || 700) + 40 + 'px');
    try { EFFECTS[occ.effect](box, ctx); } catch (e) { return; }
    // Above the darkening layer, below the words and the search box.
    var overlay = wrap.querySelector('.filter-bg-overlay, .sp-shade');
    if (overlay) box.style.zIndex = getComputedStyle(overlay).zIndex || '1';
    if (overlay && overlay.nextSibling) wrap.insertBefore(box, overlay.nextSibling);
    else wrap.appendChild(box);
    // Paused while the band is out of view: nothing animates unseen.
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (es) {
        es.forEach(function (en) { box.classList.toggle('ofx-paused', !en.isIntersecting); });
      }).observe(wrap);
    }
  }

  window.AervaOccasionFx = { draw: draw, effects: Object.keys(EFFECTS) };

  function start() { try { draw(window.AERVA_OCCASION || null); } catch (e) { /* an ordinary day, then */ } }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
