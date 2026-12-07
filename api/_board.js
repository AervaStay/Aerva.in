// /api/_board.js — Aerva's Board of Directors and the decisions only it can
// approve. Not an endpoint (get-pending-listings.js).
//
// Owner, 6 Dec 2026: "Once I say, we are live then we will disable this
// option and it can be enabled only by super admin with approvals going to
// Board of Directors. Data for Board of directors will be added in Company
// portal and Tanish Jain (tanishoswal90@gmail.com) and Apoorva Gupta
// (ap1101.gupta@gmail.com)".
//
// The board (members, how many must approve) is kept in site_settings
// 'company_board' and edited in the Company portal → Board. Requests are
// kept in site_settings 'board_requests'. Today there is one kind:
//   host_rate_now — a host commission that takes effect at once after Go
//                   live, instead of after 33 days.
// Each director gets an email with a link; the link opens a page with
// Approve / Decline buttons (a page, so an email scanner opening the link
// decides nothing).
//
// HOW A DECISION IS MADE (owner, 8 Dec 2026: "Approval of any decision by
// board should be taken with Majority and final approval to be done by
// Tanish only"):
//   1. Majority: more than half of the directors approve (2 of 2, 2 of 3,
//      3 of 4…). Declined once a majority can no longer be reached.
//   2. Final approval: then the final approver (Tanish) gets a separate
//      "Final approval" link. Only that approval applies the decision; a
//      final decline ends it. Tanish's own vote in step 1 still counts.

const { createToken, verifyToken } = require('./_approval-token');

const BOARD_KEY = 'company_board', REQ_KEY = 'board_requests';
const DEFAULT_BOARD = {
  members: [
    { name: 'Tanish Jain', email: 'tanishoswal90@gmail.com', role: 'Director' },
    { name: 'Apoorva Gupta', email: 'ap1101.gupta@gmail.com', role: 'Director' }
  ],
  approvalsNeeded: 'majority',    // 'majority', 'all', or a number
  finalApprover: 'tanishoswal90@gmail.com'
};
// The owner's rule (8 Dec 2026) applies to a board saved before it existed.
function normal(b) {
  const out = Object.assign({}, b);
  if (!out.finalApprover) out.finalApprover = DEFAULT_BOARD.finalApprover;
  if (!out.ruleSet) { out.approvalsNeeded = 'majority'; }
  return out;
}
const LINK_DAYS = 7;
const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const userError = (message, status = 400) => Object.assign(new Error(message), { isUserFacing: true, status });
const KINDS = { host_rate_now: 'Host commission to take effect at once' };

async function readSetting(sql, key, fallback) {
  try { const r = (await sql`SELECT value FROM site_settings WHERE key = ${key}`)[0]; return r && r.value != null ? r.value : fallback; }
  catch (e) { return fallback; }
}
async function writeSetting(sql, key, value) {
  await sql`INSERT INTO site_settings (key, value, updated_at) VALUES (${key}, ${JSON.stringify(value)}::jsonb, now())
            ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify(value)}::jsonb, updated_at = now()`;
}

async function getBoard(sql) {
  const b = await readSetting(sql, BOARD_KEY, null);
  return normal(b && Array.isArray(b.members) ? b : DEFAULT_BOARD);
}
async function saveBoard(sql, board) {
  const members = (Array.isArray(board && board.members) ? board.members : []).slice(0, 15).map(m => ({
    name: String(m.name || '').trim().slice(0, 120), email: String(m.email || '').trim().toLowerCase().slice(0, 160),
    role: String(m.role || 'Director').trim().slice(0, 60), din: String(m.din || '').trim().slice(0, 20) || undefined,
    phone: String(m.phone || '').trim().slice(0, 20) || undefined, since: /^\d{4}-\d{2}-\d{2}$/.test(m.since || '') ? m.since : undefined
  })).filter(m => m.name && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email));
  if (!members.length) throw userError('The board needs at least one member with a name and an email address.');
  let need = board.approvalsNeeded === 'all' || board.approvalsNeeded === 'majority' ? board.approvalsNeeded : Math.max(1, Math.min(members.length, Number(board.approvalsNeeded) || members.length));
  const fa = String(board.finalApprover || DEFAULT_BOARD.finalApprover).trim().toLowerCase();
  if (!members.some(m => m.email === fa)) throw userError('The final approver must be one of the directors.');
  const saved = { members, approvalsNeeded: need, finalApprover: fa, ruleSet: true };
  await writeSetting(sql, BOARD_KEY, saved);
  return saved;
}
const needed = (board) => board.approvalsNeeded === 'all' ? board.members.length
  : board.approvalsNeeded === 'majority' ? Math.floor(board.members.length / 2) + 1
  : Math.min(board.members.length, Number(board.approvalsNeeded) || board.members.length);
