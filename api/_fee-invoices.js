// /api/_fee-invoices.js — Aerva's tax invoices to hosts for its commission
// and the GST on it. Not an endpoint.
//
// Owner, 18 Dec 2026 ("lets go with 1300 model"): 8% commission with 18% GST
// on it, deducted from the host's payout, as MakeMyTrip does. Aerva supplies
// a service to the host (SAC 998552), so it issues the host a tax invoice:
// one each month, per host, for the payouts SENT in that month — and one
// per GSTIN when the host is GST-registered (by the GSTIN that supplied
// the stay, or the host's GSTIN for that state), so they can claim the GST
// as input tax credit. A host without a GSTIN gets one per state their
// homes are in (place of supply: the home's state).
//
// Series AC/26-27/00001, in its own sequence. A month is issued only once
// it is over, all hosts together (in host order), the first time anyone
// looks — the host on Payouts → Commission invoices, or an admin in
// Accounts → Commission invoices (CSV). Invoice date: the month's last day.
//
// TO CONFIRM WITH AERVA'S CA: SAC 998552, the monthly invoice (rule 46/47:
// within 30 days of the supply), place of supply for unregistered hosts.

const { LEGAL } = require('./_legal');
const TI = require('./_tax-invoice');
const HOME_STATE_CODE = '27';
const SERIES = 'AC';
const money = (n) => Math.round(Number(n || 0) * 100) / 100;
const istMonth = (d = new Date()) => new Date(new Date(d).getTime() + 5.5 * 3600e3).toISOString().slice(0, 7);
const lastDay = (month) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const stateName = (code) => require('./_host-gst').stateName(code);

// The month's commission GST lines, grouped by host and recipient.
async function monthGroups(sql, month) {
  const rows = await sql`
    SELECT p.id AS payout_id, p.host_id, p.commission, COALESCE((to_jsonb(p)->>'commission_gst')::numeric, 0) AS commission_gst, p.sent_at,
           o.id AS order_id, COALESCE(to_jsonb(o)->>'confirmation_code', '#' || o.id) AS code, o.suite_name, o.arrival, o.departure,
           COALESCE((to_jsonb(o)->>'commission_gst_rate')::numeric, 0) AS rate,
           to_jsonb(o)->>'supplier_gstin' AS supplier_gstin, to_jsonb(o)->>'supplier_legal_name' AS supplier_legal_name, to_jsonb(o)->>'supplier_address' AS supplier_address,
           l.formatted_address, l.pincode, l.city, h.name AS host_name
    FROM payouts p JOIN orders o ON o.id = p.order_id JOIN listings l ON l.id = o.listing_id JOIN hosts h ON h.id = p.host_id
    WHERE p.payee_type = 'host' AND p.status = 'sent' AND COALESCE((to_jsonb(p)->>'commission_gst')::numeric, 0) > 0
      AND to_char(p.sent_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') = ${month}
    ORDER BY p.host_id, p.sent_at, p.id`;
  let regs = [];
  try { regs = await sql`SELECT host_id, gstin, legal_name, address, state_code FROM host_gst_registrations WHERE removed_at IS NULL`; } catch (e) { regs = []; }
  const groups = new Map();
  for (const r of rows) {
    const st = TI.stateOf({ address: r.formatted_address, pincode: r.pincode, city: r.city });
    const stateCode = st ? st[0] : HOME_STATE_CODE;
    const reg = r.supplier_gstin
      ? { gstin: r.supplier_gstin, legal_name: r.supplier_legal_name, address: r.supplier_address }
      : regs.find(x => Number(x.host_id) === Number(r.host_id) && x.state_code === stateCode) || null;
    const key = reg ? String(reg.gstin) : 'state:' + stateCode;
    const gk = r.host_id + '|' + key;
    if (!groups.has(gk)) {
      const recState = reg ? String(reg.gstin).slice(0, 2) : stateCode;
      groups.set(gk, { hostId: Number(r.host_id), key,
        recipient: reg ? { name: reg.legal_name || r.host_name, gstin: reg.gstin, address: reg.address || '', stateCode: recState, state: stateName(recState) }
                       : { name: r.host_name, gstin: null, address: null, stateCode: recState, state: stateName(recState) },
        rows: [] });
    }
    groups.get(gk).rows.push(r);
  }
  return [...groups.values()];
}

