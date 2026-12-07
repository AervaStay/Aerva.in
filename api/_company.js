// Admin → Company (owner, 25 Nov 2026): "when our company will reach first
// crore and how many bookings we need and how many listings … what are the
// things as founder I need to take … how many employees we need and how I
// need to setup the structure of my company. Create HR tab … generate Emp
// ID and assets they require, permissions … the costing of our domain
// expenses, Neon, Claude, Vercel then razor pay and the CA payment, then
// salaries". Not an endpoint (get-pending-listings.js ?company=1 and
// POST { companySave } / { employeeSave } / { employeeRemove }).
//
// Saved in site_settings (plan, checklist, structure, costs) and
// hr_employees (people). Super admin only: salaries are in here.
// Every figure below is a starting point to change, not a fact about
// Aerva; the actuals come from the database.

const KEYS = { plan: 'company_plan', checklist: 'company_checklist', structure: 'company_structure', costs: 'company_costs', growth: 'company_growth', compliance: 'company_compliance' };

// The model behind "Path to ₹1 crore". Rates are Aerva's own (5% from the
// host, 5% from the guest, fee_rates); the rest are guesses to edit.
const DEFAULT_PLAN = {
  startListings: null,          // null: today's live homes
  newListingsPerMonth: 8,
  nightsPerListingPerMonth: 8,  // booked nights a home gets in a month
  nightlyRate: 5000,
  nightsPerBooking: 2,
  hostCommissionPct: 5,
  guestFeePct: 5,
  gatewayPct: 2.36,             // Razorpay 2% + 18% GST, paid by Aerva on what guests pay
  startMonth: null,             // 'YYYY-MM'; null: next month
  horizonMonths: 36
};

// What a founder has to have in place. Grouped; each can be ticked off.
// "Check with your CA / lawyer" where the rule depends on facts only they can confirm.
// Added 7 Dec 2026 (owner: "do all open items"). Also added once to a
// checklist that was saved before it existed (see withNewItems), and never
// again if the owner removes it.
const EMAIL_ITEM = 'Company email on aerva.in: Zoho Mail Free (up to 5 mailboxes) or Cloudflare forwarding; role addresses support@, hosts@, accounts@; MX, SPF and DKIM records in GoDaddy DNS';
const NEW_ITEMS = [{ key: 'email-2026-12-07', group: 'Company & legal', text: EMAIL_ITEM }];
function withNewItems(c) {
  const seeded = Array.isArray(c.seeded) ? c.seeded.slice() : [];
  NEW_ITEMS.forEach(n => {
    if (seeded.includes(n.key)) return;
    seeded.push(n.key);
    const has = c.groups.some(g => (g.items || []).some(i => String(i.text || '') === n.text));
    if (has) return;
    let g = c.groups.find(x => x.group === n.group);
    if (!g) { g = { group: n.group, items: [] }; c.groups.unshift(g); }
    g.items.push({ text: n.text, done: false, owner: '', due: '' });
  });
  c.seeded = seeded;
  return c;
}
const DEFAULT_CHECKLIST = [
  { group: 'Company & legal', items: [
    'Incorporate Aerva Studio LLP (FiLLiP) and sign the LLP agreement',
    'LLP PAN and TAN',
    'GST registration (an e-commerce operator usually needs it from the first rupee: confirm with the CA)',
    'Current account in the LLP\'s name; move Razorpay to the LLP',
    'RazorpayX (automatic host payouts) once Razorpay is on the LLP',
    'Shops & Establishment registration for the office address (state rules)',
    'Trademark "Aerva" (class 43 travel and accommodation, class 39 travel booking)',
    'Startup India (DPIIT) recognition',
    'Lawyer review of Terms, Privacy Policy, host and guest agreements',
    'DPDP Act: consent, data requests, breach plan, Grievance Officer named',
    'Transfer the GitHub repository and domains to the LLP',
    EMAIL_ITEM
  ] },
  { group: 'Money & tax', items: [
    'CA on a monthly retainer: books, GST returns, TDS (194-O on host payouts), ROC filings',
    'GST on stays and Aerva\'s fees set correctly (confirm with the CA before charging)',
    'Monthly close: Admin → Accounts matched to the bank and Razorpay settlements',
    'Separate company card for software bills (Vercel, Neon, Anthropic, domain)',
    'Business insurance (liability), and a policy for damage disputes',
    'Budget and runway reviewed monthly (Company → Costs)'
  ] },
  { group: 'Product & tech', items: [
    'Vercel Pro for commercial use (Hobby is for personal projects)',
    'Database backups tested by restoring one',
    'Branch protection on main; uploads only to uat',
    'Uptime alerts on aerva.in and the payment pages',
    'Razorpay refund API working on live (ticket #21984283)',
    'Domain auto-renewal on, with the LLP as owner'
  ] },
  { group: 'Hosts (supply)', items: [
    'Target list of homes per city (Pune, Lonavala, Mulshi, Maval first)',
    'Host onboarding script and a 48-hour approval promise',
    'Photographer partner per city',
    'Host quality checklist (cleanliness, check-in, WiFi) and spot checks',
    'Host referral reward'
  ] },
  { group: 'Guests (demand)', items: [
    'Instagram plan: 3 posts and daily stories, from @the_hearth_and_key to Aerva',
    'Google Business Profile and Search Console',
    'Long-weekend campaigns 3 weeks ahead',
    'Referral credit for guests',
    'Corporate offsites and wedding groups: 10 contacts a month'
  ] },
  { group: 'Operations & support', items: [
    'Support hours and a 2-hour first reply target',
    'Escalation: who decides refunds and disputes (super admin only)',
    'Weekly review of Admin → Guest Behaviour decisions'
  ] },
  { group: 'People', items: [
    'Offer letter, NDA and IP assignment for every hire',
    'Payroll set up; PF and ESI once headcount reaches the legal thresholds (confirm with the CA)',
    'Laptop, email and access given on day one, taken back on the last day (Company → People)',
    'Decide an ESOP pool before the first senior hire'
  ] }
];