const finalOf = (req) => (req.members || []).find(m => m.email === req.finalApprover) || { name: 'the final approver', email: req.finalApprover };

async function listRequests(sql) { const r = await readSetting(sql, REQ_KEY, []); return Array.isArray(r) ? r : []; }
async function saveRequests(sql, list) { await writeSetting(sql, REQ_KEY, list.slice(-200)); }

async function sendEmail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Aerva <hello@aerva.in>', to, subject,
        html: `<div style="font-family:sans-serif; max-width:560px; color:#1c1a17; line-height:1.55;">${html}</div>` }) });
    return r.ok;
  } catch (e) { return false; }
}

function describe(req) {
  const p = req.params || {};
  if (req.kind === 'host_rate_now') return `Host commission of ${p.rate}% for ${p.propertyType === '*' ? 'all property types' : esc(p.propertyType)}, taking effect at once instead of after 33 days.`;
  return KINDS[req.kind] || req.kind;
}

// A super admin asks. base: the API's own address, for the links.
async function createRequest(sql, { kind, params, reason, by, base }) {
  if (!KINDS[kind]) throw userError('Unknown request.');
  const why = String(reason || '').trim();
  if (why.length < 10) throw userError('Write the reason for the Board (at least 10 characters).');
  if (kind === 'host_rate_now') {
    const pct = Math.round(Number(params && params.rate) * 100) / 100;
    if (!(Number.isFinite(pct) && pct >= 0 && pct <= 50)) throw userError('Enter a rate from 0 to 50%.');
    params = { audience: 'host', propertyType: params.propertyType || '*', rate: pct, note: String(params.note || '').slice(0, 300) };
  }
  const board = await getBoard(sql);
  const list = await listRequests(sql);
  const id = (list.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0)) + 1;
  const req = { id, kind, params, reason: why.slice(0, 1000), by, at: new Date().toISOString(), status: 'pending',
    need: needed(board), members: board.members.map(m => ({ name: m.name, email: m.email })), decisions: {},
    finalApprover: board.finalApprover, base };
  list.push(req); await saveRequests(sql, list);
  for (const m of board.members) {
    const tok = createToken(id, 'board-decision', LINK_DAYS * 86400e3, { email: m.email });
    const link = `${base}/api/get-pending-listings?boardDecision=${encodeURIComponent(tok)}`;
    await sendEmail(m.email, `Board approval needed: ${KINDS[kind]} (#${id})`,
      `<p>Dear ${esc(m.name)},</p><p>${esc(by)} asks the Board of Directors of Aerva to approve:</p>
       <p style="background:#f4ebe3; padding:12px 14px;"><strong>${describe(req)}</strong></p>
       <p><strong>Reason:</strong> ${esc(why)}</p>
       <p>A majority must approve (${req.need} of ${board.members.length} directors); then ${esc(finalOf(req).name)} gives the final approval.</p>
       <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:11px 20px; text-decoration:none; display:inline-block;">Review and decide</a></p>
       <p style="font-size:12px; color:#6b645a;">The link works for ${LINK_DAYS} days and only for you.</p>`);
  }
  return req;
}

