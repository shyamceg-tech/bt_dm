import { NextResponse, after } from "next/server";

/**
 * /api/bigin — BlueTick 2026
 *
 * Receives every website form submission and pushes it to Zoho Bigin.
 *
 * 2026 lead-funnel additions:
 *   - reCAPTCHA v3 verification (fail-open when RECAPTCHA_SECRET_KEY unset, so
 *     the route keeps working before keys are provisioned).
 *   - Returns the created Bigin record `id` so the front-end can UPDATE the
 *     same record once the pop-up details are filled (no duplicate lead).
 *   - `action: "update"` + `id` → PATCHes an existing record with the extra
 *     pop-up fields (Online/Offline, Center, preferred date & time, Meet slot).
 *   - All extra detail is folded into the Description text field so it works
 *     regardless of which custom fields exist in the Bigin schema.
 */

const ZOHO_BASE = "https://www.zohoapis.in/bigin/v2/Contacts";

/* ---------------------------------------------------------------------------
   reCAPTCHA v3 — verify the token server-side. Returns true when verification
   passes OR when captcha isn't configured (fail-open). Returns false only when
   a secret IS configured and the token is missing/invalid/low-score.
--------------------------------------------------------------------------- */
async function verifyRecaptcha(token, expectedAction) {
  const secret = process.env.RECAPTCHA_SECRET_KEY;
  if (!secret) return true; // not configured yet → allow
  if (!token) return false; // configured but no token → block

  try {
    const params = new URLSearchParams({ secret, response: token });
    const res = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    const data = await res.json();
    const minScore = Number(process.env.RECAPTCHA_MIN_SCORE || "0.5");

    if (!data.success) return false;
    if (typeof data.score === "number" && data.score < minScore) return false;
    /* Action match is advisory — only enforce when both are present. */
    if (expectedAction && data.action && data.action !== expectedAction) {
      return false;
    }
    return true;
  } catch (e) {
    console.error("⚠️ reCAPTCHA verify error (failing open):", e);
    return true; // don't lose a real lead over a captcha outage
  }
}

/* ---------------------------------------------------------------------------
   Zoho access token refresh (unchanged behaviour).
--------------------------------------------------------------------------- */
async function getZohoAccessToken() {
  const tokenRes = await fetch(
    `https://accounts.zoho.in/oauth/v2/token?refresh_token=${process.env.ZOHO_REFRESH_TOKEN}&client_id=${process.env.ZOHO_CLIENT_ID}&client_secret=${process.env.ZOHO_CLIENT_SECRET}&grant_type=refresh_token`,
    { method: "POST" }
  );
  const tokenData = await tokenRes.json();
  return tokenData.access_token;
}

/* ---------------------------------------------------------------------------
   BlueTick CRM — forward every accepted body to the CRM's intake as well.
   The CRM decides what to keep (hire/franchisee are skipped there).
   Contract: BT_CRM repo, docs/site-changes.md.

   A lead must never be lost between here and the CRM, so this is not a single
   fire-and-forget call:
     - it STARTS the moment the captcha passes, in parallel with Zoho, so a Zoho
       failure or slow reply can't stop it, and the visitor waits for neither;
     - the function is held open (after + maxDuration) until it has finished,
       instead of being cut off when the response goes out;
     - a failed or timed-out attempt is retried (the CRM recognises a retry by
       its forwardId and never counts it twice);
     - if every attempt fails it logs CRM_LEAD_NOT_DELIVERED with the name and
       number, which is searchable in Vercel logs; the lead is still in Bigin.
--------------------------------------------------------------------------- */
export const maxDuration = 60;

const CRM_ATTEMPTS = [0, 2_000, 5_000]; // wait before each attempt, ms
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function forwardToCrm(body) {
  // Newsletter signups carry only an email — not a lead, and the CRM would
  // refuse them for having no mobile.
  if (body.formType === "newsletter") return;

  const url = process.env.CRM_INTAKE_URL;
  const key = process.env.CRM_INTAKE_KEY;
  if (!url || !key) {
    console.error("🚨 CRM_NOT_CONFIGURED — lead not sent to the CRM:", body.name, body.mobile);
    return;
  }

  let payload;
  try {
    payload = JSON.stringify({
      ...body,
      // Same on every retry, so the CRM can tell a retry from a second enquiry.
      forwardId: crypto.randomUUID(),
      // This repo is bluetickacademy.com → the Digital Marketing pipeline.
      page: process.env.CRM_PAGE || "DM",
    });
  } catch (e) {
    console.error("🚨 CRM_LEAD_NOT_DELIVERED (unreadable body)", body?.name, body?.mobile, e);
    return;
  }

  for (const wait of CRM_ATTEMPTS) {
    if (wait) await sleep(wait);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": key },
        body: payload,
        signal: AbortSignal.timeout(12_000),
      });
      const text = await res.text();
      if (res.ok) {
        console.log("📥 CRM intake:", res.status, text);
        return;
      }
      console.error("⚠️ CRM intake refused a lead", res.status, text);
      // A 4xx (other than "slow down"/"timed out") means this body will never be
      // accepted, so retrying only delays the alarm.
      if (res.status < 500 && res.status !== 429 && res.status !== 408) break;
    } catch (e) {
      console.error("⚠️ CRM intake unreachable", e);
    }
  }
  console.error("🚨 CRM_LEAD_NOT_DELIVERED", body.name, body.mobile, body.formType || "", body.action || "");
}