// The shape of the company by stage. Counts and ctc (monthly cost to the
// company, ₹, rough Pune-market figures) are suggestions to edit.
const DEFAULT_STRUCTURE = [
  { stage: 'Now: first 50 homes', until: 'About ₹10 lakh bookings a month', roles: [
    { team: 'Founder', title: 'Founder & CEO (you)', ctc: 0, count: 1, why: 'Hosts, money, product, hiring' },
    { team: 'Operations', title: 'Host success & operations lead', ctc: 45000, count: 1, why: 'Onboards hosts, quality, check-in issues' },
    { team: 'Support', title: 'Guest support (part-time)', ctc: 15000, count: 1, why: 'Messages, changes, refunds in hours' },
    { team: 'Finance', title: 'CA (retainer, not staff)', ctc: 10000, count: 1, why: 'GST, TDS, books' },
    { team: 'Marketing', title: 'Content & social (freelance)', ctc: 20000, count: 1, why: 'Instagram, photos, long-weekend posts' }
  ] },
  { stage: 'Growth: to ₹1 crore revenue', until: 'About ₹80 lakh bookings a month', roles: [
    { team: 'Operations', title: 'Head of operations', ctc: 120000, count: 1, why: 'Runs supply and quality' },
    { team: 'Operations', title: 'City host managers', ctc: 40000, count: 3, why: 'One per cluster: Pune, Lonavala–Maval, a new city' },
    { team: 'Support', title: 'Guest & host support', ctc: 25000, count: 3, why: 'Shifts to cover 9 AM–11 PM, 7 days' },
    { team: 'Marketing', title: 'Growth marketer', ctc: 70000, count: 1, why: 'Paid, SEO, partnerships, referral' },
    { team: 'Tech', title: 'Full-stack engineer', ctc: 120000, count: 1, why: 'Owns the site with Claude' },
    { team: 'Finance', title: 'Accounts executive', ctc: 30000, count: 1, why: 'Payouts, reconciliation, with the CA' }
  ] },
  { stage: 'Scale: several cities', until: 'Beyond ₹1 crore revenue', roles: [
    { team: 'Leadership', title: 'Heads of Ops, Growth, Tech, Finance', ctc: 200000, count: 4, why: 'Each owns a number' },
    { team: 'Operations', title: 'City teams', ctc: 40000, count: 8, why: 'Two per city' },
    { team: 'Support', title: 'Support team with a lead', ctc: 28000, count: 6, why: '24×7 for live stays' },
    { team: 'Tech', title: 'Engineers', ctc: 130000, count: 3, why: 'App, payments, data' },
    { team: 'People', title: 'HR & admin', ctc: 50000, count: 1, why: 'Hiring, payroll, policies' }
  ] }
];