// The page behind the email link, and the decision itself.
async function decisionPage(sql, token) {
  const t = verifyToken(token);
  if (t && t.action === 'board-final') return finalPage(sql, token, t);
  if (!t || t.action !== 'board-decision') return page('This link is not valid or has expired.', '');
  const req = (await listRequests(sql)).find(r => r.id === t.listingId);
  if (!req) return page('This request no longer exists.', '');
  const mine = req.decisions[t.email];
  const state = req.status === 'awaiting_final' ? `<p>A majority approved. Waiting for the final approval of ${esc(finalOf(req).name)}.</p>`
    : req.status !== 'pending' ? `<p>This request is <strong>${esc(req.status)}</strong>.</p>` : mine ? `<p>You ${esc(mine.decision)} it. Waiting for the other directors.</p>` : '';
  const form = req.status === 'pending' && !mine ? `
    <form method="POST" style="display:flex; gap:10px; margin-top:16px;">
      <input type="hidden" name="boardToken" value="${esc(token)}">
      <button name="boardVote" value="approved" style="background:#1c1a17; color:#f4eadc; border:0; padding:11px 20px; font-size:15px; cursor:pointer;">Approve</button>
      <button name="boardVote" value="declined" style="background:#fff; color:#a3402f; border:1px solid #a3402f; padding:11px 20px; font-size:15px; cursor:pointer;">Decline</button>
    </form>` : '';
  return page(`Board request #${req.id}`, `<p style="background:#f4ebe3; padding:12px 14px;"><strong>${describe(req)}</strong></p>
    <p><strong>Asked by:</strong> ${esc(req.by)} · ${esc(new Date(req.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))}</p>
    <p><strong>Reason:</strong> ${esc(req.reason)}</p>${state}${form}`);
}
function page(title, body) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
    <title>Aerva Board</title></head><body style="font-family:sans-serif; max-width:560px; margin:40px auto; padding:0 18px; color:#1c1a17; line-height:1.55;">
    <p style="letter-spacing:.2em; font-size:12px;">AERVA · BOARD OF DIRECTORS</p><h2 style="font-family:Georgia,serif; font-weight:500;">${esc(title)}</h2>${body}</body></html>`;
}

// Step 2: the final approver's page and decision.
async function finalPage(sql, token, t) {
  const req = (await listRequests(sql)).find(r => r.id === t.listingId);
  if (!req) return page('This request no longer exists.', '');
  const ready = req.status === 'awaiting_final' && t.email === req.finalApprover;
  const state = ready ? '<p>A majority of the directors approved. Your final approval applies it.</p>' : `<p>This request is <strong>${esc(req.status)}</strong>.</p>`;
  const form = ready ? `
    <form method="POST" style="display:flex; gap:10px; margin-top:16px;">
      <input type="hidden" name="boardToken" value="${esc(token)}">
      <button name="boardVote" value="approved" style="background:#1c1a17; color:#f4eadc; border:0; padding:11px 20px; font-size:15px; cursor:pointer;">Give final approval</button>
      <button name="boardVote" value="declined" style="background:#fff; color:#a3402f; border:1px solid #a3402f; padding:11px 20px; font-size:15px; cursor:pointer;">Decline</button>
    </form>` : '';
  return page(`Final approval · request #${req.id}`, `<p style="background:#f4ebe3; padding:12px 14px;"><strong>${describe(req)}</strong></p>
    <p><strong>Asked by:</strong> ${esc(req.by)}</p><p><strong>Reason:</strong> ${esc(req.reason)}</p>
    <p><strong>Directors:</strong> ${(req.members || []).map(m => `${esc(m.name)}: ${req.decisions[m.email] ? esc(req.decisions[m.email].decision) : 'did not vote'}`).join(' · ')}</p>${state}${form}`);
}
async function apply(sql, req) {
  try {
    if (req.kind === 'host_rate_now') {
      const out = await require('./_rates').scheduleRate(sql, { ...req.params, by: `Board (request #${req.id}, asked by ${req.by})`, boardRequestId: req.id });
      req.result = { rateId: out.row && out.row.id, from: out.previousRate };
    }
    req.status = 'applied'; return 'applied';
  } catch (err) { req.status = 'failed'; req.error = String(err.message || err).slice(0, 300); return 'failed'; }
}
async function tell(req, outcome, byEmail) {
  const who = req.members.map(m => m.email);
  const what = describe(req);
  const line = outcome === 'applied' ? `was approved by a majority of the Board, given final approval by ${esc(finalOf(req).name)}, and has taken effect.`
    : outcome === 'declined' ? `was declined${byEmail ? ' by ' + esc(byEmail) : ''}.`
    : outcome === 'awaiting_final' ? `was approved by a majority of the Board and now waits for the final approval of ${esc(finalOf(req).name)}.`
    : `was approved but could not be applied: ${esc(req.error)}`;
  await sendEmail(who, `Board request #${req.id} ${outcome === 'awaiting_final' ? 'approved by majority' : outcome}`, `<p>${what}</p><p>This request ${line}</p>`);
  try { await require('./_data-safety').sendOwner(`Board request #${req.id} ${outcome}`, `<p>${what}</p><p>This request ${line}</p>`); } catch (e) { /* best effort */ }
}

