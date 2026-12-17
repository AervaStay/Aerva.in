// /api/_legal.js — who runs Aerva, in one place. Not an endpoint.
//
// AERVA STUDIO LLP was incorporated on 14 Dec 2026 (Form 16, Central
// Registration Centre). Shown on the site footer, the About page, every
// email and the TDS report (owner, 14 Dec 2026). index.html's footer is
// static: change it together with this file.
//
// GSTIN 27ACRFA2035N1Z1 (Maharashtra), approved 17 Dec 2026 on application
// AA2712260935880 of 16 Dec 2026. Built in below; AERVA_GSTIN in Vercel, if
// set, takes its place (e.g. a later registration). index.html's footer
// and its Organization data carry it too: change them together.
const LEGAL = {
  name: 'AERVA STUDIO LLP',
  brand: 'Aerva Stays',
  llpin: 'ADF-0129',
  pan: 'ACRFA2035N',
  tan: 'PNEA64564D',
  gstin: '27ACRFA2035N1Z1',
  gstState: 'Maharashtra',
  incorporated: '2026-12-14',
  // Only the area is shown (owner, 14 Dec 2026); the full registered
  // office is on the incorporation certificate, not in the code.
  officeShown: 'Baner, Pune - 411045, Maharashtra, India',
  city: 'Pune',
  email: 'hello@aerva.in',
  // Social pages for the email footer: none yet. Put a page's address in
  // and it appears under every email, as a link.
  social: { Instagram: '', Facebook: '', YouTube: '', X: '' }
};
function gstin() {
  const g = String(process.env.AERVA_GSTIN || LEGAL.gstin || '').trim().toUpperCase();
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g) ? g : null;
}
// One line, for footers: "Aerva Stays is operated by AERVA STUDIO LLP, Pune."
// No LLPIN in footers and emails (owner, 14 Dec 2026); it stays on the
// About page's company details.
function line() {
  const g = gstin();
  return `${LEGAL.brand} is operated by ${LEGAL.name}, ${LEGAL.city}${g ? ' · GSTIN ' + g : ''}.`;
}
module.exports = { LEGAL, gstin, line };