// Monthly running costs. amount in the given currency; 'percent' lines are
// a share of what guests pay. Edit to the real bills.
const DEFAULT_COSTS = {
  usdToInr: 88,
  lines: [
    { name: 'Domain aerva.in', category: 'Tech', amount: 1000, currency: 'INR', every: 'year', note: 'Your registrar\'s renewal price' },
    { name: 'Vercel Pro (1 seat)', category: 'Tech', amount: 20, currency: 'USD', every: 'month', note: '$20 a seat a month, includes $20 usage credit; usage above that is billed' },
    { name: 'Neon Postgres (Launch)', category: 'Tech', amount: 15, currency: 'USD', every: 'month', note: 'Pay as you go; small databases typically about $15 a month' },
    { name: 'Claude (Anthropic API)', category: 'Tech', amount: null, currency: 'INR', every: 'month', auto: 'claude', note: 'From Aerva\'s own usage log (last 30 days)' },
    { name: 'Email (Resend)', category: 'Tech', amount: 0, currency: 'USD', every: 'month', note: 'Enter your plan' },
    { name: 'WhatsApp (Meta) messages', category: 'Tech', amount: 0, currency: 'INR', every: 'month', note: 'Per conversation; enter the monthly bill' },
    { name: 'Razorpay fees', category: 'Payments', amount: 2.36, currency: 'INR', every: 'percent', auto: 'razorpay', note: '2% + 18% GST on payments; actual from Razorpay settlements when recorded' },
    { name: 'CA retainer', category: 'Finance', amount: 0, currency: 'INR', every: 'month', note: 'Enter the agreed fee' },
    { name: 'Salaries', category: 'People', amount: null, currency: 'INR', every: 'month', auto: 'salaries', note: 'From Company → People (active staff)' },
    { name: 'Marketing', category: 'Growth', amount: 0, currency: 'INR', every: 'month', note: 'Ads, photographers, content' }
  ]
};