async function decide(sql, token, vote) {
  const t = verifyToken(token);
  if (t && t.action === 'board-final') {
    if (!['approved', 'declined'].includes(vote)) return decisionPage(sql, token);
    const list = await listRequests(sql);
    const req = list.find(r => r.id === t.listingId);
    if (!req) return page('This request no longer exists.', '');
    if (t.email !== req.finalApprover || req.status !== 'awaiting_final') return decisionPage(sql, token);
    req.final = { decision: vote, by: t.email, at: new Date().toISOString() };
    const outcome = vote === 'approved' ? await apply(sql, req) : (req.status = 'declined', 'declined');
    await saveRequests(sql, list);
    await tell(req, outcome, t.email);
    return decisionPage(sql, token);
  }
  if (!t || t.action !== 'board-decision') return page('This link is not valid or has expired.', '');
  if (!['approved', 'declined'].includes(vote)) return decisionPage(sql, token);
  const list = await listRequests(sql);
  const req = list.find(r => r.id === t.listingId);
  if (!req) return page('This request no longer exists.', '');
  if (!req.members.some(m => m.email === t.email)) return page('You are not on the board for this request.', '');
  if (req.status !== 'pending' || req.decisions[t.email]) return decisionPage(sql, token);
  req.decisions[t.email] = { decision: vote, at: new Date().toISOString() };
  const votes = Object.values(req.decisions);
  const yes = votes.filter(d => d.decision === 'approved').length;
  const left = req.members.length - votes.length;
  // Older requests (before 8 Dec 2026) carry no final approver: majority applies them.
  if (!req.finalApprover) req.finalApprover = DEFAULT_BOARD.finalApprover;
  let outcome = '';
  if (yes >= req.need) { req.status = 'awaiting_final'; outcome = 'awaiting_final'; }
  else if (yes + left < req.need) { req.status = 'declined'; outcome = 'declined'; }
  await saveRequests(sql, list);
  if (outcome === 'awaiting_final') {
    // Step 2: the final approval link, to the final approver only.
    const fa = finalOf(req);
    const tok = createToken(req.id, 'board-final', LINK_DAYS * 86400e3, { email: fa.email });
    const link = `${req.base || 'https://aerva.in'}/api/get-pending-listings?boardDecision=${encodeURIComponent(tok)}`;
    await sendEmail(fa.email, `Final approval needed: board request #${req.id}`,
      `<p>Dear ${esc(fa.name)},</p><p>A majority of the Board approved:</p><p style="background:#f4ebe3; padding:12px 14px;"><strong>${describe(req)}</strong></p>
       <p><strong>Reason:</strong> ${esc(req.reason)}</p><p>It takes effect only with your final approval.</p>
       <p><a href="${link}" style="background:#1c1a17; color:#f4eadc; padding:11px 20px; text-decoration:none; display:inline-block;">Review and give final approval</a></p>
       <p style="font-size:12px; color:#6b645a;">The link works for ${LINK_DAYS} days and only for you.</p>`);
  }
  if (outcome) await tell(req, outcome, outcome === 'declined' ? null : null);
  return decisionPage(sql, token);
}

module.exports = { DEFAULT_BOARD, getBoard, saveBoard, listRequests, createRequest, decisionPage, decide, describe, KINDS };