/* Build a single human-readable Description string from all known fields, so
   the team sees the full enquiry in Bigin even without dedicated custom
   fields for preferred date/time and the Meet slot. */
function buildDescription(body) {
  const parts = [];
  if (body.learningMode) parts.push(`Mode: ${body.learningMode}`);
  if (body.center) parts.push(`Center: ${body.center}`);
  if (body.preferredDate) parts.push(`Preferred date: ${body.preferredDate}`);
  if (body.preferredTime) parts.push(`Preferred time: ${body.preferredTime}`);
  if (body.role) parts.push(`Intent: ${body.role}`);
  if (body.siteLocation) parts.push(`Site: ${body.siteLocation}`);
  if (body.pageSource) parts.push(`Page: ${body.pageSource}`);
  if (body.gAdsCampaign) parts.push(`Campaign: ${body.gAdsCampaign}`);
  if (body.gAdsAdGroup) parts.push(`Ad group: ${body.gAdsAdGroup}`);
  if (body.gAdsKeyword) parts.push(`Keyword: ${body.gAdsKeyword}`);
  if (body.matchType) parts.push(`Match: ${body.matchType}`);
  /* Bigin keeps one click-id field, so it still gets whichever exists — as it
     did before the CRM started taking gclid / gbraid / wbraid separately. */
  const clickId = body.gclid || body.gbraid || body.wbraid;
  if (clickId) parts.push(`GCLID: ${clickId}`);
  if (body.meetScheduled && body.meetDateTime) {
    parts.push(`Google Meet booked: ${body.meetDateTime}`);
    if (body.meetLink) parts.push(`Meet link: ${body.meetLink}`);
    if (body.studentEmail) parts.push(`Student email: ${body.studentEmail}`);
  }
  if (body.formPosition) parts.push(`Source: ${body.formPosition}`);
  return parts.join(" | ");
}