function buildData(g, month) {
  const intra = g.recipient.stateCode === HOME_STATE_CODE;
  const fmtD = (v) => v ? new Date(String(v instanceof Date ? v.toISOString() : v).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
  const lines = g.rows.map(r => {
    const taxable = money(r.commission), tax = money(r.commission_gst);
    const rate = Number(r.rate) || 18;
    return Object.assign({ sac: '998552', sacName: 'Reservation services for accommodation',
      description: `Aerva commission on booking ${r.code}: ${r.suite_name}, ${fmtD(r.arrival)} to ${fmtD(r.departure)}`, taxable, tax, payoutId: Number(r.payout_id) },
      intra ? { rate, cgstRate: rate / 2, sgstRate: rate / 2, cgst: money(Math.floor(tax * 100 / 2) / 100), sgst: money(tax - Math.floor(tax * 100 / 2) / 100), igst: 0 }
            : { rate, igstRate: rate, cgst: 0, sgst: 0, igst: tax });
  });
  const sum = (k) => money(lines.reduce((a, l) => a + Number(l[k] || 0), 0));
  const totals = { taxable: sum('taxable'), cgst: sum('cgst'), sgst: sum('sgst'), igst: sum('igst'), tax: sum('tax') };
  totals.invoiceTotal = money(totals.taxable + totals.tax);
  return {
    type: 'commission', part: 'commission', month,
    supplier: { kind: 'aerva', name: LEGAL.name, brand: LEGAL.brand, gstin: require('./_legal').gstin(), pan: LEGAL.pan, llpin: LEGAL.llpin, address: LEGAL.officeShown, state: 'Maharashtra', stateCode: HOME_STATE_CODE, email: LEGAL.email },
    recipient: { name: g.recipient.name, email: '' },
    billTo: g.recipient.gstin ? { name: g.recipient.name, gstin: g.recipient.gstin, address: g.recipient.address } : null,
    placeOfSupply: { code: g.recipient.stateCode, name: g.recipient.state || '' }, intra,
    booking: { suite: `Payouts sent in ${new Date(month + '-01T00:00:00Z').toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' })}` },
    lines, totals, inWords: TI.inWords(totals.invoiceTotal), others: [], reverseCharge: 'No',
    note: 'Aerva’s commission and the GST on it were deducted from your payouts, as shown in each payout’s final calculation. ' +
      (g.recipient.gstin ? 'Claim this GST as input tax credit on your GST return.' : 'Add your GSTIN under Payouts → GST registration to receive invoices you can claim input tax credit on.')
  };
}

// Issues every invoice of a finished month (idempotent). Returns how many were made.
async function issueMonth(sql, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || '')) || month >= istMonth()) return 0;
  if (!require('./_legal').gstin()) return 0;
  const groups = await monthGroups(sql, month);
  const date = lastDay(month), fy = TI.fyOf(date + 'T12:00:00+05:30');
  let made = 0;
  for (const g of groups) {
    const have = (await sql`SELECT id FROM commission_invoices WHERE host_id = ${g.hostId} AND month = ${month} AND recipient_key = ${g.key}`)[0];
    if (have) continue;
    const data = buildData(g, month);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const row = (await sql`
          INSERT INTO commission_invoices (host_id, month, recipient_key, invoice_no, fy, seq, invoice_date, data)
          SELECT ${g.hostId}, ${month}, ${g.key}, ${SERIES} || '/' || ${fy} || '/' || LPAD((COALESCE(MAX(seq), 0) + 1)::text, 5, '0'), ${fy}, COALESCE(MAX(seq), 0) + 1, ${date}, ${JSON.stringify(data)}::jsonb
          FROM commission_invoices WHERE fy = ${fy}
          ON CONFLICT DO NOTHING RETURNING id, invoice_no`)[0];
        if (row) {
          made++;
          try { await sql`INSERT INTO audit_log (actor_type, action, target_type, target_id, metadata) VALUES ('system', 'commission_invoice_issued', 'host', ${String(g.hostId)}, ${JSON.stringify({ invoiceNo: row.invoice_no, month })}::jsonb)`; } catch (e) {}
          break;
        }
        if ((await sql`SELECT id FROM commission_invoices WHERE host_id = ${g.hostId} AND month = ${month} AND recipient_key = ${g.key}`)[0]) break;
      } catch (err) {
        if (!/duplicate key|unique/i.test(String(err && err.message))) throw err;
      }
    }
  }
  return made;
}

const view = (row) => {
  const d = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  return Object.assign({}, d, { invoiceNo: row.invoice_no, invoiceDate: String(row.invoice_date instanceof Date ? row.invoice_date.toISOString() : row.invoice_date).slice(0, 10), month: row.month });
};

// For a host: their invoices, newest first (finished months are issued first).
async function forHost(sql, hostId) {
  const id = Number(hostId);
  const months = await sql`
    SELECT DISTINCT to_char(p.sent_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS m FROM payouts p
    WHERE p.host_id = ${id} AND p.payee_type = 'host' AND p.status = 'sent' AND COALESCE((to_jsonb(p)->>'commission_gst')::numeric, 0) > 0`;
  for (const { m } of months) if (m < istMonth()) await issueMonth(sql, m);
  const rows = await sql`SELECT * FROM commission_invoices WHERE host_id = ${id} ORDER BY month DESC, invoice_no DESC`;
  const thisMonth = months.some(x => x.m === istMonth());
  return { invoices: rows.map(view), pendingMonth: thisMonth ? istMonth() : null };
}

// For the CA: a month's commission invoices, one row per line (GSTR-1 working).
async function monthCsv(sql, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return null;
  await issueMonth(sql, month);
  const rows = await sql`SELECT * FROM commission_invoices WHERE month = ${month} ORDER BY fy, seq`;
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const out = [['Invoice number', 'Invoice date', 'Host', 'Host GSTIN (B2B) or blank (B2C)', 'Place of supply', 'State code', 'SAC', 'Description', 'Taxable value', 'GST rate %', 'CGST', 'SGST', 'IGST', 'Invoice total']];
  for (const r of rows) {
    const d = view(r);
    for (const l of d.lines || []) out.push([d.invoiceNo, d.invoiceDate, d.recipient && d.recipient.name, d.billTo && d.billTo.gstin, d.placeOfSupply && d.placeOfSupply.name, d.placeOfSupply && d.placeOfSupply.code,
      l.sac, l.description, l.taxable, l.rate, l.cgst, l.sgst, l.igst, d.totals && d.totals.invoiceTotal]);
  }
  if (month >= istMonth()) out.push(['This month is not over: its invoices are issued once it ends.']);
  return out.map(r => r.map(esc).join(',')).join('\n') + '\n';
}

module.exports = { issueMonth, forHost, monthCsv, buildData, monthGroups };