// Growth (owner, 25 Nov 2026: "which cities we should focus on listings and
// how to reach people in those cities who are into similar hospitality …
// promotion … google SEO"). A starting plan to edit; the reasoning is ours,
// not data: Aerva's homes are around Pune, and Mumbai + Pune are the two big
// weekend markets within 3–4 hours of all the tier-1 places.
const DEFAULT_GROWTH = {
  cities: [
    { tier: 1, city: 'Lonavala & Khandala', feeders: 'Mumbai, Pune', why: 'The busiest weekend villa market for both cities; easy drive on the expressway', target: 40, status: 'live', owner: '' },
    { tier: 1, city: 'Pawna & Maval', feeders: 'Pune, Mumbai', why: 'Lakeside villas and camping; close to homes Aerva already has', target: 25, status: 'live', owner: '' },
    { tier: 1, city: 'Mulshi & Tamhini', feeders: 'Pune', why: 'Monsoon and long-weekend demand from Pune; few good listings', target: 20, status: 'live', owner: '' },
    { tier: 1, city: 'Pune city', feeders: 'Mumbai, Bengaluru, Hyderabad', why: 'Work trips, family visits and longer stays; serviced flats', target: 25, status: 'live', owner: '' },
    { tier: 1, city: 'Karjat & Neral', feeders: 'Mumbai', why: 'Mumbai\'s nearest farm-stay belt; strong for groups and offsites', target: 20, status: 'next', owner: '' },
    { tier: 2, city: 'Alibaug & Kashid', feeders: 'Mumbai, Pune', why: 'Beach villas, ferry from Mumbai; high nightly rates', target: 20, status: 'next', owner: '' },
    { tier: 2, city: 'Mahabaleshwar & Panchgani', feeders: 'Pune, Mumbai', why: 'Classic family hill station; long-weekend sell-outs', target: 20, status: 'next', owner: '' },
    { tier: 2, city: 'Igatpuri & Nashik', feeders: 'Mumbai, Pune', why: 'Vineyards, retreats and the Mumbai–Nashik highway', target: 15, status: 'later', owner: '' },
    { tier: 3, city: 'North Goa', feeders: 'All metros', why: 'India\'s biggest villa market; enter once the Pune/Mumbai base is proven', target: 30, status: 'later', owner: '' },
    { tier: 3, city: 'Coorg & Chikmagalur', feeders: 'Bengaluru', why: 'Bengaluru\'s weekend market; a second hub after Maharashtra', target: 20, status: 'later', owner: '' }
  ],
  outreach: [
    { channel: 'Hosts already on other sites', how: 'Search Airbnb, Booking.com and Instagram for homes in each tier-1 place; message the host on Instagram or WhatsApp with the host message below. Offer to list for free and import their photos.' },
    { channel: 'Villa management companies & caretakers', how: 'Companies that run 5–50 villas each in Lonavala, Karjat and Alibaug. One deal brings many homes. Ask for their list and offer bulk onboarding.' },
    { channel: 'Real estate agents & builders', how: 'Agents who sell second homes in Lonavala, Pawna, Alibaug; new owners want rental income. Offer a referral fee per home that gets its first booking.' },
    { channel: 'MTDC registered homestays & B&Bs', how: 'Maharashtra Tourism keeps a list of registered homestays and bed & breakfasts. They are already legal and guest-ready.' },
    { channel: 'Hotel & homestay associations', how: 'Local hotel and homestay associations in each place, and HRAWI (Hotel & Restaurant Association of Western India) events: meet owners in person.' },
    { channel: 'Facebook & WhatsApp groups', how: 'Villa owner, homestay owner and Airbnb host groups for Lonavala, Pune, Alibaug. Share useful posts (long-weekend demand, pricing tips), not adverts.' },
    { channel: 'Interior designers & photographers', how: 'They know owners who have just done up a home. Pay a referral fee; photographers can shoot the listing too.' },
    { channel: 'Your own hosts', how: 'Host referral: a reward when a referred home gets its first booking. Happy hosts know other owners.' }
  ],
  promotions: [
    { name: 'Long-weekend drops', how: 'Three weeks before each long weekend: post the homes still free, with the dates, on Instagram and in WhatsApp status. Link to the long-weekends page.' },
    { name: 'Getaways from Mumbai / Pune', how: 'Reels showing the drive time and the home ("2 hours from Pune"). Link to /getaways-from/pune and /getaways-from/mumbai.' },
    { name: 'First-booking offer', how: 'A coupon for first-time guests (Admin → Coupons), shared only in ads and with partners so you can see where bookings come from.' },
    { name: 'Corporate offsites', how: 'Write to HR and admin teams at Pune and Mumbai companies: group villas for offsites, invoices with GST.' },
    { name: 'Wedding & celebration groups', how: 'Birthday, bachelor and anniversary groups book whole villas; partner with event planners and decorators.' },
    { name: 'Creator stays', how: 'A free night for travel creators with real local followers in exchange for a reel and a story with the link.' },
    { name: 'Guest referral', how: 'Credit for the guest and the friend when the friend books.' }
  ],
  seo: [
    { text: 'Verify aerva.in in Google Search Console (add the TXT record at your domain registrar) and submit https://aerva.in/sitemap.xml', done: false },
    { text: 'Google Business Profile for Aerva (category: travel agency / vacation home rental agency), with the website and photos', done: false },
    { text: 'Bing Webmaster Tools: import from Search Console', done: false },
    { text: 'Every home has 8+ photos, a 150-word description and the area named (the city pages use them)', done: false },
    { text: 'Ask guests for reviews after every stay (already automatic) and reply to every review', done: false },
    { text: 'Get listed on local tourism blogs and "things to do in Lonavala / Pawna" articles: one link a week', done: false },
    { text: 'Instagram bio and every post link to aerva.in pages, not just DMs', done: false },
    { text: 'Check Search Console monthly: which searches show Aerva, and which pages need better titles', done: false }
  ]
};

// Templates to copy and send. Plain text; edit the [brackets].
const TEMPLATES = [
  { name: 'Message to a host (Instagram / WhatsApp)', text:
'Hi [name], I came across [home name] in [place]. It looks lovely.\n\nI run Aerva (aerva.in), a stays platform for homes around Pune and Mumbai. Listing is free: Aerva takes 5% only when you get a booking, payouts go to your bank, and guests pay upfront.\n\nWe can set up your listing for you from your photos in 15 minutes. Would you like to try it for the coming long weekend?\n\n[your name], Aerva' },
  { name: 'Message to a villa management company', text:
'Hi [name], I\'m [your name] from Aerva (aerva.in). We bring weekend guests from Pune and Mumbai to homes in [place].\n\nFor managers with several homes we offer bulk onboarding (we set up every listing), one dashboard for all homes, co-hosts for your team, and payouts per home.\n\nCould we meet for 20 minutes this week?' },
  { name: 'Instagram post: long weekend', text:
'[Long weekend name] is [dates] 🌿\nTake [day] off and get [n] days away.\n\nHomes still free near Pune & Mumbai:\n• [home 1], [place]\n• [home 2], [place]\n\nBook on aerva.in/long-weekends (link in bio)\n#weekendgetaway #lonavala #punediaries #mumbaigetaway #villastay' },
  { name: 'Email to a company HR team', text:
'Subject: Offsite stays near Pune and Mumbai\n\nHi [name],\n\nPlanning a team offsite? Aerva has private villas in Lonavala, Pawna and Karjat for 10–40 people, with GST invoices, one payment and flexible dates.\n\nI can send three options for your dates and group size. When is your next offsite?\n\n[your name]\nAerva · aerva.in' },
  { name: 'Google Business Profile description', text:
'Aerva is a stays platform for hand-picked holiday homes, villas and farm stays near Pune and Mumbai: Lonavala, Pawna, Mulshi, Karjat and more. Every home is checked, guests pay securely online, and hosts are paid to their bank. Book weekend getaways, long-weekend breaks, family trips and team offsites at aerva.in.' }
];

