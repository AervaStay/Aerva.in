// aerva-special.js — the host's optional listing extras, one editor shared
// by the list-property form (index.html / aerva.js) and Manage listing
// (manage-listing.html):
//   - "What's special about this place?" — up to 5 short highlights and an
//     optional "The story of this place" paragraph;
//   - "Recommended by your host" — up to 10 places or tips, each with a kind,
//     name, note, optional distance/time and optional link;
//   - "Aerva experiences for your guests" — up to 6 live Aerva experiences
//     (any host), shown to guests only while they book this stay.
// The server (api/_listing-special.js) applies the same limits, removes
// contact details and checks every link; this editor only helps the host
// stay inside them.
//
//   const ed = AervaSpecial.mountEditor(el, { getCity: () => 'Pune', selfId: 12 });
//   ed.set({ special_highlights, special_story, host_recommendations, suggested_experience_ids });
//   ed.get() → { specialHighlights, specialStory, hostRecommendations, suggestedExperienceIds }
(function(){
  'use strict';
  var LIMITS = { highlights: 5, highlightLen: 120, storyLen: 600, recs: 10, recName: 80, recNote: 200, recDistance: 40, recLink: 300, experiences: 6 };
  var KINDS = [
    ['things_to_do', 'Things to do'], ['food_drink', 'Food & drink'], ['experience', 'Experience'],
    ['shopping', 'Shopping'], ['getting_around', 'Getting around'], ['other', 'Other']
  ];
  function esc(t){
    return String(t == null ? '' : t).replace(/[&<>"']/g, function(c){ return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function api(){ return window.AERVA_API || 'https://aerva-in.vercel.app'; }
  function money(n){ return n == null ? '' : '₹' + Math.round(Number(n)).toLocaleString('en-IN'); }
  function expMeta(e){
    var bits = [];
    if(e.city) bits.push(e.city);
    if(e.price != null) bits.push(money(e.price) + (e.priceUnit === 'per_person' ? ' per person' : ''));
    return bits.join(' · ');
  }

  var CSS = '' +
    '.asp{margin:6px 0 22px;}' +
    '.asp-block{border:1px solid #e6dccb; border-radius:12px; padding:16px 16px 14px; margin:0 0 14px; background:#fffdf9;}' +
    '.asp-head{display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin:0 0 4px;}' +
    '.asp-title{font-family:"Bodoni Moda", Georgia, serif; font-size:19px; font-weight:500; margin:0; color:#1c1a17;}' +
    '.asp-badge{font-size:10.5px; letter-spacing:0.08em; text-transform:uppercase; color:#2f5c2a; background:#eef6ef; border:1px solid #cfe3d1; border-radius:999px; padding:2px 8px;}' +
    '.asp-opt{font-size:10.5px; letter-spacing:0.08em; text-transform:uppercase; color:#7b7262; border:1px solid #e6dccb; border-radius:999px; padding:2px 8px;}' +
    '.asp-help{font-size:13px; line-height:1.5; color:#5d5548; margin:0 0 12px;}' +
    '.asp-row{display:flex; gap:8px; align-items:center; margin:0 0 8px;}' +
    '.asp-row input, .asp-block textarea, .asp-block select, .asp-rec input{font-family:"Jost", sans-serif; font-size:15px; color:#1c1a17; background:#fff; border:1px solid #ddd0bc; border-radius:8px; padding:9px 10px; width:100%; box-sizing:border-box; min-width:0;}' +
    '.asp-row input:focus, .asp-block textarea:focus, .asp-block select:focus, .asp-rec input:focus{outline:none; border-color:#8a6c39;}' +
    '.asp-mark{flex:none; color:#8a6c39; font-size:15px; width:14px; text-align:center;}' +
    '.asp-x{flex:none; width:34px; height:34px; border:1px solid #e6dccb; background:#fff; border-radius:8px; color:#7b7262; font-size:18px; line-height:1; cursor:pointer;}' +
    '.asp-x:hover{border-color:#a3402f; color:#a3402f;}' +
    '.asp-add{border:1px dashed #c9b894; background:transparent; color:#6d5427; border-radius:8px; padding:8px 12px; font-size:13px; cursor:pointer;}' +
    '.asp-add[disabled]{opacity:0.45; cursor:default;}' +
    '.asp-count{font-size:11.5px; color:#7b7262; text-align:right; margin:2px 0 0;}' +
    '.asp-count.is-over{color:#a3402f;}' +
    '.asp-label{display:block; font-size:11px; letter-spacing:0.1em; text-transform:uppercase; color:#5d5548; margin:12px 0 6px;}' +
    '.asp-rec{border:1px solid #eee4d4; border-radius:10px; padding:10px; margin:0 0 10px; background:#fff;}' +
    '.asp-rec-grid{display:grid; grid-template-columns:minmax(0,1fr) minmax(0,2fr) 34px; gap:8px; align-items:start;}' +
    '.asp-rec-grid2{display:grid; grid-template-columns:minmax(0,1fr) minmax(0,2fr); gap:8px; margin-top:8px;}' +
    '.asp-exp-list{display:grid; gap:8px; margin:8px 0 0;}' +
    '.asp-exp{display:flex; gap:10px; align-items:center; border:1px solid #eee4d4; border-radius:10px; padding:8px; background:#fff;}' +
    '.asp-exp img, .asp-exp .asp-noimg{flex:none; width:56px; height:56px; object-fit:cover; border-radius:8px; background:#efe7da;}' +
    '.asp-exp-text{flex:1; min-width:0;}' +
    '.asp-exp-name{font-size:14px; font-weight:500; color:#1c1a17; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;}' +
    '.asp-exp-meta{font-size:12.5px; color:#7b7262;}' +
    '.asp-exp button{flex:none;}' +
    '.asp-pick{border:1px solid #c9b894; background:#fff; color:#6d5427; border-radius:8px; padding:7px 12px; font-size:13px; cursor:pointer;}' +
    '.asp-pick[disabled]{opacity:0.5; cursor:default;}' +
    '.asp-results{max-height:320px; overflow:auto; margin-top:8px;}' +
    '.asp-msg{font-size:12.5px; color:#7b7262; margin:6px 0 0;}' +
    '@media (max-width:560px){.asp-rec-grid{grid-template-columns:minmax(0,1fr) 34px;} .asp-rec-grid .asp-rec-name{grid-column:1 / 2;} .asp-rec-grid .asp-rec-kind{grid-column:1 / 3;} .asp-rec-grid2{grid-template-columns:1fr;} .asp-block{padding:14px 12px;}}';
  function injectCss(){
    if(document.getElementById('aervaSpecialCss')) return;
    var st = document.createElement('style');
    st.id = 'aervaSpecialCss';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function mountEditor(root, opts){
    opts = opts || {};
    injectCss();
    var state = { highlights: [''], story: '', recs: [], exps: [] };   // exps: [{ id, name, city, price, priceUnit, photo }]
    root.classList.add('asp');
    root.innerHTML =
      '<div class="asp-block" data-asp="special">' +
        '<div class="asp-head"><h3 class="asp-title">What’s special about this place?</h3><span class="asp-badge">Recommended</span></div>' +
        '<p class="asp-help">A few short lines guests see near the top of your listing — the view, the history of the house, a home-cooked breakfast, a private waterfall trail, your own local tips. Up to ' + LIMITS.highlights + ', one idea each.</p>' +
        '<div data-asp-highlights></div>' +
        '<button type="button" class="asp-add" data-asp-add-highlight>+ Add a highlight</button>' +
        '<label class="asp-label" for="' + (opts.idPrefix || 'asp') + 'Story">The story of this place <span style="text-transform:none; letter-spacing:0; opacity:0.7;">(optional)</span></label>' +
        '<textarea id="' + (opts.idPrefix || 'asp') + 'Story" rows="4" maxlength="' + LIMITS.storyLen + '" placeholder="How the house came to be, who built it, what a slow morning here feels like…" data-asp-story></textarea>' +
        '<p class="asp-count" data-asp-story-count></p>' +
      '</div>' +
      '<div class="asp-block" data-asp="recs">' +
        '<div class="asp-head"><h3 class="asp-title">Recommended by your host</h3><span class="asp-opt">Optional</span></div>' +
        '<p class="asp-help">Places you love near the property: a café, a walk, a market, the best way to get around. Up to ' + LIMITS.recs + '. A link is optional and opens for guests only after a third-party notice. Please leave out phone numbers and emails — they are removed.</p>' +
        '<div data-asp-recs></div>' +
        '<button type="button" class="asp-add" data-asp-add-rec>+ Add a recommendation</button>' +
      '</div>' +
      '<div class="asp-block" data-asp="exps">' +
        '<div class="asp-head"><h3 class="asp-title">Aerva experiences for your guests</h3><span class="asp-opt">Optional</span></div>' +
        '<p class="asp-help">Suggest up to ' + LIMITS.experiences + ' experiences on Aerva, from any host. Guests see them while booking your stay and after they book. Experiences in your city are listed first.</p>' +
        '<div class="asp-exp-list" data-asp-exp-chosen></div>' +
        '<div class="asp-row" style="margin-top:10px;"><input type="search" placeholder="Search experiences by name or city" data-asp-exp-q aria-label="Search Aerva experiences"><button type="button" class="asp-pick" data-asp-exp-search>Search</button></div>' +
        '<div class="asp-results" data-asp-exp-results></div>' +
      '</div>';

    var hlBox = root.querySelector('[data-asp-highlights]');
    var addHl = root.querySelector('[data-asp-add-highlight]');
    var storyEl = root.querySelector('[data-asp-story]');
    var storyCount = root.querySelector('[data-asp-story-count]');
    var recBox = root.querySelector('[data-asp-recs]');
    var addRec = root.querySelector('[data-asp-add-rec]');
    var chosenBox = root.querySelector('[data-asp-exp-chosen]');
    var resultsBox = root.querySelector('[data-asp-exp-results]');
    var qEl = root.querySelector('[data-asp-exp-q]');

    function renderHighlights(){
      if(!state.highlights.length) state.highlights = [''];
      hlBox.innerHTML = state.highlights.map(function(t, i){
        return '<div class="asp-row"><span class="asp-mark" aria-hidden="true">✦</span>' +
          '<input type="text" maxlength="' + LIMITS.highlightLen + '" value="' + esc(t) + '" data-hl="' + i + '" placeholder="' + esc(['e.g. Sunrise over the valley from every bedroom', 'e.g. A 120-year-old Goan home, restored by hand', 'e.g. Breakfast cooked by Asha with garden produce', 'e.g. A private trail down to the waterfall', 'e.g. Ask us for the best thali in town'][i] || '') + '" aria-label="Highlight ' + (i + 1) + '">' +
          '<button type="button" class="asp-x" data-hl-x="' + i + '" aria-label="Remove highlight ' + (i + 1) + '">×</button></div>';
      }).join('');
      addHl.disabled = state.highlights.length >= LIMITS.highlights;
      addHl.textContent = addHl.disabled ? 'Up to ' + LIMITS.highlights + ' highlights' : '+ Add a highlight';
    }
    function renderStoryCount(){
      var n = storyEl.value.length;
      storyCount.textContent = n + ' / ' + LIMITS.storyLen;
      storyCount.classList.toggle('is-over', n > LIMITS.storyLen);
    }
    function kindOptions(sel){
      return KINDS.map(function(k){ return '<option value="' + k[0] + '"' + (k[0] === sel ? ' selected' : '') + '>' + esc(k[1]) + '</option>'; }).join('');
    }
    function renderRecs(){
      recBox.innerHTML = state.recs.map(function(r, i){
        return '<div class="asp-rec" data-rec="' + i + '">' +
          '<div class="asp-rec-grid">' +
            '<select class="asp-rec-kind" data-rf="kind" aria-label="Kind">' + kindOptions(r.kind || 'things_to_do') + '</select>' +
            '<input class="asp-rec-name" type="text" maxlength="' + LIMITS.recName + '" placeholder="Name, e.g. Kayaking at Sal river" value="' + esc(r.name) + '" data-rf="name" aria-label="Name">' +
            '<button type="button" class="asp-x" data-rec-x="' + i + '" aria-label="Remove recommendation ' + (i + 1) + '">×</button>' +
          '</div>' +
          '<input type="text" style="margin-top:8px;" maxlength="' + LIMITS.recNote + '" placeholder="A short note, e.g. Go at 7 am before it gets busy" value="' + esc(r.note) + '" data-rf="note" aria-label="Note">' +
          '<div class="asp-rec-grid2">' +
            '<input type="text" maxlength="' + LIMITS.recDistance + '" placeholder="Distance or time, e.g. 10 min walk" value="' + esc(r.distance) + '" data-rf="distance" aria-label="Distance or time (optional)">' +
            '<input type="url" inputmode="url" maxlength="' + LIMITS.recLink + '" placeholder="Link (optional), https://…" value="' + esc(r.link) + '" data-rf="link" aria-label="Link (optional)">' +
          '</div>' +
        '</div>';
      }).join('');
      addRec.disabled = state.recs.length >= LIMITS.recs;
      addRec.textContent = addRec.disabled ? 'Up to ' + LIMITS.recs + ' recommendations' : '+ Add a recommendation';
    }
    function expCard(e, action){
      return '<div class="asp-exp">' +
        (e.photo ? '<img src="' + esc(e.photo) + '" alt="" loading="lazy">' : '<span class="asp-noimg" aria-hidden="true"></span>') +
        '<div class="asp-exp-text"><div class="asp-exp-name">' + esc(e.name) + '</div><div class="asp-exp-meta">' + esc(expMeta(e)) + '</div></div>' + action + '</div>';
    }
    function renderChosen(){
      chosenBox.innerHTML = state.exps.length
        ? state.exps.map(function(e){ return expCard(e, '<button type="button" class="asp-x" data-exp-x="' + Number(e.id) + '" aria-label="Remove ' + esc(e.name) + '">×</button>'); }).join('')
        : '';
      renderResults(lastResults);
    }
    var lastResults = null;
    function renderResults(list){
      lastResults = list;
      if(list == null){ resultsBox.innerHTML = ''; return; }
      if(!list.length){ resultsBox.innerHTML = '<p class="asp-msg">No live experiences match that yet.</p>'; return; }
      var full = state.exps.length >= LIMITS.experiences;
      var city = String((opts.getCity && opts.getCity()) || '').trim().toLowerCase();
      var seenOther = false, html = '';
      list.forEach(function(e, i){
        if(city && !e.sameCity && !seenOther && i > 0){ html += '<p class="asp-msg" style="margin:10px 0 4px;">Elsewhere on Aerva</p>'; }
        if(!e.sameCity) seenOther = true;
        var picked = state.exps.some(function(x){ return Number(x.id) === Number(e.id); });
        var self = opts.selfId && Number(opts.selfId) === Number(e.id);
        html += expCard(e, '<button type="button" class="asp-pick" data-exp-add="' + Number(e.id) + '"' + (picked || full || self ? ' disabled' : '') + '>' + (picked ? 'Added' : 'Add') + '</button>');
      });
      if(full) html = '<p class="asp-msg">You have chosen ' + LIMITS.experiences + '. Remove one to add another.</p>' + html;
      resultsBox.innerHTML = '<div class="asp-exp-list">' + html + '</div>';
    }
    var searchSeq = 0;
    function search(){
      var seq = ++searchSeq;
      resultsBox.innerHTML = '<p class="asp-msg">Looking…</p>';
      var q = new URLSearchParams({ experiencePick: '1', q: qEl.value.trim(), city: String((opts.getCity && opts.getCity()) || '') });
      fetch(api() + '/api/get-listings?' + q.toString()).then(function(r){ return r.json(); }).then(function(d){
        if(seq !== searchSeq) return;
        renderResults(Array.isArray(d.experiences) ? d.experiences : []);
      }).catch(function(){ if(seq === searchSeq) resultsBox.innerHTML = '<p class="asp-msg">Experiences could not be loaded just now.</p>'; });
    }

    root.addEventListener('input', function(e){
      var t = e.target;
      if(t.dataset.hl !== undefined){ state.highlights[Number(t.dataset.hl)] = t.value; return; }
      if(t === storyEl){ state.story = t.value; renderStoryCount(); return; }
      var rec = t.closest('[data-rec]');
      if(rec && t.dataset.rf){ state.recs[Number(rec.dataset.rec)][t.dataset.rf] = t.value; }
    });
    root.addEventListener('change', function(e){
      var t = e.target, rec = t.closest('[data-rec]');
      if(rec && t.dataset.rf){ state.recs[Number(rec.dataset.rec)][t.dataset.rf] = t.value; }
    });
    root.addEventListener('keydown', function(e){
      if(e.target === qEl && e.key === 'Enter'){ e.preventDefault(); search(); }
    });
    root.addEventListener('click', function(e){
      var b = e.target.closest('button');
      if(!b || !root.contains(b)) return;
      if(b.hasAttribute('data-asp-add-highlight')){
        if(state.highlights.length < LIMITS.highlights){ state.highlights.push(''); renderHighlights(); var ins = hlBox.querySelectorAll('input'); ins[ins.length - 1].focus(); }
      } else if(b.dataset.hlX !== undefined){
        state.highlights.splice(Number(b.dataset.hlX), 1); renderHighlights();
      } else if(b.hasAttribute('data-asp-add-rec')){
        if(state.recs.length < LIMITS.recs){ state.recs.push({ kind: 'things_to_do', name: '', note: '', distance: '', link: '' }); renderRecs(); var r = recBox.querySelectorAll('.asp-rec-name'); r[r.length - 1].focus(); }
      } else if(b.dataset.recX !== undefined){
        state.recs.splice(Number(b.dataset.recX), 1); renderRecs();
      } else if(b.hasAttribute('data-asp-exp-search')){
        search();
      } else if(b.dataset.expAdd !== undefined){
        var id = Number(b.dataset.expAdd);
        var found = (lastResults || []).find(function(x){ return Number(x.id) === id; });
        if(found && state.exps.length < LIMITS.experiences && !state.exps.some(function(x){ return Number(x.id) === id; })){ state.exps.push(found); renderChosen(); }
      } else if(b.dataset.expX !== undefined){
        var rid = Number(b.dataset.expX);
        state.exps = state.exps.filter(function(x){ return Number(x.id) !== rid; }); renderChosen();
      }
    });

    function set(data){
      data = data || {};
      var hl = Array.isArray(data.special_highlights) ? data.special_highlights.map(String) : [];
      state.highlights = hl.length ? hl.slice(0, LIMITS.highlights) : [''];
      state.story = data.special_story || '';
      storyEl.value = state.story;
      state.recs = (Array.isArray(data.host_recommendations) ? data.host_recommendations : []).slice(0, LIMITS.recs).map(function(r){
        return { kind: r.kind || 'other', name: r.name || '', note: r.note || '', distance: r.distance || '', link: r.link || '' };
      });
      var ids = (Array.isArray(data.suggested_experience_ids) ? data.suggested_experience_ids : []).map(Number).filter(Boolean).slice(0, LIMITS.experiences);
      state.exps = ids.map(function(id){ return { id: id, name: 'Experience #' + id, city: '', price: null, photo: null }; });
      renderHighlights(); renderStoryCount(); renderRecs(); renderChosen();
      if(ids.length){
        fetch(api() + '/api/get-listings?experiencePick=1&ids=' + ids.join(',')).then(function(r){ return r.json(); }).then(function(d){
          var byId = {}; (d.experiences || []).forEach(function(e){ byId[e.id] = e; });
          // Ones no longer live are left out here too (the server drops them on save).
          state.exps = ids.map(function(id){ return byId[id]; }).filter(Boolean);
          renderChosen();
        }).catch(function(){});
      }
    }
    function get(){
      return {
        specialHighlights: state.highlights.map(function(t){ return String(t || '').trim(); }).filter(Boolean),
        specialStory: String(state.story || '').trim(),
        hostRecommendations: state.recs.filter(function(r){ return (r.name || r.note || r.distance || r.link); }).map(function(r){
          return { kind: r.kind, name: String(r.name || '').trim(), note: String(r.note || '').trim(), distance: String(r.distance || '').trim(), link: String(r.link || '').trim() };
        }),
        suggestedExperienceIds: state.exps.map(function(e){ return Number(e.id); })
      };
    }
    // A short check before saving, so the host hears about a problem here
    // rather than from the server. → '' or the message.
    function problem(){
      var g = get();
      for(var i = 0; i < g.hostRecommendations.length; i++){
        var r = g.hostRecommendations[i];
        if(!r.name) return 'Recommendation ' + (i + 1) + ' needs a name.';
        if(r.link && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(r.link)) return 'The link for “' + r.name + '” must be a full web address starting with https://';
      }
      if(g.specialStory.length > LIMITS.storyLen) return 'The story of this place can be up to ' + LIMITS.storyLen + ' characters.';
      return '';
    }
    set({});
    return { get: get, set: set, problem: problem, reset: function(){ set({}); qEl.value = ''; renderResults(null); } };
  }

  window.AervaSpecial = { mountEditor: mountEditor, LIMITS: LIMITS, KINDS: KINDS };
})();
