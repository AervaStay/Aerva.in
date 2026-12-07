// /aerva-places.js
// Address suggestions under a text box, from Google's newer Places API
// (owner, 7 Dec 2026). Google stopped offering the old
// places.Autocomplete widget to new projects; this uses
// AutocompleteSuggestion + Place.fetchFields instead, with the same look:
// a list under the box, then the chosen place handed to the page in the
// shape the old widget gave (geometry.location, formatted_address,
// address_components), so the page's own code is unchanged.
//
// If the newer API is not there (an older script, or it fails), the old
// widget is used, so the box never stops working.
//
//   AervaPlaces.attach(inputEl, function onPlace(place){ ... })
(function () {
  'use strict';
  var STYLE_ID = 'aerva-places-style';
  function addStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style'); s.id = STYLE_ID;
    s.textContent =
      '.ap-sugg{position:absolute;z-index:3000;background:#fff;border:1px solid #d9d2c7;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.12);margin-top:4px;overflow:hidden;font-size:14px;color:#1c1a17}' +
      '.ap-sugg button{display:block;width:100%;text-align:left;background:none;border:0;padding:10px 12px;font:inherit;color:inherit;cursor:pointer;border-bottom:1px solid #f0ebe3}' +
      '.ap-sugg button:hover,.ap-sugg button.is-on{background:#f6f1ea}' +
      '.ap-sugg b{font-weight:600}.ap-sugg small{display:block;opacity:.6;font-size:12.5px;margin-top:1px}' +
      '.ap-sugg .ap-by{font-size:11px;opacity:.55;text-align:right;padding:5px 10px}';
    document.head.appendChild(s);
  }
  function toLegacy(p) {
    var loc = p.location;
    return {
      geometry: { location: { lat: typeof loc.lat === 'function' ? loc.lat() : loc.lat, lng: typeof loc.lng === 'function' ? loc.lng() : loc.lng } },
      formatted_address: p.formattedAddress || '',
      address_components: (p.addressComponents || []).map(function (c) { return { long_name: c.longText || '', short_name: c.shortText || '', types: c.types || [] }; })
    };
  }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function attachNew(input, onPlace, P) {
    addStyle();
    var box = document.createElement('div'); box.className = 'ap-sugg'; box.hidden = true; box.setAttribute('role', 'listbox');
    document.body.appendChild(box);
    var token = new P.AutocompleteSessionToken();
    var timer = null, seq = 0, items = [], on = -1;
    input.setAttribute('autocomplete', 'off');
    function place() {
      var r = input.getBoundingClientRect();
      box.style.left = (r.left + window.scrollX) + 'px';
      box.style.top = (r.bottom + window.scrollY) + 'px';
      box.style.width = r.width + 'px';
    }
    function hide() { box.hidden = true; on = -1; }
    function draw() {
      if (!items.length) { hide(); return; }
      box.innerHTML = items.map(function (s, i) {
        var pr = s.placePrediction;
        var main = pr.mainText ? pr.mainText.text : pr.text.text;
        var sub = pr.secondaryText ? pr.secondaryText.text : '';
        return '<button type="button" role="option" data-i="' + i + '"' + (i === on ? ' class="is-on"' : '') + '><b>' + esc(main) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</button>';
      }).join('') + '<div class="ap-by">powered by Google</div>';
      place(); box.hidden = false;
    }
    async function pick(i) {
      var s = items[i]; if (!s) return;
      hide();
      try {
        var p = s.placePrediction.toPlace();
        await p.fetchFields({ fields: ['location', 'formattedAddress', 'addressComponents'] });
        token = new P.AutocompleteSessionToken();     // one session per pick
        input.value = p.formattedAddress || input.value;
        onPlace(toLegacy(p));
      } catch (e) { console.error('Place details could not be loaded', e); }
    }
    input.addEventListener('input', function () {
      clearTimeout(timer);
      var q = input.value.trim();
      if (q.length < 3) { items = []; hide(); return; }
      timer = setTimeout(async function () {
        var my = ++seq;
        try {
          var r = await P.AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: q, sessionToken: token, language: 'en' });
          if (my !== seq) return;
          items = (r.suggestions || []).filter(function (s) { return s.placePrediction; }).slice(0, 5);
          on = -1; draw();
        } catch (e) { console.error('Address suggestions failed', e); items = []; hide(); }
      }, 250);
    });
    input.addEventListener('keydown', function (e) {
      if (box.hidden) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); on = Math.min(items.length - 1, on + 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); on = Math.max(0, on - 1); draw(); }
      else if (e.key === 'Enter' && on >= 0) { e.preventDefault(); pick(on); }
      else if (e.key === 'Escape') hide();
    });
    box.addEventListener('mousedown', function (e) { e.preventDefault(); });   // keep focus in the box
    box.addEventListener('click', function (e) { var b = e.target.closest('button[data-i]'); if (b) pick(Number(b.dataset.i)); });
    input.addEventListener('blur', function () { setTimeout(hide, 150); });
    window.addEventListener('resize', function () { if (!box.hidden) place(); });
    document.addEventListener('scroll', function () { if (!box.hidden) place(); }, true);
  }

  function attachOld(input, onPlace) {
    var ac = new google.maps.places.Autocomplete(input, { fields: ['geometry', 'formatted_address', 'address_components'], types: ['geocode', 'establishment'] });
    ac.addListener('place_changed', function () { onPlace(ac.getPlace()); });
  }

  window.AervaPlaces = {
    attach: async function (input, onPlace) {
      if (!input || !window.google || !google.maps) return;
      var P = google.maps.places;
      if ((!P || !P.AutocompleteSuggestion) && google.maps.importLibrary) {
        try { P = await google.maps.importLibrary('places'); } catch (e) { P = google.maps.places; }
      }
      if (P && P.AutocompleteSuggestion && P.AutocompleteSessionToken) {
        try { attachNew(input, onPlace, P); return; } catch (e) { console.error('Newer Places API unavailable, using the old one', e); }
      }
      if (P && P.Autocomplete) attachOld(input, onPlace);
    }
  };
})();