// Compliance an LLP that runs a stays platform usually has (owner, 25 Nov
// 2026: "any compliance and what CA has to provide to us"). Dates are the
// usual statutory ones; the CA confirms which apply and any extensions.
const COMPLIANCE = [
  { id: 'tds_pay', every: 'month', day: 7, name: 'Pay TDS deducted last month', detail: 'TDS on host payouts (194-O, 0.1%), salaries, CA and other professional fees, rent. March\'s is due 30 April.', when: 'Once TDS is deducted' },
  { id: 'gstr8', every: 'month', day: 10, name: 'GSTR-8 (TCS by e-commerce operator)', detail: 'Statement of tax collected on supplies by GST-registered hosts through Aerva.', when: 'Once GST-registered' },
  { id: 'gstr1', every: 'month', day: 11, name: 'GSTR-1 (sales)', detail: 'Aerva\'s invoices: service fees, commission, and stays taxed under section 9(5).', when: 'Once GST-registered' },
  { id: 'pf_esi', every: 'month', day: 15, name: 'PF and ESI', detail: 'Only once registered (PF from 20 staff, ESI from 10, in most cases).', when: 'Once registered' },
  { id: 'gstr3b', every: 'month', day: 20, name: 'GSTR-3B (pay GST)', detail: 'Pays GST on Aerva\'s fees, on stays at unregistered hosts (section 9(5)), and reverse charge on foreign software (Vercel, Neon, Anthropic).', when: 'Once GST-registered' },
  { id: 'pt', every: 'month', day: 30, name: 'Maharashtra Professional Tax', detail: 'Deducted from salaries and paid monthly or yearly depending on the amount.', when: 'Once there are employees' },
  { id: 'tds_return', every: 'quarter', dates: ['07-31', '10-31', '01-31', '05-31'], name: 'TDS returns (24Q salaries, 26Q others)', detail: 'Then Form 16A to hosts and Form 16 to staff.', when: 'Once TDS is deducted' },
  { id: 'adv_tax', every: 'quarter', dates: ['06-15', '09-15', '12-15', '03-15'], name: 'Advance tax', detail: '15%, 45%, 75%, 100% of the year\'s estimated tax.', when: 'When tax for the year is over ₹10,000' },
  { id: 'form11', every: 'year', date: '05-30', name: 'LLP Form 11 (annual return)', detail: 'Partners and contributions. Due every year, even with no business.', when: 'Always' },
  { id: 'itr_tar', every: 'year', date: '09-30', name: 'Tax audit report (if audit applies)', detail: 'Needed when turnover crosses the tax-audit limit.', when: 'If audit applies' },
  { id: 'dir3', every: 'year', date: '09-30', name: 'DIR-3 KYC for designated partners', detail: 'Each designated partner, every year.', when: 'Always' },
  { id: 'form8', every: 'year', date: '10-30', name: 'LLP Form 8 (accounts and solvency)', detail: 'Audited if turnover is over ₹40 lakh or contribution over ₹25 lakh.', when: 'Always' },
  { id: 'itr5', every: 'year', date: '07-31', name: 'Income tax return (ITR-5)', detail: '31 July without audit; 31 October with audit.', when: 'Always' },
  { id: 'gstr9', every: 'year', date: '12-31', name: 'GSTR-9 and GSTR-9B (annual GST)', detail: 'Annual GST return, and the annual TCS statement.', when: 'Once GST-registered' }
];

