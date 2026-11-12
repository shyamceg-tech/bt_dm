/**
 * attribution.js — BlueTick 2026
 *
 * Captures *where a lead came from* so it lands in Zoho Bigin with:
 *   - Page Source   — which page the visitor was on (Near Me, Online, …)
 *   - Lead Source   — "Google Ads" when the visit is a paid-search click
 *   - Campaign / Ad group / Keyword — pulled from the Google Ads URL params
 *   - GCLID         — the click id (handy for offline-conversion imports)
 *
 * How the data arrives in the URL
 * --------------------------------
 * Google Ads is configured (see the README steps the user was given) with a
 * Final-URL-suffix / tracking template that appends ValueTrack + UTM params:
 *
 *   ?utm_source=google&utm_medium=cpc
 *   &utm_campaign={_campaign}&utm_content={_adgroup}&utm_term={keyword}
 *   &matchtype={matchtype}&device={device}&gclid={gclid}
 *
 * (campaign/ad-group *names* come from manual custom-parameter values set per
 *  campaign/ad group, since ValueTrack only exposes their numeric ids.)
 *
 * Performance
 * -----------
 * Pure synchronous work: read `location`, parse the query string, touch
 * `sessionStorage`. No network, no render cost, no added critical JS. Runs once
 * per page view from a `null`-rendering client component, so it never blocks
 * paint or LCP.
 *
 * First-touch wins
 * ----------------
 * The paid-click params only exist on the *landing* URL. If the visitor then
 * navigates to another page (where the params are gone) and submits there, we
 * must not lose the original attribution — so the first paid click captured in
 * a session is kept for the rest of that session.
 */

const STORAGE_KEY = 'bt_attr';

/* Friendly, human-readable names for the known ad landing pages. Anything not
   listed falls back to a title-cased version of the URL slug. */
const PAGE_SOURCE_MAP = {
  '/': 'Home',
  '/digital-marketing-course-near-me': 'Near Me',
  '/digital-marketing-course-online': 'Online',
  '/digital-marketing-course-with-placement-bangalore': 'Placement Bangalore',
  '/best-digital-marketing-course-in-bangalore': 'Best Course',
  '/digital-marketing-training-in-bangalore': 'Training Bangalore',
  '/digital-marketing-course-fees-bangalore': 'Fees Bangalore',
};