export async function POST(req) {
  try {
    const body = await req.json();
    console.log("✅ Received Form Data:", body);

    // ✅ 0. reCAPTCHA gate
    const human = await verifyRecaptcha(
      body.recaptchaToken,
      body.recaptchaAction
    );
    if (!human) {
      console.warn("🤖 reCAPTCHA rejected submission");
      return NextResponse.json(
        { success: false, error: "Captcha verification failed" },
        { status: 400 }
      );
    }

    // ✅ 0b. Copy to the BlueTick CRM once the response is sent — after the
    //    captcha gate (spam stops here) and whether or not Bigin succeeds
    //    (Bigin being down is exactly when the CRM copy matters). Started now,
    //    in parallel with Zoho; after() keeps the function alive until it is done.
    const crmCopy = forwardToCrm(body);
    after(() => crmCopy);

    // ✅ 1. Zoho access token
    const accessToken = await getZohoAccessToken();
    if (!accessToken) {
      console.error("❌ Token Refresh Failed");
      return NextResponse.json(
        { success: false, error: "Failed to refresh Zoho access token" },
        { status: 500 }
      );
    }

    // -------------------------------------------------------------------
    // ✅ 2. UPDATE path — pop-up details for an already-created lead.
    //    Adds Online/Offline, Center, preferred date & time, Meet slot to
    //    the existing record so we never create a duplicate.
    // -------------------------------------------------------------------
    if (body.action === "update" && body.id) {
      const updateRecord = {
        Learning_Mode: body.learningMode || "",
        Center: body.center || "",
        Description: buildDescription(body),
      };
      /* The optional email from the details step. Only when given, so an
         update without one never blanks an address Bigin already holds. */
      if (body.email) updateRecord.Email = body.email;
      /* Re-assert the site (Indiranagar/Hoodi) in case the create POST missed
         it; harmless when it already matches. Only when present, so we never
         blank it. */
      if (body.siteLocation) updateRecord.Website = body.siteLocation;

      const updatePayload = { data: [updateRecord] };

      const upRes = await fetch(`${ZOHO_BASE}/${body.id}`, {
        method: "PUT",
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(updatePayload),
      });
      const upResult = await upRes.json();
      console.log("📨 Zoho Update Response:", upResult);

      if (upResult?.data?.[0]?.code === "SUCCESS") {
        return NextResponse.json({ success: true, id: body.id });
      }
      return NextResponse.json(
        { success: false, error: upResult },
        { status: 400 }
      );
    }

    // -------------------------------------------------------------------
    // ✅ 3. CREATE path — identify form type (unchanged routing).
    // -------------------------------------------------------------------
    const formType = body.formType || "default";

    let leadSource = "Website Form";
    let leadSourceDetail = "Website Learning Form";

    if (formType === "hire") {
      leadSource = "Hire From Us";
      leadSourceDetail = "Hire From Us Form";
    }
    if (formType === "franchisee") {
      leadSource = "Franchisee Enquiry";
      leadSourceDetail = "Franchisee Enquiry Form";
    }
    if (formType === "newsletter") {
      leadSource = "Newsletter Signup";
      leadSourceDetail = "Website Footer Newsletter";
      body.name = (body.email && body.email.split("@")[0]) || "Subscriber";
    }

    /* Paid-search attribution: a lead that arrived via a Google Ads click
       (gclid / utm) is sourced as "Google Ads". We only override the generic
       learning-form source — Hire / Franchisee / Newsletter keep their own
       source so those funnels stay distinct in Bigin. The page the visitor
       came from (Near Me, Online, …) is carried separately in Page_Source. */
    if (body.isGoogleAds && (formType === "default" || !formType)) {
      leadSource = "Google Ads";
      leadSourceDetail = body.pageSource
        ? `Google Ads — ${body.pageSource}`
        : "Google Ads";
    }

    let description = buildDescription(body);
    if (formType === "hire") {
      description = `Hire enquiry from ${body.name} - ${body.company || ""}`;
    } else if (formType === "franchisee") {
      description = `Franchise enquiry from ${body.name} - ${body.location || ""}`;
    } else if (formType === "newsletter") {
      description = `Newsletter signup from ${body.email}`;
    }

    const record = {
      Last_Name: body.name || "Lead",
      Email: body.email || "",
      Phone: body.mobile || "",
      Center: body.center || "",
      Learning_Mode: body.learningMode || "",
      Company_Name: body.company || "",
      Location: body.location || "",
      Form_Type: formType,
      Lead_Source: leadSource,
      Lead_Source_Detail: leadSourceDetail,
      Description: description,
    };

    /* Which physical site the lead came from (Indiranagar vs Hoodi). `Website`
       is a STANDARD Bigin Contacts field, so — unlike the custom attribution
       fields below — it can be set directly without BIGIN_ATTRIBUTION_FIELDS.
       Only set when present so non-page submits don't blank an existing value. */
    if (body.siteLocation) {
      record.Website = body.siteLocation;
    }

    /* Page + Google Ads attribution as dedicated custom fields.
       IMPORTANT: Zoho REJECTS the whole record if you send an api_name that
       doesn't exist in the module. So these structured keys are OFF by default
       — the same data already rides along in `Description` (see buildDescription),
       which always works. Once the team creates the custom fields in Bigin (see
       setup steps) and sets BIGIN_ATTRIBUTION_FIELDS=1, the structured columns
       light up with no code change. Adjust the api_names below if Bigin
       generated different ones (e.g. a numeric suffix). */
    if (process.env.BIGIN_ATTRIBUTION_FIELDS === "1") {
      record.Page_Source = body.pageSource || "";
      record.Campaign_Name = body.gAdsCampaign || "";
      record.Ad_Group_Name = body.gAdsAdGroup || "";
      record.Keyword = body.gAdsKeyword || "";
      record.GCLID = body.gclid || body.gbraid || body.wbraid || "";
    }

    const payload = { data: [record] };

    console.log("📦 Payload to Zoho:", JSON.stringify(payload, null, 2));

    const zohoRes = await fetch(ZOHO_BASE, {
      method: "POST",
      headers: {
        Authorization: `Zoho-oauthtoken ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const result = await zohoRes.json();
    console.log("📨 Zoho Response:", result);

    if (result?.data?.[0]?.code === "SUCCESS") {
      return NextResponse.json({
        success: true,
        id: result.data[0].details?.id || null,
        message: "Lead successfully added to Zoho Bigin",
      });
    }

    return NextResponse.json({ success: false, error: result }, { status: 400 });
  } catch (err) {
    console.error("🔥 Server Error:", err);
    return NextResponse.json(
      { success: false, error: err.message },
      { status: 500 }
    );
  }
}