// What to ask the CA for, so the expenses and tax are clear.
const CA_PACK = [
  { every: 'Every month (by the 10th)', items: [
    'Profit & loss for the month: Aerva\'s income (commission, guest service fee, cancellation fees) and every expense by category',
    'Bank and Razorpay reconciliation: every settlement matched to bookings, refunds and fees',
    'Host payouts register: each payout, TDS deducted, and whether the host gave a PAN',
    'GST working: tax on Aerva\'s fees, section 9(5) tax on stays, TCS, reverse charge on foreign software, input credit claimed',
    'TDS working and the challans paid',
    'Expense register with every invoice attached (software, salaries, marketing, office)',
    'Cash in bank, monthly burn and months of runway',
    'Compliance status: what was filed, acknowledgement numbers, what is due next'
  ] },
  { every: 'Every quarter', items: [
    'Management accounts: P&L, balance sheet and cash flow for the quarter and year to date',
    'Advance tax estimate and payment',
    'TDS returns filed, Form 16A issued to hosts',
    'GST paid vs collected: any differences explained'
  ] },
  { every: 'Every year', items: [
    'Final accounts (audited if required), Form 8, Form 11 and ITR-5 filed',
    'AIS / 26AS matched to the books',
    'Fixed-asset register (laptops, phones) with depreciation',
    'Partner capital accounts and profit share',
    'Tax-saving and structure advice for the next year'
  ] },
  { every: 'Send the CA every month', items: [
    'Admin → Company → Compliance & CA → "Month pack for CA" (bookings and payouts CSV)',
    'Bank statement and Razorpay settlement report',
    'Invoices for Vercel, Neon, Anthropic, domain, Resend, Meta and others',
    'Salary sheet and any new joiners or leavers'
  ] }
];

// The bookings and payouts of one month, for the CA.
async function caPack(sql, month) {
  if (!/^\d{4}-\d{2}$/.test(month || '')) { const e = new Error('Month must be YYYY-MM.'); e.status = 400; throw e; }
  const from = month + '-01T00:00:00+05:30';
  const orders = await safe(sql`
    SELECT o.id, o.confirmation_code, o.created_at, o.status, o.suite_name, o.arrival, o.departure, o.nights,
           o.subtotal, o.discount_amount, o.coupon_discount, o.gst, o.guest_service_fee, o.total, o.commission_rate, o.commission_amount,
           o.payout_amount, o.razorpay_payment_id, o.cancelled_at, o.refund_percent
    FROM orders o
    WHERE o.created_at >= ${from}::timestamptz AND o.created_at < (${from}::timestamptz + interval '1 month')
      AND o.status NOT IN ('pending', 'created', 'failed')
    ORDER BY o.created_at`, []);
  const payouts = await safe(sql`
    SELECT p.id, p.order_id, p.payee_type, p.host_id, p.status, p.gross, p.commission, p.tds, p.tds_rate, p.pan_furnished, p.net, p.reference, p.sent_at, p.kind
    FROM host_payouts p
    WHERE COALESCE(p.sent_at, p.created_at) >= ${from}::timestamptz AND COALESCE(p.sent_at, p.created_at) < (${from}::timestamptz + interval '1 month')
    ORDER BY COALESCE(p.sent_at, p.created_at)`, []);
  return { month, orders, payouts };
}

async function readSetting(sql, key, fallback) {
  try { const r = (await sql`SELECT value FROM site_settings WHERE key = ${key}`)[0]; return r && r.value != null ? r.value : fallback; }
  catch (e) { return fallback; }
}
async function writeSetting(sql, key, value) {
  await sql`INSERT INTO site_settings (key, value, updated_at) VALUES (${key}, ${JSON.stringify(value)}, now())
            ON CONFLICT (key) DO UPDATE SET value = ${JSON.stringify(value)}, updated_at = now()`;
}
const safe = async (q, f) => { try { return await q; } catch (e) { return f; } };