function friendlyPage(pathname) {
  if (!pathname) return 'Home';
  let clean = pathname.replace(/\/+$/, '') || '/';
  /* Strip the location prefix so a Hoodi page resolves to the SAME intent name
     as its Indiranagar twin (e.g. /hoodi/...-online → "Online"). The location
     itself is captured separately by friendlyLocation(). */
  clean = clean.replace(/^\/hoodi(?=\/|$)/, '') || '/';
  if (PAGE_SOURCE_MAP[clean]) return PAGE_SOURCE_MAP[clean];
  const slug = clean.split('/').filter(Boolean).pop();
  if (!slug) return 'Home';
  return slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/* Which physical site/centre the visitor landed on. Hoodi pages live under
   /hoodi/...; everything else is the main Indiranagar site. Lands in the Bigin
   "Website" field so the team can tell Indiranagar leads from Hoodi leads. */
function friendlyLocation(pathname) {
  if (pathname && /^\/hoodi(\/|$)/.test(pathname)) return 'Hoodi';
  return 'Indiranagar';
}

/* ── Click ids that outlive the session ──────────────────────────────────
   gclid / gbraid / wbraid also go into a first-party cookie and localStorage
   for 90 days (Google's click window), so a visitor who clicks an ad, leaves,
   and comes back days later to submit still carries the click to the CRM.
   The newest click replaces the older one as a set: a fresh gbraid clears an
   old gclid rather than mixing two clicks. Either store may be blocked; each
   is tried on its own and failure is silent. */
const CLICK_KEY = 'bt_click';
const CLICK_MAX_AGE_S = 90 * 24 * 60 * 60;

function saveClickIds(ids) {
  const value = JSON.stringify({ ...ids, at: Date.now() });
  try {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${CLICK_KEY}=${encodeURIComponent(value)}; Max-Age=${CLICK_MAX_AGE_S}; Path=/; SameSite=Lax${secure}`;
  } catch {
    /* cookies blocked */
  }
  try {
    localStorage.setItem(CLICK_KEY, value);
  } catch {
    /* storage blocked */
  }
}

function readClickIds() {
  const fresh = (raw) => {
    try {
      const v = raw ? JSON.parse(raw) : null;
      return v && Date.now() - Number(v.at || 0) < CLICK_MAX_AGE_S * 1000 ? v : null;
    } catch {
      return null;
    }
  };
  let fromCookie = null;
  try {
    const m = document.cookie.match(new RegExp('(?:^|; )' + CLICK_KEY + '=([^;]*)'));
    fromCookie = fresh(m ? decodeURIComponent(m[1]) : null);
  } catch {
    /* ignore */
  }
  let fromStorage = null;
  try {
    fromStorage = fresh(localStorage.getItem(CLICK_KEY));
  } catch {
    /* ignore */
  }
  /* Whichever is newer — they only differ if one store was cleared. */
  const pick = [fromCookie, fromStorage].filter(Boolean).sort((a, b) => b.at - a.at)[0];
  return pick || null;
}

/**
 * Read the current URL's marketing params and persist them (first-touch) for
 * the session. Safe to call on every page view — it self-guards.
 */
export function captureAttribution() {
  if (typeof window === 'undefined') return;
  try {
    const p = new URLSearchParams(window.location.search);

    /* gclid (standard), plus gbraid/wbraid for iOS app/web conversions — kept
       as three fields, because the Google Ads conversion upload's Click ID
       column accepts a gclid only. (Bigin still gets whichever one exists.) */
    const gclid = p.get('gclid') || '';
    const gbraid = p.get('gbraid') || '';
    const wbraid = p.get('wbraid') || '';
    if (gclid || gbraid || wbraid) saveClickIds({ gclid, gbraid, wbraid });
    const utmSource = (p.get('utm_source') || '').toLowerCase();
    const utmMedium = (p.get('utm_medium') || '').toLowerCase();

    const isGoogleAds =
      !!(gclid || gbraid || wbraid) ||
      utmSource === 'google' ||
      /cpc|ppc|paidsearch|paid/.test(utmMedium);

    const record = {
      pageSource: friendlyPage(window.location.pathname),
      siteLocation: friendlyLocation(window.location.pathname),
      isGoogleAds,
      gAdsCampaign: p.get('utm_campaign') || '',
      gAdsAdGroup: p.get('utm_content') || p.get('utm_adgroup') || '',
      gAdsKeyword: p.get('utm_term') || p.get('keyword') || '',
      matchType: p.get('matchtype') || '',
      device: p.get('device') || '',
      gclid,
      gbraid,
      wbraid,
    };

    const prevRaw = sessionStorage.getItem(STORAGE_KEY);
    const prev = prevRaw ? JSON.parse(prevRaw) : null;

    /* First-touch wins: if we already captured a paid click this session and
       this page view is NOT itself a fresh paid click, keep the original. */
    if (prev && prev.isGoogleAds && !isGoogleAds) return;

    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {
    /* sessionStorage can throw in private mode / blocked storage — never let
       attribution break a page or a form submit. */
  }
}

/**
 * Return the stored, payload-ready attribution object to merge into a Bigin
 * submission. Falls back to the current page name when nothing was captured.
 * @returns {object}
 */
export function getAttribution() {
  if (typeof window === 'undefined') return {};
  let record = null;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) record = JSON.parse(raw);
  } catch {
    /* ignore */
  }
  if (!record) {
    record = {
      pageSource: friendlyPage(window.location?.pathname),
      siteLocation: friendlyLocation(window.location?.pathname),
    };
  }
  /* This session's own click wins; otherwise the newest stored one from the
     last 90 days. Always strings — an absent id is "", never undefined. */
  const own = record.gclid || record.gbraid || record.wbraid;
  const stored = own ? null : readClickIds();
  const src = own ? record : stored || {};
  return {
    ...record,
    gclid: String(src.gclid || ''),
    gbraid: String(src.gbraid || ''),
    wbraid: String(src.wbraid || ''),
  };
}
