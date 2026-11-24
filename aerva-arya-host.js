// /aerva-arya-host.js — Arya, Aerva's guide, on the host pages (owner,
// 25 Nov 2026: "in the offers … provide some guidance how to add
// promotion. Arya can help here as well" and "introduce Arya in Earnings").
// Plain script, no build step: window.AervaAryaHost.
(function(){
  const SVG = `<svg class="tara" width="54" height="64" viewBox="0 0 100 120" aria-hidden="true" data-outfit="kurta"><g class="guide-flag"><path d="M86 52v44" stroke="#5a3a1d" stroke-width="2.2" stroke-linecap="round"/><path d="M86 52l12 4.5-12 5z" fill="#f6c453"/></g><path d="M42 104v10M58 104v10" stroke="#f4ebe3" stroke-width="7.5" stroke-linecap="round"/><ellipse cx="41" cy="117" rx="6" ry="3.4" fill="#c89462"/><ellipse cx="59" cy="117" rx="6" ry="3.4" fill="#c89462"/><path d="M30 106l3-24c1-6 8-10 17-10s16 4 17 10l3 24z" fill="#e86a92"/><path d="M50 74v14" stroke="#f6c453" stroke-width="1.6"/><path d="M33 80q17 14 34 0" stroke="#f6c453" stroke-width="3.2" fill="none"/><path d="M32 82L26 100" stroke="#e86a92" stroke-width="7" stroke-linecap="round"/><circle cx="26" cy="100" r="3.6" fill="#b9825e"/><path d="M68 82L84 74" stroke="#e86a92" stroke-width="7" stroke-linecap="round"/><circle cx="84" cy="74" r="3.6" fill="#b9825e"/><defs><radialGradient id="kst3" cx="45%" cy="38%" r="65%"><stop offset="0" stop-color="#cf9a74"/><stop offset="1" stop-color="#b9825e"/></radialGradient>
    <linearGradient id="kht3" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a271c"/><stop offset="1" stop-color="#22160f"/></linearGradient></defs>
    <g class="kid-head">
    <g class="kid-knot"><ellipse cx="52" cy="14" rx="7" ry="6.5" fill="url(#kht3)"/><path d="M52 8c-1-5 2-8 5-8M50 9c-3-4-2-7 0-8M55 10c3-3 6-3 8-1" stroke="#22160f" stroke-width="1.6" fill="none" stroke-linecap="round"/>
    <circle cx="52" cy="19.5" r="1.8" fill="#f2b8c6"/></g>
    <path d="M24 44c-2-18 10-28 26-28s28 10 26 28c-1 6-3 10-5 13l-3-9H32l-3 9c-3-3-5-7-5-13z" fill="url(#kht3)"/>
    <path d="M27 55c-4 2-5 6-2 9M73 55c4 2 5 6 2 9" stroke="#22160f" stroke-width="2.4" fill="none" stroke-linecap="round"/>
    <ellipse cx="25.5" cy="50" rx="4" ry="5" fill="#a06e4c"/><ellipse cx="74.5" cy="50" rx="4" ry="5" fill="#a06e4c"/>
    <circle cx="25.5" cy="54" r="1.4" fill="#e8c35a"/><circle cx="74.5" cy="54" r="1.4" fill="#e8c35a"/>
    <ellipse cx="50" cy="49" rx="24" ry="23" fill="url(#kst3)"/>
    <path d="M27 43c1-14 10-22 23-22 12 0 21 7 23 19-4-6-9-9-15-9 1 3 1 5-1 7-2-4-6-5-10-5 0 3-1 5-4 7-1-3-4-5-7-4-3 2-6 4-9 7z" fill="url(#kht3)"/>
    <path d="M37 31c-3 4-3 9-1 13M44 30c-2 4-1 8 1 11M31 38c-2 3-2 6-1 9" stroke="#22160f" stroke-width="1.7" fill="none" stroke-linecap="round"/>
    <g class="kid-eyes"><ellipse cx="41" cy="51.5" rx="4.6" ry="5.4" fill="#2a1a12"/><ellipse cx="59" cy="51.5" rx="4.6" ry="5.4" fill="#2a1a12"/>
    <circle cx="42.6" cy="49.5" r="1.7" fill="#fff"/><circle cx="60.6" cy="49.5" r="1.7" fill="#fff"/><circle cx="40" cy="53.5" r=".8" fill="#fff" opacity=".7"/><circle cx="58" cy="53.5" r=".8" fill="#fff" opacity=".7"/></g>
    <path d="M36 45.5q5-2 9 0M55 45.5q5-2 9 0" stroke="#3a271c" stroke-width="1.2" fill="none" stroke-linecap="round"/>
    <path d="M48.5 57.5q1.5 2 3 0" stroke="#a06e4c" stroke-width="1.4" fill="none" stroke-linecap="round"/>
    <path d="M45 62q5 4.5 10 0q-5 2-10 0z" fill="#9c4a3c"/><path d="M46 62.4q4-1.2 8 0" stroke="#c97a6a" stroke-width="1.6" fill="none" stroke-linecap="round"/>
    <ellipse cx="35" cy="58" rx="4.5" ry="2.6" fill="#e9887a" opacity=".45"/><ellipse cx="65" cy="58" rx="4.5" ry="2.6" fill="#e9887a" opacity=".45"/>
    </g></svg>`;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // The long weekends ahead, from the holidays in aerva-occasions.js (the
  // same rule as the guest home page): Fri–Sun, Sat–Mon, or a bridge day.
  function longWeekends(daysAhead = 120, max = 4){
    const O = window.AervaOccasions; if(!O) return [];
    let over = {}; try{ over = JSON.parse(localStorage.getItem('aerva_occasions') || '{}') || {}; }catch(e){}
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const out = [], seen = new Set();
    for(const base of O.OCCASIONS){
      const o = Object.assign({}, base, over[base.id] || {}); if(o.off) continue;
      for(const y of [today.getFullYear(), today.getFullYear() + 1]){
        const on = O.dateFor(o, y); if(!on) continue;
        const d = new Date(on + 'T00:00:00'), days = Math.round((d - today) / 864e5);
        if(days < 3 || days > daysAhead) continue;
        const dow = d.getDay(); let from, to;
        if(dow === 5){ from = d; to = add(d, 2); } else if(dow === 1){ from = add(d, -2); to = d; }
        else if(dow === 4){ from = d; to = add(d, 3); } else if(dow === 2){ from = add(d, -3); to = d; }
        else if(dow === 6 || dow === 0){ from = add(d, -1); to = add(d, 1); } else continue;
        const k = iso(from); if(seen.has(k)) continue; seen.add(k);
        out.push({ name: o.name, from, to, arrival: iso(from), departure: iso(to), days });
      }
    }
    return out.sort((a, b) => a.from - b.from).slice(0, max);
  }
  function range(w){
    const f = (d, o) => d.toLocaleDateString('en-IN', o);
    return `${f(w.from, { weekday: 'short', day: 'numeric', month: 'short' })} – ${f(w.to, { weekday: 'short', day: 'numeric', month: 'short' })}`;
  }
  // One card: Arya, a heading, a few lines (HTML allowed: built by the
  // caller from escaped values), and optional actions.
  function card({ title, lines = [], actions = '', cls = '' }){
    return `<div class="arya-host ${cls}"><span class="arya-host-pic" aria-hidden="true">${SVG}</span>
      <div class="arya-host-body"><p class="arya-host-k">Arya · your guide</p>${title ? `<h4>${title}</h4>` : ''}
        ${lines.map(l => `<p>${l}</p>`).join('')}${actions ? `<div class="arya-host-acts">${actions}</div>` : ''}</div></div>`;
  }
  // Styles once, so each page needs only the script.
  if(!document.getElementById('aryaHostCss')){
    const st = document.createElement('style'); st.id = 'aryaHostCss';
    st.textContent = `.arya-host{ display:flex; gap:14px; align-items:flex-start; border:1px solid #ead9b8; background:#fffaf0; border-radius:16px; padding:14px 16px; margin:0 0 16px; }
      .arya-host-pic{ flex:none; width:58px; display:flex; justify-content:center; }
      .arya-host-pic svg{ width:54px; height:64px; }
      .arya-host-body{ min-width:0; flex:1; }
      .arya-host-k{ margin:0 0 2px !important; font-family:'Jost', sans-serif !important; font-size:11.5px !important; letter-spacing:.14em; text-transform:uppercase; color:#8a6c39 !important; }
      .arya-host h4{ margin:0 0 6px; font-family:'Bodoni Moda', Georgia, serif; font-weight:500; font-size:18px; color:#1c1a17; }
      .arya-host-body p{ margin:0 0 6px; font-family:'Bodoni Moda', Georgia, serif; font-size:15px; line-height:1.5; color:#1c1a17; }
      .arya-host-body ol{ margin:4px 0 8px; padding-left:20px; font-family:'Bodoni Moda', Georgia, serif; font-size:15px; line-height:1.55; color:#1c1a17; }
      .arya-host-acts{ display:flex; flex-wrap:wrap; gap:8px; margin-top:8px; }
      .arya-host-acts button, .arya-host-acts a{ display:inline-flex; flex-direction:column; align-items:flex-start; gap:1px; border:1px solid #d9cfc2; background:#fff; border-radius:10px; padding:8px 12px; font:500 13.5px 'Jost', sans-serif; color:#1c1a17; cursor:pointer; text-decoration:none; text-align:left; }
      .arya-host-acts button small, .arya-host-acts a small{ font-weight:400; font-size:12px; color:#6b5a3a; }
      .arya-host-acts button:hover, .arya-host-acts a:hover{ border-color:#8a6c39; }
      .arya-host-acts button:disabled{ opacity:.6; cursor:default; }
      .arya-host-follow{ margin-top:10px; padding-top:10px; border-top:1px dashed #e3d3b8; }
      .arya-host-done{ font-family:'Jost', sans-serif !important; font-size:13.5px !important; color:#2f5a2b !important; }
      @media (max-width:600px){ .arya-host{ padding:12px; gap:10px; } .arya-host-pic{ width:44px; } .arya-host-pic svg{ width:40px; height:48px; } }`;
    document.head.appendChild(st);
  }
  window.AervaAryaHost = { svg: SVG, card, longWeekends, range, esc };
})();