// What actually happened: the last 12 months of bookings and Aerva's
// earnings, live homes, and the running costs Aerva records itself.
async function actuals(sql) {
  const months = await safe(sql`
    SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS m,
           count(*)::int AS bookings, COALESCE(sum(nights), 0)::int AS nights,
           COALESCE(sum(subtotal), 0)::numeric AS gmv,
           COALESCE(sum(commission_amount), 0)::numeric AS commission,
           COALESCE(sum(guest_service_fee), 0)::numeric AS guest_fee
    FROM orders WHERE status IN ('paid', 'completed') AND created_at > now() - interval '12 months'
    GROUP BY 1 ORDER BY 1`, []);
  const live = (await safe(sql`SELECT count(*)::int AS n FROM listings WHERE status = 'approved' AND COALESCE(listing_type, 'stay') = 'stay'`, [{ n: 0 }]))[0].n;
  const avg = (await safe(sql`SELECT avg(subtotal / NULLIF(nights, 0))::numeric AS rate, avg(nights)::numeric AS nights FROM orders
                              WHERE status IN ('paid', 'completed') AND created_at > now() - interval '6 months' AND nights > 0`, [{}]))[0] || {};
  const claude = (await safe(sql`SELECT COALESCE(sum(cost_inr), 0)::numeric AS inr FROM ai_usage WHERE day > CURRENT_DATE - 30`, [{ inr: 0 }]))[0].inr;
  const rz = (await safe(sql`SELECT COALESCE(sum(fee_paise + tax_paise), 0)::bigint AS p FROM razorpay_fees WHERE fetched_at > now() - interval '30 days'`, [{ p: 0 }]))[0].p;
  const staff = (await safe(sql`SELECT COALESCE(sum(monthly_ctc), 0)::numeric AS s, count(*)::int AS n FROM hr_employees WHERE status = 'active'`, [{ s: 0, n: 0 }]))[0];
  const all = (await safe(sql`SELECT COALESCE(sum(subtotal), 0)::numeric AS gmv, COALESCE(sum(commission_amount + guest_service_fee), 0)::numeric AS rev, count(*)::int AS n
                             FROM orders WHERE status IN ('paid', 'completed')`, [{ gmv: 0, rev: 0, n: 0 }]))[0];
  let rates = null;
  try { const R = require('./_rates'); rates = { hostCommissionPct: Number(await R.rateAt(sql, 'host', '*')), guestFeePct: Number(await R.rateAt(sql, 'guest', '*')) }; }
  catch (e) { rates = null; }
  return {
    rates,
    months: months.map(r => ({ month: r.m, bookings: r.bookings, nights: r.nights, gmv: Math.round(Number(r.gmv)), revenue: Math.round(Number(r.commission) + Number(r.guest_fee)) })),
    liveListings: live,
    avgNightly: avg.rate ? Math.round(Number(avg.rate)) : null,
    avgNights: avg.nights ? Math.round(Number(avg.nights) * 10) / 10 : null,
    claudeLast30Inr: Math.round(Number(claude) || 0),
    razorpayLast30Inr: Math.round(Number(rz || 0) / 100),
    staff: { monthly: Math.round(Number(staff.s) || 0), count: staff.n || 0 },
    lifetime: { gmv: Math.round(Number(all.gmv)), revenue: Math.round(Number(all.rev)), bookings: all.n }
  };
}

function empId(n) { return 'AER-' + String(n).padStart(4, '0'); }
const clean = (v, n) => v == null ? null : String(v).trim().slice(0, n) || null;
const DEPTS = ['Leadership', 'Operations', 'Support', 'Marketing', 'Tech', 'Finance', 'People', 'Other'];
const TYPES = ['full_time', 'part_time', 'intern', 'contractor'];

