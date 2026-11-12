/**
 * leadFunnel.js — BlueTick 2026 Refresh
 *
 * Tiny custom-event bus that connects the many lead forms scattered across the
 * site to the single global <LeadFunnel> island (mounted once in layout.js).
 *
 * Why an event bus instead of context/props:
 *   - The forms live in different client islands (Hero, MiniForm ×N, landing
 *     hero forms). Threading a shared opener through all of them — and through
 *     the RSC boundaries between them — would force more components client-side
 *     and bloat the bundle.
 *   - This mirrors the existing ModalRoot delegation pattern already used on
 *     the site, so it's idiomatic here.
 *
 * Flow:
 *   1. A form captures name + phone and POSTs to Zoho immediately (so the lead
 *      is saved even if the pop-up is abandoned — brief §3).
 *   2. On success it calls `openLeadFunnel({ leadId, name, mobile, ... })`.
 *   3. <LeadFunnel> hears the event, opens the details pop-up, and on
 *      completion shows the Thank-You screen.
 */

export const LEAD_FUNNEL_EVENT = 'bluetick:lead-captured';

/**
 * Build the Enhanced-Conversions `user_data` object for Google Ads, in the
 * canonical shape Google's User-Provided Data accepts (phone in E.164, name
 * split into first/last, optional email). Returns `undefined` if there's
 * nothing matchable, and omits any field we don't have — Google prefers a
 * missing key over an empty string. GTM hashes (SHA-256) client-side before
 * anything leaves the browser, so we push the plain values here.
 *
 * @param {object} detail
 * @returns {object|undefined}
 */
function buildUserData(detail) {
  const userData = {};

  /* Google needs full E.164 (+91…) to match. The same normalisation as the
     CRM's upload (lib/stageRules.ts phoneKey), so the tag and the nightly
     upload hash the same string: digits only, a trunk 0 or a leading 91
     dropped, and what remains must be a 10-digit Indian mobile — anything else
     is left out rather than sent malformed. */
  const phone = indianMobile(detail?.mobile);
  if (phone) userData.phone_number = phone;

  /* Trimmed and lower-cased. Google normalises too, but doing it here means
     the tag and the CRM upload can never disagree about the address. */
  const email = String(detail?.email || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) userData.email = email;

  /* "First Last" → {first_name, last_name}. Single-word names just set
     first_name. Both fields improve the Enhanced-Conversions match rate. */
  const nameParts = String(detail?.name || '').trim().split(/\s+/).filter(Boolean);
  if (nameParts.length) {
    userData.address = { first_name: nameParts[0] };
    if (nameParts.length > 1) {
      userData.address.last_name = nameParts.slice(1).join(' ');
    }
  }

  return Object.keys(userData).length ? userData : undefined;
}

/** "+91" + 10 digits, or null. 9876543210, 09876543210 and +91 98765-43210 agree. */
function indianMobile(raw) {
  let digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

/* Transaction ids already announced on this page. One confirmed submission is
   one conversion: a second call for the same lead (a double-tapped button, a
   re-render) pushes nothing. */
const announced = new Set();

/**
 * The Order ID for the website conversion. The Bigin record id when the route
 * returned one (it is unique per enquiry); otherwise a random id, which still
 * makes each submission distinct.
 */
function transactionIdFor(detail) {
  if (detail?.leadId) return `bt-${detail.leadId}`;
  const rand =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `bt-${rand}`;
}

/**
 * @param {object} detail
 * @param {string} [detail.leadId]        Zoho Bigin record id from the initial
 *                                        POST (used to UPDATE, not duplicate).
 * @param {string} detail.name
 * @param {string} detail.mobile
 * @param {string} [detail.email]         Optional; carried into `user_data`
 *                                        when a form collects it (future-proof).
 * @param {string} [detail.formPosition]  Funnel source label.
 */
export function openLeadFunnel(detail) {
  if (typeof window === 'undefined') return;

  /* Announce the lead to GTM at the SAME funnel moment the old "Register"
     click conversion fired: the instant name + phone are saved to Zoho. GTM
     fires the Google Ads conversion (AW-16978463601 / b123CO-9hbkaEPGW-58_)
     and GA4 `generate_lead` off this `lead_captured` event — robust to the
     deferred GTM load (the push queues and replays once GTM boots) and
     immune to button-copy changes. Fired here, in the shared opener, so it
     covers every enrollment form (home Hero/Mini + all 6 landing heroes)
     and nothing else (franchise/hire/newsletter never call this).

     `user_data` rides on the SAME push so GTM's User-Provided Data variable
     can read it for Enhanced Conversions for Leads — sent via the data layer
     (Google's recommended method) rather than scraped from the DOM, so it's
     immune to the dynamic useId() field IDs and works even after the form
     unmounts behind the details pop-up. */
  /* Only ever called from a form's success branch (the lead is saved), so this
     push IS the confirmed submission. GTM's website conversion fires on it
     and nothing else, with `transaction_id` as its Order ID. */
  const transactionId = transactionIdFor(detail);
  if (!announced.has(transactionId)) {
    announced.add(transactionId);
    /* Tracking must never cost a lead: the enquiry is already saved, and a
       broken dataLayer (another script replacing it) must not stop the
       details pop-up below from opening. */
    try {
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push({
        event: 'lead_captured',
        form_position: detail?.formPosition || 'website',
        transaction_id: transactionId,
        user_data: buildUserData(detail),
      });
    } catch (e) {
      console.error('lead_captured push failed', e);
    }
  }

  window.dispatchEvent(new CustomEvent(LEAD_FUNNEL_EVENT, { detail }));
}