async function listEmployees(sql) {
  return safe(sql`SELECT * FROM hr_employees ORDER BY status = 'active' DESC, id`, null);
}
async function saveEmployee(sql, e) {
  const assets = Array.isArray(e.assets) ? e.assets.slice(0, 30).map(a => ({ type: clean(a.type, 40), label: clean(a.label, 80), serial: clean(a.serial, 80),
    given: clean(a.given, 10), returned: clean(a.returned, 10) })).filter(a => a.type || a.label) : [];
  const acc = e.access && typeof e.access === 'object' ? e.access : {};
  const access = { adminRole: clean(acc.adminRole, 40), systems: Array.isArray(acc.systems) ? acc.systems.map(x => clean(x, 40)).filter(Boolean).slice(0, 30) : [] };
  const f = {
    name: clean(e.name, 120), email: clean(e.email, 160), phone: clean(e.phone, 30), title: clean(e.title, 120),
    department: DEPTS.includes(e.department) ? e.department : 'Other', manager_id: Number(e.managerId) || null,
    employment_type: TYPES.includes(e.employmentType) ? e.employmentType : 'full_time',
    join_date: /^\d{4}-\d{2}-\d{2}$/.test(e.joinDate || '') ? e.joinDate : null,
    leave_date: /^\d{4}-\d{2}-\d{2}$/.test(e.leaveDate || '') ? e.leaveDate : null,
    monthly_ctc: e.monthlyCtc === '' || e.monthlyCtc == null ? null : Math.max(0, Number(e.monthlyCtc) || 0),
    location: clean(e.location, 80), status: e.status === 'left' ? 'left' : 'active', notes: clean(e.notes, 2000)
  };
  if (!f.name) { const err = new Error('A name is needed.'); err.status = 400; throw err; }
  if (e.id) {
    const r = await sql`UPDATE hr_employees SET name = ${f.name}, email = ${f.email}, phone = ${f.phone}, title = ${f.title}, department = ${f.department},
      manager_id = ${f.manager_id}, employment_type = ${f.employment_type}, join_date = ${f.join_date}, leave_date = ${f.leave_date}, monthly_ctc = ${f.monthly_ctc},
      location = ${f.location}, status = ${f.status}, notes = ${f.notes}, assets = ${JSON.stringify(assets)}::jsonb, access = ${JSON.stringify(access)}::jsonb, updated_at = now()
      WHERE id = ${Number(e.id)} RETURNING *`;
    if (!r.length) { const err = new Error('Not found.'); err.status = 404; throw err; }
    return r[0];
  }
  const r = (await sql`INSERT INTO hr_employees (name, email, phone, title, department, manager_id, employment_type, join_date, leave_date, monthly_ctc, location, status, notes, assets, access)
    VALUES (${f.name}, ${f.email}, ${f.phone}, ${f.title}, ${f.department}, ${f.manager_id}, ${f.employment_type}, ${f.join_date}, ${f.leave_date}, ${f.monthly_ctc}, ${f.location}, ${f.status}, ${f.notes},
            ${JSON.stringify(assets)}::jsonb, ${JSON.stringify(access)}::jsonb) RETURNING id`)[0];
  return (await sql`UPDATE hr_employees SET emp_id = ${empId(r.id)} WHERE id = ${r.id} RETURNING *`)[0];
}

async function load(sql) {
  const [plan, checklist, structure, costs, growth, done, employees, act, roles] = await Promise.all([
    readSetting(sql, KEYS.plan, null), readSetting(sql, KEYS.checklist, null), readSetting(sql, KEYS.structure, null),
    readSetting(sql, KEYS.costs, null), readSetting(sql, KEYS.growth, null), readSetting(sql, KEYS.compliance, null),
    listEmployees(sql), actuals(sql),
    safe(require('./_roles').all(sql), null)]);
  return {
    // Aerva's live rates (Admin → Rates) unless the plan saved its own.
    plan: Object.assign({}, DEFAULT_PLAN, act.rates || {}, plan || {}),
    checklist: withNewItems(checklist && Array.isArray(checklist.groups) ? checklist : { groups: DEFAULT_CHECKLIST.map(g => ({ group: g.group, items: g.items.map(t => ({ text: t, done: false, owner: '', due: '' })) })) }),
    structure: Array.isArray(structure) ? structure : DEFAULT_STRUCTURE,
    costs: costs && Array.isArray(costs.lines) ? costs : DEFAULT_COSTS,
    growth: growth && Array.isArray(growth.cities) ? Object.assign({}, DEFAULT_GROWTH, growth) : DEFAULT_GROWTH,
    templates: TEMPLATES, compliance: COMPLIANCE, complianceDone: done && typeof done === 'object' ? done : {}, caPack: CA_PACK,
    adminRoles: roles ? Object.values(roles).map(r => ({ key: r.key, label: r.label })) : Object.values(require('./_roles').BUILTIN).map(r => ({ key: r.key, label: r.label })),
    employees, peopleReady: employees !== null, departments: DEPTS, types: TYPES,
    actuals: act
  };
}
async function save(sql, what, value) {
  if (!KEYS[what]) { const e = new Error('Nothing to save.'); e.status = 400; throw e; }
  if (JSON.stringify(value || null).length > 200000) { const e = new Error('Too large.'); e.status = 400; throw e; }
  await writeSetting(sql, KEYS[what], value);
  return { saved: what };
}

module.exports = { load, save, saveEmployee, caPack, DEFAULT_GROWTH, TEMPLATES, COMPLIANCE, CA_PACK, listEmployees, actuals, empId, DEFAULT_PLAN, DEFAULT_CHECKLIST, DEFAULT_STRUCTURE, DEFAULT_COSTS };
