import {randomUUID} from "node:crypto";
import {setGlobalOptions} from "firebase-functions";
import {onRequest} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {initializeApp} from "firebase-admin/app";
import {
  DocumentReference,
  FieldValue,
  Firestore,
  getFirestore,
} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import Stripe from "stripe";

// For cost control, you can set the maximum number of containers that can be
// running at the same time. This helps mitigate the impact of unexpected
// traffic spikes by instead downgrading performance. This limit is a
// per-function limit. You can override the limit for each function using the
// `maxInstances` option in the function's options, e.g.
// `onRequest({ maxInstances: 5 }, (req, res) => { ... })`.
// NOTE: setGlobalOptions does not apply to functions using the v1 API. V1
// functions should each use functions.runWith({ maxInstances: 10 }) instead.
// In the v1 API, each function can only serve one request per container, so
// this will be the maximum concurrent request count.
setGlobalOptions({maxInstances: 10});

initializeApp();
const stripeSecretParam = defineSecret("STRIPE_SECRET_KEY");
const stripeWebhookSecretParam = defineSecret("STRIPE_WEBHOOK_SECRET");
const gmailSendClientIdParam = defineSecret("GMAIL_SEND_CLIENT_ID");
const gmailSendClientSecretParam = defineSecret("GMAIL_SEND_CLIENT_SECRET");
const gmailSendRefreshTokenParam = defineSecret("GMAIL_SEND_REFRESH_TOKEN");
const gmailSendFromParam = defineSecret("GMAIL_SEND_FROM");
const gmailSpeakerSendClientIdParam = defineSecret(
  "GMAIL_SPEAKER_SEND_CLIENT_ID",
);
const gmailSpeakerSendClientSecretParam = defineSecret(
  "GMAIL_SPEAKER_SEND_CLIENT_SECRET",
);
const gmailSpeakerSendRefreshTokenParam = defineSecret(
  "GMAIL_SPEAKER_SEND_REFRESH_TOKEN",
);
const gmailSpeakerSendFromParam = defineSecret("GMAIL_SPEAKER_SEND_FROM");
const gmailUpdatesSendClientIdParam = defineSecret(
  "GMAIL_UPDATES_SEND_CLIENT_ID",
);
const gmailUpdatesSendClientSecretParam = defineSecret(
  "GMAIL_UPDATES_SEND_CLIENT_SECRET",
);
const gmailUpdatesSendRefreshTokenParam = defineSecret(
  "GMAIL_UPDATES_SEND_REFRESH_TOKEN",
);
const gmailUpdatesSendFromParam = defineSecret("GMAIL_UPDATES_SEND_FROM");
const EMAILER_FROM_ADDRESS = "updates@tbs-zermatt.org";
const stripeInvoiceTemplateId = "inrtem_1U0L26J1nXZVJIUSnNARAePJ";
const stripeInvoicePriceId = "price_1TnIigJ1nXZVJIUS4KTefGCf";

/**
 * Picks the best available guest email field from Firestore data.
 * @param {Record<string, unknown>} data Firestore guest item data.
 * @return {string} A validated email string or empty string.
 */
function pickGuestEmail(data: Record<string, unknown>): string {
  const candidates = [
    data["E-mail"],
    data.Email,
    data.email,
    data.guestEmail,
    data["E mail"],
  ];
  for (const value of candidates) {
    const email = String(value || "").trim();
    if (email.includes("@")) return email;
  }
  return "";
}

/**
 * Picks the best available guest display name from Firestore data.
 * Falls back to email local-part if no explicit name exists.
 * @param {Record<string, unknown>} data Firestore guest item data.
 * @param {string} email Guest email (optional fallback source).
 * @return {string} Guest display name.
 */
function pickGuestName(data: Record<string, unknown>, email: string): string {
  const fullNameCandidates = [
    data.name,
    data.Name,
    data.fullName,
    data["Full name"],
    data["Guest name"],
  ];
  for (const value of fullNameCandidates) {
    const v = String(value || "").trim();
    if (v) return v;
  }

  const first = String(
    data.firstName ||
      data.firstname ||
      data["First name"] ||
      data.Firstname ||
      ""
  ).trim();
  const last = String(
    data.lastName ||
      data.lastname ||
      data["Last name"] ||
      data.Lastname ||
      ""
  ).trim();
  const combined = `${first} ${last}`.trim();
  if (combined) return combined;

  const mail = String(email || "").trim();
  if (mail.includes("@")) return mail.split("@")[0];
  return "Guest";
}

/**
 * Creates a YYMMDD prefix used in guest log lines.
 * @return {string} Date prefix such as 260505.
 */
function guestLogPrefixYyMmDd(): string {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

/**
 * First log line when a guest applies via the public registration form.
 * @return {string} e.g. `260522: Application received`.
 */
function guestLogApplicationReceivedLine(): string {
  return `${guestLogPrefixYyMmDd()}: Application received`;
}

/**
 * Log line after invitation e-mail is sent from the guest workflow.
 * @return {string} e.g. `260802: Invitation emailed to guest.`
 */
function guestLogInvitationEmailedLine(): string {
  return `${guestLogPrefixYyMmDd()}: Invitation emailed to guest.`;
}

/**
 * Escape text for safe insertion into HTML e-mail templates.
 * @param {string} text Raw text.
 * @return {string} Escaped HTML text.
 */
function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Read tbs/Settings (event fields) plus Zermatt site settings.
 * Eventdates / Current event / Allevents live on the parent document.
 * @param {Firestore} db Firestore instance.
 * @return {Promise<Record<string, unknown>>} Settings fields.
 */
async function loadTbsSettingsData(
  db: Firestore,
): Promise<Record<string, unknown>> {
  const destSnap = await db
    .collection("tbs")
    .doc("Settings")
    .collection("Zermatt")
    .doc("Zermatt")
    .get();
  const parentSnap = await db.collection("tbs").doc("Settings").get();
  const dest = (destSnap.exists ? destSnap.data() : null) || {};
  const parent = (parentSnap.exists ? parentSnap.data() : null) || {};
  const out: Record<string, unknown> = {...dest};
  const eventKeys = [
    "Current event",
    "currentEvent",
    "Current Event",
    "CURRENT EVENT",
    "Allevents",
    "All events",
    "allEvents",
    "AllEvents",
    "ALL EVENTS",
    "Eventdates",
    "Event dates",
    "EventDates",
    "eventdates",
  ];
  for (let i = 0; i < eventKeys.length; i++) {
    const k = eventKeys[i];
    if (Object.prototype.hasOwnProperty.call(parent, k) &&
      parent[k] != null) {
      out[k] = parent[k];
    }
  }
  return out;
}

/**
 * Current event label from Settings data.
 * @param {Record<string, unknown>} data Settings fields.
 * @return {string} Current event or empty.
 */
function currentEventFromSettingsData(
  data: Record<string, unknown>,
): string {
  const keys = [
    "Current event",
    "currentEvent",
    "Current Event",
    "CURRENT EVENT",
  ];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      const v = String(data[key] || "").trim();
      if (v) return v;
    }
  }
  return "";
}

/**
 * From Eventdates, pick the string that starts with Current event, then
 * return only the part after the first comma (trimmed).
 * @param {Record<string, unknown>} data Settings fields.
 * @param {string} currentEvent Current event label.
 * @return {string} Dates portion or empty.
 */
function eventDatesAfterCommaForCurrentEvent(
  data: Record<string, unknown>,
  currentEvent: string,
): string {
  const current = String(currentEvent || "").trim();
  if (!current) return "";
  const raw =
    data.Eventdates ??
    data["Event dates"] ??
    data.EventDates ??
    data.eventdates;
  const list: string[] = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const s = String(raw[i] != null ? raw[i] : "").trim();
      if (s) list.push(s);
    }
  } else if (raw && typeof raw === "object") {
    const vals = Object.values(raw as Record<string, unknown>);
    for (let i = 0; i < vals.length; i++) {
      const s = String(vals[i] != null ? vals[i] : "").trim();
      if (s) list.push(s);
    }
  } else if (raw != null && String(raw).trim()) {
    list.push(String(raw).trim());
  }
  let chosen = "";
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (
      s === current ||
      s.indexOf(current + ",") === 0 ||
      s.indexOf(current + " ,") === 0 ||
      s.indexOf(current) === 0
    ) {
      chosen = s;
      break;
    }
  }
  if (!chosen) return "";
  const comma = chosen.indexOf(",");
  if (comma < 0) return "";
  return chosen.slice(comma + 1).trim();
}

const FIRESTORE_TBS_PRESET_VALUE_FIELD = "Value";
const FIRESTORE_TBS_PRESET_TOPIC_FIELD = "Topic";

/**
 * `Topic` on a pre-set value document. May contain `{{ }}` tags.
 * @param {Record<string, unknown>} data Pre-set document fields.
 * @return {string} Topic template, or empty.
 */
function presetTopicFromData(data: Record<string, unknown>): string {
  const raw = data[FIRESTORE_TBS_PRESET_TOPIC_FIELD];
  return raw != null ? String(raw) : "";
}

/**
 * Location pre-set parent: `tbs/Pre-sets/{location}/{location}`.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Location id.
 * @return {DocumentReference} Location pre-set document.
 */
function tbsPresetsLocationDocRef(
  db: Firestore,
  location: string,
): DocumentReference {
  const loc = String(location || "").trim();
  return db.collection("tbs").doc("Pre-sets").collection(loc).doc(loc);
}

/**
 * One pre-set string:
 * `tbs/Pre-sets/{location}/{location}/{field}/{field}` field `Value`.
 * @param {Firestore} db Firestore instance.
 * @param {string} fieldName Subcollection and document id.
 * @param {string=} location Location id. Defaults to Zermatt.
 * @return {DocumentReference} Value document.
 */
function tbsPresetValueDocRef(
  db: Firestore,
  fieldName: string,
  location?: string,
): DocumentReference {
  const field = String(fieldName || "").trim();
  const loc = String(location || "Zermatt").trim() || "Zermatt";
  return tbsPresetsLocationDocRef(db, loc).collection(field).doc(field);
}

/**
 * `tbs/Pre-sets/{location}/{location}/{field}/{field}`.
 * @param {string} location Event location id.
 * @param {string} fieldName Pre-set field name.
 * @return {string} Document path for error text.
 */
function presetValueDocPath(location: string, fieldName: string): string {
  const loc = String(location || "").trim();
  const field = String(fieldName || "").trim();
  return "tbs/Pre-sets/" + loc + "/" + loc + "/" + field + "/" + field;
}

/**
 * Load guest invitation HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Guest invitation/
 * Guest invitation `Value`.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadGuestInvitationHtml(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(db, "Guest invitation", loc).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * HTML from a Pre-sets field that may be a string or `{html|body|HTML}`.
 * @param {unknown} raw Firestore field value.
 * @return {string} HTML template string.
 */
function presetHtmlFromField(raw: unknown): string {
  if (raw != null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.html != null) return String(obj.html);
    if (obj.body != null) return String(obj.body);
    if (obj.HTML != null) return String(obj.HTML);
    return "";
  }
  return raw != null ? String(raw) : "";
}

/**
 * `event_location` from `tbs/Settings/{event}/{event}`.
 * @param {Firestore} db Firestore instance.
 * @param {string} eventName Current event label.
 * @return {Promise<string>} Location id or empty.
 */
async function loadEventLocationForEvent(
  db: Firestore,
  eventName: string,
): Promise<string> {
  const ev = String(eventName || "").trim();
  if (!ev) return "";
  const snap = await db
    .collection("tbs")
    .doc("Settings")
    .collection(ev)
    .doc(ev)
    .get();
  const data = (snap.exists ? snap.data() : null) || {};
  const keys = [
    "event_location",
    "eventLocation",
    "Event location",
    "Event Location",
    "EVENT_LOCATION",
    "Event_location",
  ];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      const v = String(data[key] || "").trim();
      if (v) return v;
    }
  }
  return "";
}

/**
 * Guest waiting-list HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Guest sent to reserves/
 * Guest sent to reserves `Value`.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadGuestSentToReservesHtml(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(
    db,
    "Guest sent to reserves",
    loc,
  ).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * Gentle payment reminder HTML and Topic from
 * tbs/Pre-sets/{event_location}/{event_location}/guests_gentle_reminder/
 * guests_gentle_reminder.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadGuestGentleReminderTemplate(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(
    db,
    "guests_gentle_reminder",
    loc,
  ).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * Cancellation notice HTML and Topic from
 * tbs/Pre-sets/{event_location}/{event_location}/Guest cancellation/
 * Guest cancellation.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadGuestCancellationNoticeTemplate(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(
    db,
    "Guest cancellation",
    loc,
  ).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * Final payment reminder HTML and Topic from
 * tbs/Pre-sets/{event_location}/{event_location}/final_reminder/
 * final_reminder.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadGuestFinalReminderTemplate(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(
    db,
    "final_reminder",
    loc,
  ).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * Keys inside `{{ }}`, ignoring case, spaces, and underscores.
 * @param {string} raw Token including braces.
 * @return {string} Lookup key.
 */
function normalizeEmailToken(raw: string): string {
  return String(raw || "").replace(/[^A-Za-z0-9]+/g, "").toLowerCase();
}

/**
 * Replace every `{{ }}` token in an e-mail with a value already in hand.
 * Unknown tokens are left as written.
 * @param {string} template HTML or topic template.
 * @param {Object} values Loaded event, dates, and recipient fields.
 * @param {boolean=} escapeValues Escape replacements for HTML.
 *     Pass false for an e-mail topic.
 * @return {string} Text with known tokens replaced.
 */
function fillObservedEmailTokens(
  template: string,
  values: {
    event?: string;
    eventDates?: string;
    firstName?: string;
    lastName?: string;
    name?: string;
    invoiceUrl?: string;
    invoiceNumber?: string;
  },
  escapeValues?: boolean,
): string {
  const event = String(values.event || "");
  const dates = String(values.eventDates || "");
  const first = String(values.firstName || "");
  const last = String(values.lastName || "");
  const byKey: Record<string, string> = {
    event,
    currentevent: event,
    eventdate: dates,
    eventdates: dates,
    firstname: first,
    lastname: last,
    name: first,
    stripeinvoiceurl: String(values.invoiceUrl || ""),
    stripeinvoicenumber: String(values.invoiceNumber || ""),
  };
  const escape = escapeValues !== false;
  return String(template || "").replace(/\{\{[^{}]*\}\}/g, (token) => {
    const key = normalizeEmailToken(token);
    if (!Object.prototype.hasOwnProperty.call(byKey, key)) return token;
    return escape ? escapeHtml(byKey[key]) : byKey[key];
  });
}

/**
 * E-mail subject from a pre-set Topic, with `{{ }}` filled in.
 * @param {string} topic Topic template.
 * @param {Object} values Same values as the message body.
 * @return {string} Plain-text subject.
 */
function emailSubjectFromTopic(
  topic: string,
  values: {
    event?: string;
    eventDates?: string;
    firstName?: string;
    lastName?: string;
    name?: string;
    invoiceUrl?: string;
    invoiceNumber?: string;
  },
): string {
  return fillObservedEmailTokens(topic, values, false)
    .replace(/[\r\n]/g, " ")
    .trim();
}

/**
 * First name + last name for sent-message labels.
 * @param {Record<string, unknown>} data Guest item data.
 * @return {string} Display name.
 */
function pickGuestFirstAndLastName(
  data: Record<string, unknown>,
): string {
  const first = String(
    data.Name ||
      data.name ||
      data["First name"] ||
      data.firstName ||
      "",
  ).trim();
  const last = String(
    data["Last name"] ||
      data.lastName ||
      data.LastName ||
      "",
  ).trim();
  return `${first} ${last}`.trim();
}

/**
 * True when Invited is the literal No.
 * @param {Record<string, unknown>} data Guest item data.
 * @return {boolean} Whether Send to reserves may run.
 */
function guestSentToReservesAllowed(
  data: Record<string, unknown>,
): boolean {
  const invited = String(
    data.Invited ?? data.invited ?? "",
  ).trim().toLowerCase();
  return invited === "no";
}

/**
 * Log line after Send to reserves e-mail.
 * @return {string} e.g. `260921: Sent to reserves.`
 */
function guestLogSentToReservesLine(): string {
  return guestLogPrefixYyMmDd() + ": Sent to reserves.";
}

/**
 * Log line after a gentle payment reminder.
 * @return {string} e.g. `261017: First reminder sent on 2026-10-17.`
 */
function guestLogGentleReminderLine(): string {
  return guestLogPrefixYyMmDd() + ": First reminder sent on " +
    formatGuestInvoicedDateDisplay(new Date()) + ".";
}

/**
 * Log line after a final payment reminder.
 * @return {string} e.g. `261103: Final reminder sent on 2026-11-03.`
 */
function guestLogFinalReminderLine(): string {
  return guestLogPrefixYyMmDd() + ": Final reminder sent on " +
    formatGuestInvoicedDateDisplay(new Date()) + ".";
}

/**
 * Calendar date 24 hours after now, in Switzerland.
 * @return {string} Date string such as 2026-11-07.
 */
function guestCancelOnDateLabel(): string {
  const later = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(later);
}

/**
 * Log line after a cancellation notice.
 * @param {string} cancelOn Date the guest is due to be cancelled.
 * @return {string} Log line including the Cancel on date.
 */
function guestLogCancellationNoticeLine(cancelOn: string): string {
  return guestLogPrefixYyMmDd() + ": Cancellation notice sent. Cancel on " +
    cancelOn + ".";
}

/**
 * Guest Log as a list of strings. Accepts an array or a single string.
 * @param {Record<string, unknown>} data Guest item data.
 * @return {string[]} Existing log lines.
 */
function guestLogLinesFromData(data: Record<string, unknown>): string[] {
  const raw = data.Log !== undefined ? data.Log : data.log;
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => String(entry ?? "").trim())
      .filter(Boolean);
  }
  if (raw == null) return [];
  const one = String(raw).trim();
  return one ? [one] : [];
}

/**
 * True when Paid is Overdue (legacy Overdue 30 / Overdue 60 still count).
 * @param {Record<string, unknown>} data Guest item data.
 * @return {boolean} Whether a payment reminder may be sent.
 */
function guestPaidIsOverdue(data: Record<string, unknown>): boolean {
  const paid = String(data.Paid ?? data.paid ?? "").trim().toLowerCase();
  return paid === "overdue" || paid === "overdue 30" || paid === "overdue 60";
}

/**
 * Load speaker invitation HTML and Topic from
 * tbs/Pre-sets/{event_location}/{event_location}/Speakerinvitation/
 * Speakerinvitation.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadSpeakerInvitationFromSnippets(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(
    db,
    "Speakerinvitation",
    loc,
  ).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * Load request-lodging HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Requestlodging/
 * Requestlodging `Value`.
 * @param {Firestore} db Firestore instance.
 * @param {string} location Event location id.
 * @return {Promise<{html: string, topic: string}>} Template fields.
 */
async function loadRequestLodgingHtmlFromSnippets(
  db: Firestore,
  location: string,
): Promise<{html: string; topic: string}> {
  const loc = String(location || "").trim();
  if (!loc) return {html: "", topic: ""};
  const snap = await tbsPresetValueDocRef(db, "Requestlodging", loc).get();
  const data = ((snap.exists ? snap.data() : null) || {}) as
    Record<string, unknown>;
  return {
    html: presetHtmlFromField(data[FIRESTORE_TBS_PRESET_VALUE_FIELD]),
    topic: presetTopicFromData(data),
  };
}

/**
 * Pick speaker email from Firestore item fields.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {string} Email or empty.
 */
function pickSpeakerEmail(data: Record<string, unknown>): string {
  // Primary: tbs/Speakers/{id}/item `email` field (same as Speakers roster).
  const primary = String(data.email || "").trim();
  if (primary.includes("@")) return primary;
  const candidates = [
    data.Email,
    data["E-mail"],
    data["E mail"],
  ];
  for (const value of candidates) {
    const email = String(value || "").trim();
    if (email.includes("@")) return email;
  }
  return "";
}

/**
 * Pick speaker first name for template tokens.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {string} First name or empty.
 */
function pickSpeakerFirstName(data: Record<string, unknown>): string {
  const candidates = [
    data.firstName,
    data.FirstName,
    data["First name"],
    data["First Name"],
    data.Name,
    data.name,
  ];
  for (const value of candidates) {
    const v = String(value || "").trim();
    if (v) return v.split(/\s+/)[0] || v;
  }
  return "";
}

/**
 * Pick speaker last name for template tokens.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {string} Last name or empty.
 */
function pickSpeakerLastName(data: Record<string, unknown>): string {
  const candidates = [
    data.lastName,
    data.LastName,
    data["Last name"],
    data["Last Name"],
    data.Surname,
    data.surname,
  ];
  for (const value of candidates) {
    const v = String(value || "").trim();
    if (v) return v;
  }
  return "";
}

/**
 * Normalize speaker Status / inviteStatus for workflow gates.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {string} Approached | Confirmed | Invited | Cancel | other.
 */
function normalizeSpeakerStatus(data: Record<string, unknown>): string {
  const raw = String(
    data.Status ?? data.inviteStatus ?? data["Invite status"] ?? "",
  ).trim();
  if (!raw) return "Approached";
  const low = raw.toLowerCase();
  if (
    low === "none" ||
    low === "no" ||
    low === "n" ||
    low === "preliminary" ||
    low === "approached"
  ) {
    return "Approached";
  }
  if (low === "confirmed" || low === "accepted") return "Confirmed";
  if (low === "invited") return "Invited";
  if (low === "cancel" || low === "cancelled" || low === "canceled") {
    return "Cancel";
  }
  return raw;
}

/**
 * Formal speaker invite only when Status is Confirmed.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {boolean} Whether invite may be sent.
 */
function speakerFormalInviteAllowed(data: Record<string, unknown>): boolean {
  return normalizeSpeakerStatus(data) === "Confirmed";
}

/**
 * Normalize speaker Lodging field.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {string} Lodging value.
 */
function normalizeSpeakerLodging(data: Record<string, unknown>): string {
  const raw = String(data.lodging ?? data.Lodging ?? "").trim();
  if (!raw) return "No";
  const low = raw.toLowerCase();
  if (low === "no" || low === "n" || low === "none") return "No";
  if (low === "requested") return "Requested";
  if (low === "own lodging" || low === "own") return "Own lodging";
  if (low === "confirmed") return "Confirmed";
  return raw;
}

/**
 * Request lodging email only when Status is Invited and Lodging is No.
 * @param {Record<string, unknown>} data Speaker item data.
 * @return {boolean} Whether lodging request may be sent.
 */
function speakerRequestLodgingAllowed(data: Record<string, unknown>): boolean {
  return (
    normalizeSpeakerStatus(data) === "Invited" &&
    normalizeSpeakerLodging(data) === "No"
  );
}

/**
 * Speaker log line for formal invite sent.
 * @return {string} e.g. `260809: Formal invite sent`
 */
function speakerLogFormalInviteSentLine(): string {
  return guestLogPrefixYyMmDd() + ": Formal invite sent";
}

/**
 * Speaker log line for lodging request emailed.
 * @return {string} e.g. `260816: Lodging requested`
 */
function speakerLogLodgingRequestedLine(): string {
  return guestLogPrefixYyMmDd() + ": Lodging requested";
}

/**
 * Log lines stored on one field. Accepts an array or a single string.
 * @param {Record<string, unknown>} data Person item data.
 * @param {string} fieldName Log field name.
 * @return {string[]} Existing log lines.
 */
function logLinesFromField(
  data: Record<string, unknown>,
  fieldName: string,
): string[] {
  const raw = data[fieldName];
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => String(entry ?? "").trim())
      .filter(Boolean);
  }
  if (raw == null) return [];
  const one = String(raw).trim();
  return one ? [one] : [];
}

/**
 * Guest Log or Speaker log field to append after one bulk e-mail.
 * Creates the usual field when the contact has no log yet.
 * Keeps a legacy lowercase `log` field when that is the only one stored.
 * @param {string} kind guest or speaker.
 * @param {Record<string, unknown>} data Person item data.
 * @return {string} Firestore field name.
 */
function bulkEmailLogFieldName(
  kind: string,
  data: Record<string, unknown>,
): string {
  if (kind === "speaker") return "Speaker log";
  if (
    Object.prototype.hasOwnProperty.call(data, "log") &&
    !Object.prototype.hasOwnProperty.call(data, "Log")
  ) {
    return "log";
  }
  return "Log";
}

/**
 * Guest or speaker log line after one e-mailer send.
 * @param {string} field Pre-set field name, the e-mail's name.
 * @return {string} e.g. `261209: Sent "MTACC2027"`
 */
function bulkEmailSentLogLine(field: string): string {
  return guestLogPrefixYyMmDd() + ": Sent \"" + field + "\"";
}

/**
 * Refresh a Gmail OAuth access token using the stored refresh token.
 * @return {Promise<string>} Access token.
 */
async function refreshGmailSendAccessToken(): Promise<string> {
  const clientId = String(gmailSendClientIdParam.value() || "").trim();
  const clientSecret = String(gmailSendClientSecretParam.value() || "").trim();
  const refreshToken = String(gmailSendRefreshTokenParam.value() || "").trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Missing Gmail send OAuth secrets.");
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: body.toString(),
  });
  const json = await res.json() as Record<string, unknown>;
  if (!res.ok) {
    const errMsg = String(
      json.error_description || json.error || res.statusText,
    );
    throw new Error("Gmail token refresh failed: " + errMsg);
  }
  const accessToken = String(json.access_token || "").trim();
  if (!accessToken) {
    throw new Error("Gmail token refresh returned no access_token.");
  }
  return accessToken;
}

/**
 * Refresh Gmail access token for the speaker invite mailbox (info@…).
 * Uses GMAIL_SPEAKER_SEND_* secrets only — guest secrets are untouched.
 * @return {Promise<string>} Access token.
 */
async function refreshGmailSpeakerSendAccessToken(): Promise<string> {
  const clientId = String(gmailSpeakerSendClientIdParam.value() || "").trim();
  const clientSecret = String(
    gmailSpeakerSendClientSecretParam.value() || "",
  ).trim();
  const refreshToken = String(
    gmailSpeakerSendRefreshTokenParam.value() || "",
  ).trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Missing speaker Gmail send OAuth secrets.");
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: body.toString(),
  });
  const json = await res.json() as Record<string, unknown>;
  if (!res.ok) {
    const errMsg = String(
      json.error_description || json.error || res.statusText,
    );
    throw new Error("Speaker Gmail token refresh failed: " + errMsg);
  }
  const accessToken = String(json.access_token || "").trim();
  if (!accessToken) {
    throw new Error("Speaker Gmail token refresh returned no access_token.");
  }
  return accessToken;
}

/**
 * Refresh Gmail access token for the E-mailer mailbox (updates@…).
 * Uses GMAIL_UPDATES_SEND_* secrets only. The registration mailbox
 * (GMAIL_SEND_*) is never read.
 * @return {Promise<string>} Access token.
 */
async function refreshGmailUpdatesSendAccessToken(): Promise<string> {
  const clientId = String(gmailUpdatesSendClientIdParam.value() || "").trim();
  const clientSecret = String(
    gmailUpdatesSendClientSecretParam.value() || "",
  ).trim();
  const refreshToken = String(
    gmailUpdatesSendRefreshTokenParam.value() || "",
  ).trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Missing updates Gmail send OAuth secrets.");
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: body.toString(),
  });
  const json = await res.json() as Record<string, unknown>;
  if (!res.ok) {
    const errMsg = String(
      json.error_description || json.error || res.statusText,
    );
    throw new Error("Updates Gmail token refresh failed: " + errMsg);
  }
  const accessToken = String(json.access_token || "").trim();
  if (!accessToken) {
    throw new Error("Updates Gmail token refresh returned no access_token.");
  }
  return accessToken;
}

/**
 * E-mailer may send only as updates@tbs-zermatt.org.
 * @param {string} fromAddress Candidate From address.
 * @return {void}
 */
function assertEmailerFromAddress(fromAddress: string): void {
  const from = String(fromAddress || "").trim().toLowerCase();
  if (from === "registration@tbs-zermatt.org") {
    throw new Error(
      "E-mailer must not send as registration@tbs-zermatt.org.",
    );
  }
  if (from !== EMAILER_FROM_ADDRESS) {
    throw new Error("E-mailer must send as updates@tbs-zermatt.org.");
  }
}

/**
 * Encode an RFC822 message for Gmail API `raw`.
 * @param {string} rfc822 Message text.
 * @return {string} Base64url string.
 */
function gmailRfc822ToBase64Url(rfc822: string): string {
  return Buffer.from(rfc822, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Send an HTML e-mail via Gmail API as the configured From address.
 * @param {string} accessToken OAuth access token.
 * @param {object} opts Mail fields.
 * @return {Promise<void>}
 */
async function sendGmailHtmlMessage(
  accessToken: string,
  opts: {
    from: string;
    to: string;
    subject: string;
    html: string;
    cc?: string;
  },
): Promise<void> {
  const from = String(opts.from || "").trim();
  const to = String(opts.to || "").trim();
  const cc = String(opts.cc || "").trim();
  const subject = String(opts.subject || "").replace(/[\r\n]/g, " ").trim();
  const html = String(opts.html || "");
  if (!from || !to || !subject) {
    throw new Error("Missing From, To, or Subject for invite e-mail.");
  }
  const headers = [
    "From: " + from,
    "To: " + to,
  ];
  if (cc) {
    if (/[\r\n]/.test(cc) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cc)) {
      throw new Error("Invalid Cc address for e-mail.");
    }
    headers.push("Cc: " + cc);
  }
  headers.push(
    "Subject: " + subject,
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=UTF-8",
    "",
    html,
  );
  const rfc822 = headers.join("\r\n");
  const raw = gmailRfc822ToBase64Url(rfc822);
  const res = await fetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({raw}),
    },
  );
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(
      "Gmail send failed (" + res.status + "): " + (errText || res.statusText),
    );
  }
}

/**
 * True when Invited is Reserve, or when Read is Yes and Invited is No.
 * @param {Record<string, unknown>} data Guest item data.
 * @return {boolean} Whether invite may be sent.
 */
function guestInviteAllowed(data: Record<string, unknown>): boolean {
  const read = String(
    data.Read ?? data.read ?? data.READ ?? "",
  ).trim().toLowerCase();
  const invited = String(
    data.Invited ?? data.invited ?? "",
  ).trim().toLowerCase();
  if (invited === "reserve") return true;
  return read === "yes" && invited === "no";
}

/**
 * Human-readable calendar date for guest invoice records.
 * @param {Date} date Invoice send timestamp.
 * @return {string} Date string such as 2026-05-11.
 */
function formatGuestInvoicedDateDisplay(date: Date): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Builds customer full name from Firebase "Full name".
 * @param {Record<string, unknown>} data Firestore guest item data.
 * @param {string} fallbackName Fallback display name.
 * @return {string} Full name for Stripe customer.
 */
function pickCustomerFullName(
  data: Record<string, unknown>,
  fallbackName: string
): string {
  const fullName = String(
    data["Full name"] ||
    data["Full Name"] ||
    data.fullName ||
    ""
  ).trim();
  return fullName || String(fallbackName || "").trim() || "Guest";
}

export const createGuestStripeInvoiceHttp = onRequest({
  secrets: [stripeSecretParam],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const stripeSecret = String(stripeSecretParam.value() || "").trim();
  if (!stripeSecret) {
    res.status(500).json({
      error: "Missing STRIPE_SECRET_KEY in functions environment.",
    });
    return;
  }
  const stripe = new Stripe(stripeSecret);

  const body = (req.body || {}) as Record<string, unknown>;
  const guestId = String(body.guestId || "").trim();
  if (!guestId) {
    res.status(400).json({error: "Missing guestId."});
    return;
  }

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Guests")
    .collection(guestId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Guest item not found."});
      return;
    }
    const data = snap.data() || {};
    const email = pickGuestEmail(data);
    if (!email) {
      res.status(400).json({error: "Guest has no valid email."});
      return;
    }
    const guestName = pickGuestName(data, email);
    const customerFullName = pickCustomerFullName(data, guestName);

    // Step 1: Create or reuse Stripe customer only.
    // Reuse only when both email and full name match.
    const existingCustomers = await stripe.customers.list({
      email: email,
      limit: 100,
    });
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const normalizedName = String(customerFullName || "").trim();
    const existingCustomer = existingCustomers.data.find((candidate) => {
      const candidateEmail = String(candidate.email || "").trim().toLowerCase();
      const candidateName = String(candidate.name || "").trim();
      return candidateEmail === normalizedEmail &&
        candidateName === normalizedName;
    }) || null;
    const customer = existingCustomer || await stripe.customers.create({
      email: email,
      name: customerFullName || "Guest",
    });
    const alreadyExisted = Boolean(existingCustomer);

    const logLine = `${guestLogPrefixYyMmDd()}: ` +
      `Stripe customer ${alreadyExisted ? "already exists" : "generated"} ` +
      `(${customer.id}).`;
    await itemRef.set({
      "Stripe Customer Id": customer.id,
      "Log": FieldValue.arrayUnion(logLine),
    }, {merge: true});

    logger.info("createGuestStripeInvoiceHttp Step 1", {
      guestId: guestId,
      customerId: customer.id,
      alreadyExisted: alreadyExisted,
    });

    // Step 2: Create draft invoice and attach invoice item.
    const refreshedSnap = await itemRef.get();
    const refreshedData = refreshedSnap.data() || {};
    const storedCustomerId = String(
      refreshedData["Stripe Customer Id"] || ""
    ).trim();
    if (!storedCustomerId) {
      res.status(500).json({
        error: "Missing Stripe Customer Id in guest record after Step 1.",
      });
      return;
    }

    const invoice = await stripe.invoices.create({
      customer: storedCustomerId,
      collection_method: "send_invoice",
      days_until_due: 14,
      auto_advance: false,
      currency: "eur",
      rendering: {template: stripeInvoiceTemplateId},
      metadata: {
        guestId: guestId,
        tbsGuestPath: `tbs/Guests/${guestId}/item`,
      },
    });
    await stripe.invoiceItems.create({
      customer: storedCustomerId,
      pricing: {price: stripeInvoicePriceId},
      invoice: invoice.id,
    });

    const draftLogLine = `${guestLogPrefixYyMmDd()}: ` +
      `Stripe draft invoice generated (${invoice.id}).`;
    await itemRef.set({
      "Stripe Invoice Id": invoice.id,
      "Stripe Invoice Status": invoice.status || "draft",
      "Invoice created": String(invoice.created || ""),
      "Stripe Invoice Template Id Used": stripeInvoiceTemplateId,
      "Stripe Invoice Price Id Used": stripeInvoicePriceId,
      "Log": FieldValue.arrayUnion(draftLogLine),
    }, {merge: true});

    logger.info("createGuestStripeInvoiceHttp Step 2", {
      guestId: guestId,
      customerId: storedCustomerId,
      invoiceId: invoice.id,
      invoiceStatus: invoice.status || "draft",
    });

    // Step 3: Finalize draft invoice and email it to the guest.
    const finalizedInvoice = await stripe.invoices.finalizeInvoice(invoice.id);
    await stripe.invoices.sendInvoice(finalizedInvoice.id);

    const sentLogLine = `${guestLogPrefixYyMmDd()}: ` +
      `Stripe invoice finalized and sent (${finalizedInvoice.id}).`;
    const invoicedDate = formatGuestInvoicedDateDisplay(new Date());
    const paidLow = String(refreshedData["Paid"] || "")
      .trim()
      .toLowerCase();
    const paidPatch: Record<string, unknown> =
      guestPaidLabelIsLocked(paidLow) ?
        {} :
        {
          "Paid": paidLabelForOpenSendInvoice({
            status: finalizedInvoice.status || "open",
            collection_method:
              finalizedInvoice.collection_method || "send_invoice",
            due_date: finalizedInvoice.due_date,
          }) || "Pending",
        };
    await itemRef.set({
      "Invoiced": "Yes",
      ...paidPatch,
      "Invoiced date": invoicedDate,
      "Stripe Invoice Id": finalizedInvoice.id,
      "Stripe Invoice Status": finalizedInvoice.status || "open",
      "Stripe Invoice Url": finalizedInvoice.hosted_invoice_url || "",
      "Invoice created": String(finalizedInvoice.created || ""),
      "Stripe Invoice Template Id Used": stripeInvoiceTemplateId,
      "Stripe Invoice Price Id Used": stripeInvoicePriceId,
      "Log": FieldValue.arrayUnion(sentLogLine),
    }, {merge: true});

    logger.info("createGuestStripeInvoiceHttp Step 3", {
      guestId: guestId,
      customerId: storedCustomerId,
      invoiceId: finalizedInvoice.id,
      invoiceStatus: finalizedInvoice.status || "open",
    });

    res.status(200).json({
      ok: true,
      step: "Step 3",
      customerId: storedCustomerId,
      customerExists: alreadyExisted,
      invoiceId: finalizedInvoice.id,
      invoicedDate: invoicedDate,
      logLine: sentLogLine,
      message: "Invoice sent",
    });
  } catch (err) {
    logger.error("createGuestStripeInvoice", {guestId: guestId, err: err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Stripe invoice generation failed.",
    });
  }
});

/**
 * Minimal invoice fields used when matching a paid Stripe invoice to a guest.
 */
type StripePaidInvoiceFields = {
  id?: string | null;
  number?: string | null;
  status?: string | null;
  paid?: boolean | null;
  amount_remaining?: number | null;
  collection_method?: string | null;
  due_date?: number | null;
  customer?: unknown;
  customer_email?: string | null;
  metadata?: Record<string, string> | null;
  hosted_invoice_url?: string | null;
  created?: number | null;
};

/**
 * Whether a Stripe invoice should count as paid for guest reconciliation.
 * @param {StripePaidInvoiceFields} invoice Stripe invoice-like object.
 * @return {boolean} True when paid.
 */
function isStripeInvoicePaid(invoice: StripePaidInvoiceFields): boolean {
  if (!invoice) return false;
  const status = String(invoice.status || "").trim().toLowerCase();
  // Overdue stays status "open". Remaining balance does not change that.
  if (
    status === "open" ||
    status === "draft" ||
    status === "void" ||
    status === "uncollectible"
  ) {
    return false;
  }
  if (status === "paid") return true;
  if (invoice.paid === true) return true;
  if (
    typeof invoice.amount_remaining === "number" &&
    invoice.amount_remaining === 0
  ) {
    return true;
  }
  return false;
}

/**
 * Stripe overdue badge: status stays open, collection_method is
 * send_invoice, and due_date is in the past.
 * @param {StripePaidInvoiceFields} invoice Stripe invoice.
 * @return {boolean} True when Stripe shows the invoice as overdue.
 */
function isStripeInvoiceOverdue(invoice: StripePaidInvoiceFields): boolean {
  if (!invoice) return false;
  const status = String(invoice.status || "").trim().toLowerCase();
  if (status !== "open") return false;
  const method = String(invoice.collection_method || "")
    .trim()
    .toLowerCase();
  if (method !== "send_invoice") return false;
  const due = invoice.due_date;
  if (due == null || !Number.isFinite(due) || due <= 0) return false;
  return due < Math.floor(Date.now() / 1000);
}

/**
 * Paid label for an open send_invoice. Null for any other invoice.
 * Past due is Overdue. Not yet due is Pending.
 * @param {StripePaidInvoiceFields} invoice Stripe invoice.
 * @return {string | null} Paid label, or null when this invoice
 * should not set Paid.
 */
function paidLabelForOpenSendInvoice(
  invoice: StripePaidInvoiceFields,
): string | null {
  const status = String(invoice.status || "").trim().toLowerCase();
  if (status !== "open") return null;
  const method = String(invoice.collection_method || "")
    .trim()
    .toLowerCase();
  if (method !== "send_invoice") return null;
  if (!isStripeInvoiceOverdue(invoice)) return "Pending";
  return unpaidGuestPaidLabel(invoice.due_date);
}

/**
 * Paid labels that must not be rewritten from an open invoice.
 * @param {string} paid Stored Paid value.
 * @return {boolean} True for Yes, Cancelled, First notice, or Rollover.
 */
function guestPaidLabelIsLocked(paid: string): boolean {
  const low = String(paid || "").trim().toLowerCase();
  return low === "yes" ||
    low === "cancelled" ||
    low === "canceled" ||
    low === "first notice" ||
    low === "first reminder" ||
    low === "final notice" ||
    low === "to be cancelled" ||
    low === "rollover";
}

/**
 * True when a gentle reminder has already moved Paid to First notice.
 * @param {string} paid Stored Paid value.
 * @return {boolean} Whether overdue sync must leave Paid alone.
 */
function guestPaidIsFirstNotice(paid: string): boolean {
  const low = String(paid || "").trim().toLowerCase();
  return low === "first notice" || low === "first reminder";
}

/**
 * True after the final reminder has moved Paid to Final notice.
 * @param {string} paid Stored Paid value.
 * @return {boolean} Whether overdue sync must leave Paid alone.
 */
function guestPaidIsFinalNotice(paid: string): boolean {
  return String(paid || "").trim().toLowerCase() === "final notice";
}

/**
 * True after a cancellation notice has moved Paid to To be cancelled.
 * @param {string} paid Stored Paid value.
 * @return {boolean} Whether overdue sync must leave Paid alone.
 */
function guestPaidIsToBeCancelled(paid: string): boolean {
  return String(paid || "").trim().toLowerCase() === "to be cancelled";
}

/**
 * Unpaid Paid label from a Stripe due_date (unix seconds).
 * Pending means the invoice is not yet due. Any past due date is Overdue.
 * @param {number | null | undefined} dueDate Stripe due_date.
 * @return {string} Pending or Overdue.
 */
function unpaidGuestPaidLabel(
  dueDate: number | null | undefined,
): string {
  if (dueDate == null || !Number.isFinite(dueDate) || dueDate <= 0) {
    return "Pending";
  }
  const now = Math.floor(Date.now() / 1000);
  if (dueDate >= now) return "Pending";
  return "Overdue";
}

/**
 * Higher means more overdue. Pending is the mildest open-invoice label.
 * @param {string} label Paid label.
 * @return {number} Severity rank.
 */
function unpaidPaidLabelSeverity(label: string): number {
  const low = String(label || "").trim().toLowerCase();
  if (low === "overdue" || low === "overdue 30" || low === "overdue 60") {
    return 1;
  }
  if (low === "pending") return 0;
  return -1;
}

type GuestItemIndexEntry = {
  guestId: string;
  ref: DocumentReference;
  data: Record<string, unknown>;
};

/**
 * Load every tbs/Guests/{id}/item doc for matching and reconcile.
 * @param {Firestore} db Admin Firestore.
 * @return {Promise<GuestItemIndexEntry[]>} Guest item entries.
 */
async function loadAllGuestItemEntries(
  db: Firestore,
): Promise<GuestItemIndexEntry[]> {
  const guestCols = await db.collection("tbs").doc("Guests").listCollections();
  const entries: GuestItemIndexEntry[] = [];
  for (const col of guestCols) {
    const snap = await col.doc("item").get();
    if (!snap.exists) continue;
    entries.push({
      guestId: col.id,
      ref: snap.ref,
      data: snap.data() || {},
    });
  }
  return entries;
}

/**
 * Resolve guest item ref from a paid Stripe invoice.
 * Order: metadata.guestId (if doc exists) → Stripe Invoice Id →
 * Stripe Customer Id → guest email vs invoice.customer_email.
 * @param {Firestore} db Admin Firestore.
 * @param {StripePaidInvoiceFields} invoice Paid invoice.
 * @param {GuestItemIndexEntry[]=} guestEntries Optional preloaded guests.
 * @return {Promise<DocumentReference|null>} Guest item ref or null.
 */
async function findGuestItemRefForStripeInvoice(
  db: Firestore,
  invoice: StripePaidInvoiceFields,
  guestEntries?: GuestItemIndexEntry[],
): Promise<DocumentReference | null> {
  const entries = guestEntries || await loadAllGuestItemEntries(db);
  const metaGuestId = String(
    (invoice.metadata && invoice.metadata.guestId) || "",
  ).trim();
  if (metaGuestId) {
    const byMeta = entries.find((e) => e.guestId === metaGuestId);
    if (byMeta) return byMeta.ref;
    const metaRef = db.collection("tbs").doc("Guests")
      .collection(metaGuestId).doc("item");
    const metaSnap = await metaRef.get();
    if (metaSnap.exists) return metaRef;
  }

  const invoiceId = String(invoice.id || "").trim();
  if (invoiceId) {
    const byInvoice = entries.find((e) => {
      const storedId = String(e.data["Stripe Invoice Id"] || "").trim();
      return storedId && storedId === invoiceId;
    });
    if (byInvoice) return byInvoice.ref;
  }

  const customerId = typeof invoice.customer === "string" ?
    String(invoice.customer).trim() :
    "";
  if (customerId) {
    const byCustomer = entries.find((e) => {
      const stored = String(e.data["Stripe Customer Id"] || "").trim();
      return stored && stored === customerId;
    });
    if (byCustomer) return byCustomer.ref;
  }

  const invoiceEmail = String(invoice.customer_email || "")
    .trim()
    .toLowerCase();
  if (invoiceEmail) {
    const byEmail = entries.find((e) => {
      const guestEmail = pickGuestEmail(e.data).toLowerCase();
      return guestEmail && guestEmail === invoiceEmail;
    });
    if (byEmail) return byEmail.ref;
  }

  return null;
}

/**
 * Guests an open send_invoice may relabel.
 * Metadata guest id and a stored invoice id win. A past-due invoice
 * still updates one matching guest when the stored invoice id differs,
 * so Stripe's overdue invoice is not dropped.
 * @param {GuestItemIndexEntry[]} entries Guest items.
 * @param {StripePaidInvoiceFields} invoice Open invoice.
 * @return {GuestItemIndexEntry[]} Matching guests.
 */
function guestEntriesForOpenInvoice(
  entries: GuestItemIndexEntry[],
  invoice: StripePaidInvoiceFields,
): GuestItemIndexEntry[] {
  const invoiceId = String(invoice.id || "").trim();
  const metaGuestId = String(
    (invoice.metadata && invoice.metadata.guestId) || "",
  ).trim();
  const sameInvoice = (entry: GuestItemIndexEntry): boolean => {
    const stored = String(entry.data["Stripe Invoice Id"] || "").trim();
    return !stored || stored === invoiceId;
  };

  if (metaGuestId) {
    const byMeta = entries.filter((entry) => entry.guestId === metaGuestId);
    if (byMeta.length) return byMeta;
  }

  if (invoiceId) {
    const byInvoice = entries.filter((entry) => {
      return String(entry.data["Stripe Invoice Id"] || "").trim() === invoiceId;
    });
    if (byInvoice.length) return byInvoice;
  }

  const customerId = typeof invoice.customer === "string" ?
    String(invoice.customer).trim() :
    "";
  const invoiceEmail = String(invoice.customer_email || "")
    .trim()
    .toLowerCase();
  const candidates = entries.filter((entry) => {
    if (customerId) {
      const storedCustomer = String(
        entry.data["Stripe Customer Id"] || "",
      ).trim();
      if (storedCustomer && storedCustomer === customerId) return true;
    }
    if (!invoiceEmail) return false;
    return pickGuestEmail(entry.data).toLowerCase() === invoiceEmail;
  });
  const openSlot = candidates.filter(sameInvoice);
  if (openSlot.length) return openSlot;
  if (candidates.length) return [candidates[0]];
  return [];
}

/**
 * Mark a guest Paid=Yes from a Stripe paid invoice (idempotent log).
 * @param {DocumentReference} itemRef Guest item ref.
 * @param {StripePaidInvoiceFields} invoice Paid invoice.
 * @return {Promise<{updated: boolean, alreadyPaid: boolean}>} Result.
 */
async function applyStripePaidInvoiceToGuest(
  itemRef: DocumentReference,
  invoice: StripePaidInvoiceFields,
): Promise<{updated: boolean; alreadyPaid: boolean}> {
  const snap = await itemRef.get();
  if (!snap.exists) {
    return {updated: false, alreadyPaid: false};
  }
  const data = snap.data() || {};
  const paidLow = String(data["Paid"] || "").trim().toLowerCase();
  if (paidLow === "rollover") {
    return {updated: false, alreadyPaid: true};
  }
  const alreadyPaid = paidLow === "yes";
  const storedInvoiceId = String(data["Stripe Invoice Id"] || "").trim();
  const incomingId = String(invoice.id || "").trim();
  if (storedInvoiceId && incomingId && storedInvoiceId !== incomingId) {
    return {updated: false, alreadyPaid: false};
  }
  const paidDate = alreadyPaid && String(data["Paid date"] || "").trim() ?
    String(data["Paid date"]).trim() :
    formatGuestInvoicedDateDisplay(
      invoice.created ? new Date(invoice.created * 1000) : new Date(),
    );
  const patch: Record<string, unknown> = {
    "Paid": "Yes",
    "Paid date": paidDate,
    "Stripe Invoice Id": invoice.id || data["Stripe Invoice Id"] || "",
    "Stripe Invoice Status": invoice.status || "paid",
    "Stripe Invoice Number": invoice.number || "",
    "Stripe Invoice Url":
      invoice.hosted_invoice_url || data["Stripe Invoice Url"] || "",
  };
  if (!alreadyPaid) {
    const logLine = `${guestLogPrefixYyMmDd()}: ` +
      `Payment received on ${paidDate}` +
      (invoice.id ? ` (${invoice.id}` : "") +
      (invoice.number ? `, number ${invoice.number}` : "") +
      (invoice.id ? ")" : "") +
      ".";
    patch["Log"] = FieldValue.arrayUnion(logLine);
  }
  await itemRef.set(patch, {merge: true});
  return {updated: !alreadyPaid, alreadyPaid};
}

/**
 * Whether a Stripe webhook event should mark a guest paid.
 * @param {string} type Stripe event type.
 * @return {boolean} True for paid invoice events.
 */
function isStripePaidInvoiceEventType(type: string): boolean {
  return type === "invoice.paid" || type === "invoice.payment_succeeded";
}

/**
 * Stripe webhook: on invoice.paid / invoice.payment_succeeded,
 * set guest Paid=Yes + invoice fields.
 * Configure endpoint in Stripe Live Dashboard → Developers → Webhooks.
 */
export const stripeWebhookHttp = onRequest({
  secrets: [stripeSecretParam, stripeWebhookSecretParam],
  invoker: "public",
}, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  const stripeSecret = String(stripeSecretParam.value() || "").trim();
  const webhookSecret = String(stripeWebhookSecretParam.value() || "").trim();
  if (!stripeSecret || !webhookSecret) {
    res.status(500).send("Missing Stripe secrets.");
    return;
  }

  const stripe = new Stripe(stripeSecret);
  const signature = String(req.headers["stripe-signature"] || "");
  // Firebase provides the raw body buffer required for signature verification.
  const rawBody = (req as {rawBody?: Buffer}).rawBody;
  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    logger.error("stripeWebhookHttp: missing rawBody");
    res.status(400).send("Missing raw body.");
    return;
  }

  let event: {type: string; data: {object: StripePaidInvoiceFields}};
  try {
    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      webhookSecret,
    ) as {type: string; data: {object: StripePaidInvoiceFields}};
  } catch (err) {
    logger.error("stripeWebhookHttp signature verify failed", {err});
    res.status(400).send(
      `Webhook signature verification failed: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    );
    return;
  }

  try {
    if (isStripePaidInvoiceEventType(event.type)) {
      const invoice = event.data.object;
      if (String(invoice.status || "").trim() &&
        String(invoice.status).trim() !== "paid") {
        res.status(200).json({
          ok: true,
          ignored: event.type,
          reason: "not_paid",
          status: invoice.status,
        });
        return;
      }
      const db = getFirestore();
      const itemRef = await findGuestItemRefForStripeInvoice(db, invoice);
      if (!itemRef) {
        logger.warn("stripeWebhookHttp: no guest for invoice", {
          invoiceId: invoice.id,
          customer: invoice.customer,
          customerEmail: invoice.customer_email,
          metaGuestId: invoice.metadata && invoice.metadata.guestId,
        });
        // Non-2xx so Stripe retries; guest may get linked later.
        res.status(404).json({ok: false, matched: false});
        return;
      }

      const result = await applyStripePaidInvoiceToGuest(itemRef, invoice);
      logger.info("stripeWebhookHttp paid invoice applied", {
        eventType: event.type,
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        guestPath: itemRef.path,
        updated: result.updated,
        alreadyPaid: result.alreadyPaid,
      });
      res.status(200).json({
        ok: true,
        matched: true,
        updated: result.updated,
        alreadyPaid: result.alreadyPaid,
      });
      return;
    }

    res.status(200).json({ok: true, ignored: event.type});
  } catch (err) {
    logger.error("stripeWebhookHttp handler error", {err, type: event.type});
    res.status(500).send(
      err instanceof Error ? err.message : "Webhook handler failed.",
    );
  }
});

/**
 * Backfill Paid=Yes for guests whose Stripe invoices are already paid.
 * POST JSON: { guestId?: string, lookbackDays?: number }
 * Checks each unpaid invoiced guest's Stripe Invoice Id, scans open
 * Stripe invoices (past due is Overdue, not Pending), then scans
 * recent Stripe paid invoices for unmatched guests.
 */
export const reconcileStripePaidInvoicesHttp = onRequest({
  secrets: [stripeSecretParam],
  timeoutSeconds: 300,
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const stripeSecret = String(stripeSecretParam.value() || "").trim();
  if (!stripeSecret) {
    res.status(500).json({
      error: "Missing STRIPE_SECRET_KEY in functions environment.",
    });
    return;
  }
  const stripe = new Stripe(stripeSecret);
  const body = (req.body || {}) as Record<string, unknown>;
  const filterGuestId = String(body.guestId || "").trim();
  const lookbackDaysRaw = Number(body.lookbackDays);
  const lookbackDays = Number.isFinite(lookbackDaysRaw) && lookbackDaysRaw > 0 ?
    Math.min(Math.floor(lookbackDaysRaw), 365) :
    90;
  const createdGte = Math.floor(Date.now() / 1000) - (lookbackDays * 86400);

  const db = getFirestore();
  const summary = {
    ok: true,
    checked: 0,
    updated: 0,
    alreadyPaid: 0,
    openOrUnpaid: 0,
    unmatchedStripe: 0,
    updatedGuestIds: [] as string[],
    unmatchedInvoiceIds: [] as string[],
  };

  try {
    const entries = await loadAllGuestItemEntries(db);
    const scoped = filterGuestId ?
      entries.filter((e) => e.guestId === filterGuestId) :
      entries;

    const alreadyPaidIds = new Set<string>();
    const stillUnpaidIds = new Set<string>();
    const updatedIds = new Set<string>();
    const checkedIds = new Set<string>();

    const noteAlreadyPaid = (guestId: string) => {
      if (updatedIds.has(guestId)) return;
      alreadyPaidIds.add(guestId);
      stillUnpaidIds.delete(guestId);
    };
    const noteUpdated = (guestId: string) => {
      updatedIds.add(guestId);
      alreadyPaidIds.delete(guestId);
      stillUnpaidIds.delete(guestId);
    };
    const noteStillUnpaid = (guestId: string) => {
      if (updatedIds.has(guestId) || alreadyPaidIds.has(guestId)) return;
      stillUnpaidIds.add(guestId);
    };

    const withInvoice = scoped.filter((entry) => {
      const invoiceId = String(entry.data["Stripe Invoice Id"] || "").trim();
      if (!invoiceId) return false;
      checkedIds.add(entry.guestId);
      return true;
    });

    const retrieveOne = async (entry: GuestItemIndexEntry) => {
      const invoiceId = String(entry.data["Stripe Invoice Id"] || "").trim();
      checkedIds.add(entry.guestId);
      try {
        const invoice = await stripe.invoices.retrieve(invoiceId);
        const invoiceFields: StripePaidInvoiceFields = {
          id: invoice.id,
          number: invoice.number,
          status: invoice.status,
          amount_remaining: invoice.amount_remaining,
          collection_method: invoice.collection_method,
          due_date: invoice.due_date,
          customer: invoice.customer,
          customer_email: invoice.customer_email,
          metadata: invoice.metadata as Record<string, string> | null,
          hosted_invoice_url: invoice.hosted_invoice_url,
          created: invoice.created,
        };
        const currentPaid = String(entry.data["Paid"] || "");
        if (isStripeInvoicePaid(invoiceFields)) {
          const result = await applyStripePaidInvoiceToGuest(
            entry.ref,
            invoiceFields,
          );
          if (result.updated) {
            noteUpdated(entry.guestId);
          } else if (result.alreadyPaid) {
            noteAlreadyPaid(entry.guestId);
          }
          return;
        }
        const label = paidLabelForOpenSendInvoice(invoiceFields);
        if (!label) return;
        const cancelled = guestPaidLabelIsLocked(currentPaid) &&
          currentPaid.trim().toLowerCase() !== "yes";
        if (cancelled) return;
        const overdue = label === "Overdue";
        if (!overdue && guestPaidLabelIsLocked(currentPaid)) {
          noteAlreadyPaid(entry.guestId);
          return;
        }
        if (currentPaid.trim() !== label) {
          await entry.ref.set({"Paid": label}, {merge: true});
          entry.data["Paid"] = label;
        }
        noteStillUnpaid(entry.guestId);
      } catch (err) {
        logger.warn("reconcileStripePaidInvoicesHttp retrieve failed", {
          guestId: entry.guestId,
          invoiceId,
          err,
        });
      }
    };

    const concurrency = 8;
    for (let i = 0; i < withInvoice.length; i += concurrency) {
      const batch = withInvoice.slice(i, i + concurrency);
      await Promise.all(batch.map((entry) => retrieveOne(entry)));
    }

    // Open invoices: Stripe counts these as overdue once due_date has passed,
    // including guests whose record does not yet store an invoice id.
    type OpenInvoiceChoice = {
      entry: GuestItemIndexEntry;
      label: string;
      invoiceId: string;
      invoiceNumber: string;
      invoiceStatus: string;
      invoiceUrl: string;
      severity: number;
      dueDate: number;
    };
    const openChoiceByGuest = new Map<string, OpenInvoiceChoice>();
    let openStartingAfter: string | undefined;
    for (let page = 0; page < 20; page++) {
      const openParams: {
        status: "open";
        collection_method: "send_invoice";
        limit: number;
        starting_after?: string;
      } = {
        status: "open",
        collection_method: "send_invoice",
        limit: 100,
      };
      if (openStartingAfter) openParams.starting_after = openStartingAfter;
      const openList = await stripe.invoices.list(openParams);
      for (const invoice of openList.data) {
        const invoiceFields: StripePaidInvoiceFields = {
          id: invoice.id,
          number: invoice.number,
          status: invoice.status,
          amount_remaining: invoice.amount_remaining,
          collection_method: invoice.collection_method,
          due_date: invoice.due_date,
          customer: invoice.customer,
          customer_email: invoice.customer_email,
          metadata: invoice.metadata as Record<string, string> | null,
          hosted_invoice_url: invoice.hosted_invoice_url,
          created: invoice.created,
        };
        const label = paidLabelForOpenSendInvoice(invoiceFields);
        if (!label) continue;
        const severity = unpaidPaidLabelSeverity(label);
        const dueDate = typeof invoice.due_date === "number" ?
          invoice.due_date :
          Number.MAX_SAFE_INTEGER;
        const targets = guestEntriesForOpenInvoice(entries, invoiceFields);
        if (!targets.length) {
          if (severity > 0) {
            summary.unmatchedStripe++;
            if (summary.unmatchedInvoiceIds.length < 40 && invoice.id) {
              summary.unmatchedInvoiceIds.push(invoice.id);
            }
          }
          continue;
        }
        for (const entry of targets) {
          if (filterGuestId && entry.guestId !== filterGuestId) continue;
          const currentPaid = String(entry.data["Paid"] || "")
            .trim()
            .toLowerCase();
          const cancelled = currentPaid === "cancelled" ||
            currentPaid === "canceled";
          if (
            cancelled ||
            guestPaidIsFirstNotice(currentPaid) ||
            guestPaidIsFinalNotice(currentPaid) ||
            guestPaidIsToBeCancelled(currentPaid)
          ) continue;
          const locked = guestPaidLabelIsLocked(
            String(entry.data["Paid"] || ""),
          );
          if (severity <= 0 && locked) continue;
          const prev = openChoiceByGuest.get(entry.guestId);
          const milder = prev && (
            prev.severity > severity ||
            (prev.severity === severity && prev.dueDate <= dueDate)
          );
          if (milder) continue;
          openChoiceByGuest.set(entry.guestId, {
            entry,
            label,
            invoiceId: String(invoice.id || ""),
            invoiceNumber: String(invoice.number || ""),
            invoiceStatus: String(invoice.status || "open"),
            invoiceUrl: String(invoice.hosted_invoice_url || ""),
            severity,
            dueDate,
          });
        }
      }
      if (!openList.has_more || openList.data.length === 0) break;
      const lastOpen = openList.data[openList.data.length - 1];
      if (!lastOpen || !lastOpen.id) break;
      openStartingAfter = lastOpen.id;
    }

    const openChoices = Array.from(openChoiceByGuest.values());
    for (let i = 0; i < openChoices.length; i += concurrency) {
      const batch = openChoices.slice(i, i + concurrency);
      await Promise.all(batch.map(async (choice) => {
        const currentPaid = String(choice.entry.data["Paid"] || "");
        const storedInvoiceId = String(
          choice.entry.data["Stripe Invoice Id"] || "",
        ).trim();
        checkedIds.add(choice.entry.guestId);
        const overdueChoice = choice.severity > 0;
        const lowPaid = currentPaid.trim().toLowerCase();
        if (lowPaid === "cancelled" || lowPaid === "canceled") return;
        if (guestPaidIsFirstNotice(currentPaid)) return;
        if (guestPaidIsFinalNotice(currentPaid)) return;
        if (guestPaidIsToBeCancelled(currentPaid)) return;
        if (!overdueChoice && guestPaidLabelIsLocked(currentPaid)) {
          noteAlreadyPaid(choice.entry.guestId);
          return;
        }
        if (
          currentPaid.trim() === choice.label &&
          (!choice.invoiceId || storedInvoiceId === choice.invoiceId)
        ) {
          noteStillUnpaid(choice.entry.guestId);
          return;
        }
        const patch: Record<string, unknown> = {"Paid": choice.label};
        const invoicedNow = String(
          choice.entry.data["Invoiced"] || choice.entry.data["invoiced"] || "",
        ).trim().toLowerCase();
        if (!invoicedNow || invoicedNow === "no") {
          patch["Invoiced"] = "Yes";
          choice.entry.data["Invoiced"] = "Yes";
        }
        if (choice.invoiceId && (overdueChoice || !storedInvoiceId)) {
          patch["Stripe Invoice Id"] = choice.invoiceId;
          patch["Stripe Invoice Status"] = choice.invoiceStatus;
          if (choice.invoiceNumber) {
            patch["Stripe Invoice Number"] = choice.invoiceNumber;
          }
          if (choice.invoiceUrl) {
            patch["Stripe Invoice Url"] = choice.invoiceUrl;
          }
          choice.entry.data["Stripe Invoice Id"] = choice.invoiceId;
        }
        await choice.entry.ref.set(patch, {merge: true});
        choice.entry.data["Paid"] = choice.label;
        noteStillUnpaid(choice.entry.guestId);
      }));
    }

    // Second pass: recent paid Stripe invoices for unpaid / unlinked guests.
    let startingAfter: string | undefined;
    for (let page = 0; page < 10; page++) {
      const listParams: {
        status: "paid";
        created: {gte: number};
        limit: number;
        starting_after?: string;
      } = {
        status: "paid",
        created: {gte: createdGte},
        limit: 100,
      };
      if (startingAfter) listParams.starting_after = startingAfter;
      const list = await stripe.invoices.list(listParams);
      for (const invoice of list.data) {
        const invoiceFields: StripePaidInvoiceFields = {
          id: invoice.id,
          number: invoice.number,
          status: invoice.status,
          amount_remaining: invoice.amount_remaining,
          customer: invoice.customer,
          customer_email: invoice.customer_email,
          metadata: invoice.metadata as Record<string, string> | null,
          hosted_invoice_url: invoice.hosted_invoice_url,
          created: invoice.created,
        };
        const itemRef = await findGuestItemRefForStripeInvoice(
          db,
          invoiceFields,
          entries,
        );
        if (!itemRef) {
          summary.unmatchedStripe++;
          if (summary.unmatchedInvoiceIds.length < 40) {
            summary.unmatchedInvoiceIds.push(invoice.id);
          }
          continue;
        }
        if (filterGuestId && !itemRef.path.includes(`/${filterGuestId}/`)) {
          continue;
        }
        const result = await applyStripePaidInvoiceToGuest(
          itemRef,
          invoiceFields,
        );
        const guestIdFromPath = itemRef.parent.id;
        checkedIds.add(guestIdFromPath);
        if (result.updated) {
          noteUpdated(guestIdFromPath);
        } else if (result.alreadyPaid) {
          noteAlreadyPaid(guestIdFromPath);
        }
      }
      if (!list.has_more || list.data.length === 0) break;
      startingAfter = list.data[list.data.length - 1].id;
    }

    summary.checked = checkedIds.size;
    summary.alreadyPaid = alreadyPaidIds.size;
    summary.openOrUnpaid = stillUnpaidIds.size;
    summary.updated = updatedIds.size;
    summary.updatedGuestIds = Array.from(updatedIds);

    logger.info("reconcileStripePaidInvoicesHttp done", summary);
    res.status(200).json(summary);
  } catch (err) {
    logger.error("reconcileStripePaidInvoicesHttp", {err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Stripe paid-invoice reconcile failed.",
    });
  }
});

/**
 * Flatten a Stripe Invoice into a plain JSON object safe for Firestore / UI.
 * @param {Record<string, unknown>} invoice Stripe invoice-like object.
 * @return {Record<string, unknown>} Plain JSON representation.
 */
function stripeInvoiceToJson(
  invoice: Record<string, unknown>
): Record<string, unknown> {
  return JSON.parse(JSON.stringify(invoice)) as Record<string, unknown>;
}

/**
 * Build a display/import row from a Stripe Invoice (one invoice = one JSON).
 * @param {Record<string, unknown>} invoice Stripe invoice-like object.
 * @return {Record<string, unknown>} Import document fields.
 */
function stripeInvoiceImportFields(
  invoice: Record<string, unknown>
): Record<string, unknown> {
  const meta = (invoice.metadata || {}) as Record<string, string>;
  const customerRaw = invoice.customer;
  let customerId = "";
  let customerNameFromObj = "";
  if (typeof customerRaw === "string") {
    customerId = customerRaw;
  } else if (customerRaw && typeof customerRaw === "object") {
    const cust = customerRaw as Record<string, unknown>;
    customerId = String(cust.id || "").trim();
    if (!cust.deleted) {
      customerNameFromObj = String(cust.name || "").trim();
    }
  }
  let customerName = String(invoice.customer_name || "").trim();
  if (!customerName) customerName = customerNameFromObj;
  return {
    id: String(invoice.id || "").trim(),
    number: invoice.number != null ? String(invoice.number) : null,
    status: invoice.status != null ? String(invoice.status) : null,
    currency: invoice.currency != null ? String(invoice.currency) : null,
    total: invoice.total ?? null,
    amount_due: invoice.amount_due ?? null,
    amount_paid: invoice.amount_paid ?? null,
    amount_remaining: invoice.amount_remaining ?? null,
    customer: customerId || null,
    customer_email: invoice.customer_email != null ?
      String(invoice.customer_email) :
      null,
    customer_name: customerName || null,
    hosted_invoice_url: invoice.hosted_invoice_url != null ?
      String(invoice.hosted_invoice_url) :
      null,
    invoice_pdf: invoice.invoice_pdf != null ?
      String(invoice.invoice_pdf) :
      null,
    created: invoice.created ?? null,
    due_date: invoice.due_date ?? null,
    guestId: String(meta.guestId || "").trim() || null,
    stripe: stripeInvoiceToJson(invoice),
  };
}

/**
 * Import Stripe invoices into Firestore (one invoice = one JSON doc) and
 * return them for the Finances Invoices table.
 * POST JSON: { lookbackDays?: number } (default 365, max 730; 0 = all).
 * Writes: tbs/Invoices/items/{invoiceId}
 */
export const importStripeInvoicesHttp = onRequest({
  secrets: [stripeSecretParam],
  timeoutSeconds: 300,
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const stripeSecret = String(stripeSecretParam.value() || "").trim();
  if (!stripeSecret) {
    res.status(500).json({
      error: "Missing STRIPE_SECRET_KEY in functions environment.",
    });
    return;
  }
  const stripe = new Stripe(stripeSecret);
  const body = (req.body || {}) as Record<string, unknown>;
  const lookbackDaysRaw = Number(body.lookbackDays);
  const lookbackDays = Number.isFinite(lookbackDaysRaw) ?
    Math.min(Math.max(Math.floor(lookbackDaysRaw), 0), 730) :
    365;
  const createdGte = lookbackDays > 0 ?
    Math.floor(Date.now() / 1000) - (lookbackDays * 86400) :
    undefined;

  const db = getFirestore();
  const itemsCol = db.collection("tbs").doc("Invoices").collection("items");
  const invoices: Record<string, unknown>[] = [];
  let imported = 0;
  let startingAfter: string | undefined;

  try {
    for (let page = 0; page < 20; page++) {
      const listParams: {
        limit: number;
        expand: string[];
        created?: {gte: number};
        starting_after?: string;
      } = {
        limit: 100,
        expand: ["data.customer"],
      };
      if (createdGte != null) {
        listParams.created = {gte: createdGte};
      }
      if (startingAfter) listParams.starting_after = startingAfter;
      const list = await stripe.invoices.list(listParams);
      for (const invoice of list.data) {
        const fields = stripeInvoiceImportFields(
          invoice as unknown as Record<string, unknown>
        );
        const docId = String(fields.id || "").trim();
        if (!docId) continue;
        await itemsCol.doc(docId).set({
          ...fields,
          importedAt: FieldValue.serverTimestamp(),
        }, {merge: true});
        imported++;
        invoices.push(fields);
      }
      if (!list.has_more || list.data.length === 0) break;
      startingAfter = list.data[list.data.length - 1].id;
    }

    invoices.sort((a, b) => {
      const ac = Number(a.created || 0);
      const bc = Number(b.created || 0);
      return bc - ac;
    });

    const summary = {
      ok: true,
      imported,
      lookbackDays,
      invoices,
    };
    logger.info("importStripeInvoicesHttp done", {
      imported,
      lookbackDays,
      count: invoices.length,
    });
    res.status(200).json(summary);
  } catch (err) {
    logger.error("importStripeInvoicesHttp", {err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Stripe invoice import failed.",
    });
  }
});

/**
 * Guest workflow: send invitation HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Guest invitation/
 * Guest invitation `Value`
 * as Registration@…
 * using server-side Gmail OAuth (refresh token). Sets Invited=Yes + log line.
 * Expects JSON: { guestId }.
 */
export const sendGuestInviteHttp = onRequest({
  secrets: [
    gmailSendClientIdParam,
    gmailSendClientSecretParam,
    gmailSendRefreshTokenParam,
    gmailSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const guestId = String(body.guestId || "").trim();
  if (!guestId) {
    res.status(400).json({error: "Missing guestId."});
    return;
  }

  const fromAddress = String(gmailSendFromParam.value() || "").trim();
  if (!fromAddress || !fromAddress.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SEND_FROM secret.",
    });
    return;
  }

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Guests")
    .collection(guestId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Guest item not found."});
      return;
    }
    const data = snap.data() || {};
    if (!guestInviteAllowed(data)) {
      res.status(400).json({
        error: "Invite is only available when Invited is Reserve, " +
          "or when Read is Yes and Invited is No.",
      });
      return;
    }

    const email = pickGuestEmail(data);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({error: "Guest has no valid email."});
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }
    const inviteTemplate = await loadGuestInvitationHtml(db, location);
    const htmlTemplate = inviteTemplate.html;
    if (!String(htmlTemplate).trim()) {
      res.status(500).json({
        error: "Guest invitation template is empty in " +
          presetValueDocPath(location, "Guest invitation") + ".",
      });
      return;
    }

    const firstName = String(
      data.Name || data.name || data["First name"] || data.firstName || "",
    ).trim();
    const lastName = String(
      data["Last name"] || data.lastName || data.LastName || "",
    ).trim();
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const inviteTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: `${firstName} ${lastName}`.trim(),
    };
    const subject = emailSubjectFromTopic(
      inviteTemplate.topic,
      inviteTokens,
    );
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "Guest invitation") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(htmlTemplate, inviteTokens);

    const accessToken = await refreshGmailSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    const inviteLogLine = guestLogInvitationEmailedLine();
    const invitedDate = formatGuestInvoicedDateDisplay(new Date());
    await itemRef.set({
      "Invited": "Yes",
      "Invited date": invitedDate,
      "Log": FieldValue.arrayUnion(inviteLogLine),
    }, {merge: true});

    logger.info("sendGuestInviteHttp ok", {
      guestId,
      to: email,
      from: fromAddress,
      invitedDate,
    });

    res.status(200).json({
      ok: true,
      guestId,
      to: email,
      from: fromAddress,
      invitedDate,
      message: firstName ?
        "Invite is sent to " + firstName :
        "Invite is sent.",
    });
  } catch (err) {
    logger.error("sendGuestInviteHttp failed", {guestId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send invitation.",
    });
  }
});

/**
 * Guest workflow: send waiting-list HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Guest sent to reserves/
 * Guest sent to reserves `Value` as Registration@…
 * using server-side Gmail OAuth (refresh token).
 * Sets Invited=Reserve + log line.
 * Expects JSON: { guestId }.
 */
export const sendGuestToReservesHttp = onRequest({
  secrets: [
    gmailSendClientIdParam,
    gmailSendClientSecretParam,
    gmailSendRefreshTokenParam,
    gmailSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const guestId = String(body.guestId || "").trim();
  if (!guestId) {
    res.status(400).json({error: "Missing guestId."});
    return;
  }

  const fromAddress = String(gmailSendFromParam.value() || "").trim();
  if (!fromAddress || !fromAddress.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SEND_FROM secret.",
    });
    return;
  }

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Guests")
    .collection(guestId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Guest item not found."});
      return;
    }
    const data = snap.data() || {};
    if (!guestSentToReservesAllowed(data)) {
      res.status(400).json({
        error: "Send to reserves is only available when Invited is No.",
      });
      return;
    }

    const email = pickGuestEmail(data);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({error: "Guest has no valid email."});
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }

    const reservesTemplate = await loadGuestSentToReservesHtml(db, location);
    const htmlTemplate = reservesTemplate.html;
    if (!String(htmlTemplate).trim()) {
      res.status(500).json({
        error: "Guest sent to reserves template is empty in " +
          "tbs/Pre-sets/" + location + "/" + location +
          "/Guest sent to reserves/Guest sent to reserves.",
      });
      return;
    }

    const guestName = pickGuestFirstAndLastName(data);
    const firstName = String(
      data.Name || data.name || data["First name"] || data.firstName || "",
    ).trim();
    const lastName = String(
      data["Last name"] || data.lastName || data.LastName || "",
    ).trim();
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const reservesTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: guestName,
    };
    const subject = emailSubjectFromTopic(
      reservesTemplate.topic,
      reservesTokens,
    );
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "Guest sent to reserves") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(htmlTemplate, reservesTokens);

    const accessToken = await refreshGmailSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    const logLine = guestLogSentToReservesLine();
    await itemRef.set({
      Invited: "Reserve",
      Log: FieldValue.arrayUnion(logLine),
    }, {merge: true});

    logger.info("sendGuestToReservesHttp ok", {
      guestId,
      to: email,
      from: fromAddress,
      location,
    });

    res.status(200).json({
      ok: true,
      guestId,
      to: email,
      from: fromAddress,
      logLine,
      message: guestName ?
        "Waiting-list e-mail sent to " + guestName :
        "Waiting-list e-mail sent.",
    });
  } catch (err) {
    logger.error("sendGuestToReservesHttp failed", {guestId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send waiting-list e-mail.",
    });
  }
});

/**
 * Guest workflow: send gentle payment reminder HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/guests_gentle_reminder/
 * guests_gentle_reminder `Value`
 * as registration@tbs-zermatt.org.
 * Does not change Paid. Appends a log line.
 * Expects JSON: { guestId }.
 */
export const sendGuestGentleReminderHttp = onRequest({
  secrets: [
    gmailSendClientIdParam,
    gmailSendClientSecretParam,
    gmailSendRefreshTokenParam,
    gmailSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const guestId = String(body.guestId || "").trim();
  if (!guestId) {
    res.status(400).json({error: "Missing guestId."});
    return;
  }

  const configuredFrom = String(gmailSendFromParam.value() || "").trim();
  if (!configuredFrom || !configuredFrom.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SEND_FROM secret.",
    });
    return;
  }
  const fromAddress = "registration@tbs-zermatt.org";

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Guests")
    .collection(guestId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Guest item not found."});
      return;
    }
    const data = snap.data() || {};
    if (!guestPaidIsOverdue(data)) {
      res.status(400).json({
        error: "Payment reminder is only available when Paid is Overdue.",
      });
      return;
    }

    const email = pickGuestEmail(data);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({error: "Guest has no valid email."});
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }

    const template = await loadGuestGentleReminderTemplate(db, location);
    if (!String(template.html).trim()) {
      res.status(500).json({
        error: "Gentle reminder template is empty in " +
          "tbs/Pre-sets/" + location + "/" + location +
          "/guests_gentle_reminder/guests_gentle_reminder.",
      });
      return;
    }

    const firstName = String(
      data.Name || data.name || data["First name"] || data.firstName || "",
    ).trim();
    const lastName = String(
      data["Last name"] || data.lastName || data.LastName || "",
    ).trim();
    const guestName = pickGuestFirstAndLastName(data);
    const invoiceUrl = String(
      data["Stripe Invoice Url"] || data.stripeInvoiceUrl || "",
    ).trim();
    const invoiceNumber = String(
      data["Stripe Invoice Number"] || "",
    ).trim();
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const reminderTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: guestName,
      invoiceUrl,
      invoiceNumber,
    };
    const subject = emailSubjectFromTopic(template.topic, reminderTokens);
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "guests_gentle_reminder") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(template.html, reminderTokens);

    const accessToken = await refreshGmailSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    const logLine = guestLogGentleReminderLine();
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(itemRef);
      const lines = guestLogLinesFromData(fresh.data() || {});
      if (!lines.includes(logLine)) lines.push(logLine);
      tx.set(itemRef, {
        "Paid": "First notice",
        "Log": lines,
      }, {merge: true});
    });

    logger.info("sendGuestGentleReminderHttp ok", {
      guestId,
      to: email,
      from: fromAddress,
      location,
    });

    res.status(200).json({
      ok: true,
      guestId,
      to: email,
      from: fromAddress,
      logLine,
      message: guestName ?
        "Payment reminder sent to " + guestName :
        "Payment reminder sent.",
    });
  } catch (err) {
    logger.error("sendGuestGentleReminderHttp failed", {guestId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send payment reminder.",
    });
  }
});

/**
 * Guest workflow: send the final payment reminder HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/final_reminder/final_reminder
 * `Value` as registration@tbs-zermatt.org.
 * Allowed when Paid is First notice or First reminder.
 * On success sets Paid to Final notice and appends a log line.
 * Expects JSON: { guestId }.
 */
export const sendGuestFinalReminderHttp = onRequest({
  secrets: [
    gmailSendClientIdParam,
    gmailSendClientSecretParam,
    gmailSendRefreshTokenParam,
    gmailSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const guestId = String(body.guestId || "").trim();
  if (!guestId) {
    res.status(400).json({error: "Missing guestId."});
    return;
  }

  const configuredFrom = String(gmailSendFromParam.value() || "").trim();
  if (!configuredFrom || !configuredFrom.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SEND_FROM secret.",
    });
    return;
  }
  const fromAddress = "registration@tbs-zermatt.org";

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Guests")
    .collection(guestId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Guest item not found."});
      return;
    }
    const data = snap.data() || {};
    const paid = String(data.Paid ?? data.paid ?? "");
    if (!guestPaidIsFirstNotice(paid)) {
      res.status(400).json({
        error: "Final reminder is only available when Paid is First reminder.",
      });
      return;
    }

    const email = pickGuestEmail(data);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({error: "Guest has no valid email."});
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }

    const template = await loadGuestFinalReminderTemplate(db, location);
    if (!String(template.html).trim()) {
      res.status(500).json({
        error: "Final reminder template is empty in " +
          presetValueDocPath(location, "final_reminder") + ".",
      });
      return;
    }

    const firstName = String(
      data.Name || data.name || data["First name"] || data.firstName || "",
    ).trim();
    const lastName = String(
      data["Last name"] || data.lastName || data.LastName || "",
    ).trim();
    const guestName = pickGuestFirstAndLastName(data);
    const invoiceUrl = String(
      data["Stripe Invoice Url"] || data.stripeInvoiceUrl || "",
    ).trim();
    const invoiceNumber = String(
      data["Stripe Invoice Number"] || "",
    ).trim();
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const reminderTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: guestName,
      invoiceUrl,
      invoiceNumber,
    };
    const subject = emailSubjectFromTopic(template.topic, reminderTokens);
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "final_reminder") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(template.html, reminderTokens);

    const accessToken = await refreshGmailSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    const logLine = guestLogFinalReminderLine();
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(itemRef);
      const lines = guestLogLinesFromData(fresh.data() || {});
      if (!lines.includes(logLine)) lines.push(logLine);
      tx.set(itemRef, {
        "Paid": "Final notice",
        "Log": lines,
      }, {merge: true});
    });

    logger.info("sendGuestFinalReminderHttp ok", {
      guestId,
      to: email,
      from: fromAddress,
      location,
    });

    res.status(200).json({
      ok: true,
      guestId,
      to: email,
      from: fromAddress,
      logLine,
      message: guestName ?
        "Final reminder sent to " + guestName :
        "Final reminder sent.",
    });
  } catch (err) {
    logger.error("sendGuestFinalReminderHttp failed", {guestId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send final reminder.",
    });
  }
});

/**
 * Guest workflow: send the cancellation notice from
 * tbs/Pre-sets/{event_location}/{event_location}/Guest cancellation/
 * Guest cancellation. Topic is the subject and Value is the body.
 * Sent as info@tbs-zermatt.org.
 * Allowed when Paid is Final notice.
 * On success sets Paid to To be cancelled and appends a log line.
 * Expects JSON: { guestId }.
 */
export const sendGuestCancellationNoticeHttp = onRequest({
  secrets: [
    gmailSpeakerSendClientIdParam,
    gmailSpeakerSendClientSecretParam,
    gmailSpeakerSendRefreshTokenParam,
    gmailSpeakerSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const guestId = String(body.guestId || "").trim();
  if (!guestId) {
    res.status(400).json({error: "Missing guestId."});
    return;
  }

  const configuredFrom = String(
    gmailSpeakerSendFromParam.value() || "",
  ).trim();
  if (!configuredFrom || !configuredFrom.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SPEAKER_SEND_FROM secret.",
    });
    return;
  }
  const fromAddress = "info@tbs-zermatt.org";

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Guests")
    .collection(guestId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Guest item not found."});
      return;
    }
    const data = snap.data() || {};
    const paid = String(data.Paid ?? data.paid ?? "");
    if (!guestPaidIsFinalNotice(paid)) {
      res.status(400).json({
        error: "Cancellation notice is only available when Paid is " +
          "Final notice.",
      });
      return;
    }

    const email = pickGuestEmail(data);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({error: "Guest has no valid email."});
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }

    const template = await loadGuestCancellationNoticeTemplate(db, location);
    if (!String(template.html).trim()) {
      res.status(500).json({
        error: "Cancellation notice template is empty in " +
          presetValueDocPath(location, "Guest cancellation") + ".",
      });
      return;
    }

    const firstName = String(
      data.Name || data.name || data["First name"] || data.firstName || "",
    ).trim();
    const lastName = String(
      data["Last name"] || data.lastName || data.LastName || "",
    ).trim();
    const guestName = pickGuestFirstAndLastName(data);
    const invoiceUrl = String(
      data["Stripe Invoice Url"] || data.stripeInvoiceUrl || "",
    ).trim();
    const invoiceNumber = String(
      data["Stripe Invoice Number"] || "",
    ).trim();
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const noticeTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: guestName,
      invoiceUrl,
      invoiceNumber,
    };
    const subject = emailSubjectFromTopic(template.topic, noticeTokens);
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "Guest cancellation") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(template.html, noticeTokens);
    const cancelOn = guestCancelOnDateLabel();

    const accessToken = await refreshGmailSpeakerSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    const logLine = guestLogCancellationNoticeLine(cancelOn);
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(itemRef);
      const lines = guestLogLinesFromData(fresh.data() || {});
      if (!lines.includes(logLine)) lines.push(logLine);
      tx.set(itemRef, {
        "Paid": "To be cancelled",
        "Log": lines,
      }, {merge: true});
    });

    logger.info("sendGuestCancellationNoticeHttp ok", {
      guestId,
      to: email,
      from: fromAddress,
      location,
      cancelOn,
    });

    res.status(200).json({
      ok: true,
      guestId,
      to: email,
      from: fromAddress,
      logLine,
      cancelOn,
      message: guestName ?
        "Cancellation notice sent to " + guestName :
        "Cancellation notice sent.",
    });
  } catch (err) {
    logger.error("sendGuestCancellationNoticeHttp failed", {guestId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send cancellation notice.",
    });
  }
});

/**
 * Speaker workflow: send formal invitation HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Speakerinvitation/
 * Speakerinvitation `Value`
 * as info@…
 * using server-side Gmail OAuth
 * (GMAIL_SPEAKER_SEND_* secrets).
 * Sets Status/inviteStatus to Invited, Bio to Requested,
 * and a Speaker log line.
 * Expects JSON: { speakerId }.
 * Guest invite path (sendGuestInviteHttp) is unchanged.
 */
export const sendSpeakerInviteHttp = onRequest({
  secrets: [
    gmailSpeakerSendClientIdParam,
    gmailSpeakerSendClientSecretParam,
    gmailSpeakerSendRefreshTokenParam,
    gmailSpeakerSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const speakerId = String(body.speakerId || "").trim();
  if (!speakerId) {
    res.status(400).json({error: "Missing speakerId."});
    return;
  }

  const fromAddress = String(gmailSpeakerSendFromParam.value() || "").trim();
  if (!fromAddress || !fromAddress.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SPEAKER_SEND_FROM secret.",
    });
    return;
  }

  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Speakers")
    .collection(speakerId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Speaker item not found."});
      return;
    }
    const data = snap.data() || {};
    if (!speakerFormalInviteAllowed(data)) {
      res.status(400).json({
        error: "Formal invite is only available when Status is Confirmed.",
      });
      return;
    }

    const email = pickSpeakerEmail(data);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({
        error: "Speaker has no valid email in tbs/Speakers email field.",
      });
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }
    const template = await loadSpeakerInvitationFromSnippets(db, location);
    const htmlTemplate = String(template.html || "").trim();
    if (!htmlTemplate) {
      res.status(500).json({
        error: "Speaker invitation template is empty in " +
          presetValueDocPath(location, "Speakerinvitation") + ".",
      });
      return;
    }

    const firstName = pickSpeakerFirstName(data);
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const lastName = pickSpeakerLastName(data);
    const speakerTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: firstName,
    };
    const subject = emailSubjectFromTopic(template.topic, speakerTokens);
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "Speakerinvitation") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(htmlTemplate, speakerTokens);

    const accessToken = await refreshGmailSpeakerSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    const inviteLogLine = speakerLogFormalInviteSentLine();
    const invitedDate = formatGuestInvoicedDateDisplay(new Date());
    await itemRef.set({
      "Status": "Invited",
      "inviteStatus": "Invited",
      "bioStatus": "Requested",
      "invitedDate": invitedDate,
      "Invited date": invitedDate,
      "Speaker log": FieldValue.arrayUnion(inviteLogLine),
    }, {merge: true});

    logger.info("sendSpeakerInviteHttp ok", {
      speakerId,
      to: email,
      from: fromAddress,
      invitedDate,
    });

    res.status(200).json({
      ok: true,
      speakerId,
      to: email,
      from: fromAddress,
      invitedDate,
      logLine: inviteLogLine,
      message: firstName ?
        "Formal invite sent to " + firstName :
        "Formal invite sent.",
    });
  } catch (err) {
    logger.error("sendSpeakerInviteHttp failed", {speakerId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send speaker invitation.",
    });
  }
});

/**
 * Speaker workflow: send Request lodging HTML from
 * tbs/Pre-sets/{event_location}/{event_location}/Requestlodging/
 * Requestlodging `Value` as info@…
 * to hotel AlX with speaker in Cc.
 * Subject is the pre-set Topic, with {{ }} tags filled in.
 * On success sets Lodging to Requested + Speaker log line.
 * Expects JSON: { speakerId }.
 */
export const sendSpeakerRequestLodgingHttp = onRequest({
  secrets: [
    gmailSpeakerSendClientIdParam,
    gmailSpeakerSendClientSecretParam,
    gmailSpeakerSendRefreshTokenParam,
    gmailSpeakerSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const speakerId = String(body.speakerId || "").trim();
  if (!speakerId) {
    res.status(400).json({error: "Missing speakerId."});
    return;
  }

  const fromAddress = String(gmailSpeakerSendFromParam.value() || "").trim();
  if (!fromAddress || !fromAddress.includes("@")) {
    res.status(500).json({
      error: "Missing or invalid GMAIL_SPEAKER_SEND_FROM secret.",
    });
    return;
  }

  const toAddress = "reservation@hotelalexzermatt.com";
  const db = getFirestore();
  const itemRef = db
    .collection("tbs")
    .doc("Speakers")
    .collection(speakerId)
    .doc("item");

  try {
    const snap = await itemRef.get();
    if (!snap.exists) {
      res.status(404).json({error: "Speaker item not found."});
      return;
    }
    const data = snap.data() || {};
    if (!speakerRequestLodgingAllowed(data)) {
      res.status(400).json({
        error:
          "Request lodging is only available when Status is Invited " +
          "and Lodging is No.",
      });
      return;
    }

    const speakerEmail = pickSpeakerEmail(data);
    if (
      !speakerEmail ||
      /[\r\n]/.test(speakerEmail) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(speakerEmail)
    ) {
      res.status(400).json({
        error: "Speaker has no valid email in tbs/Speakers email field.",
      });
      return;
    }

    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }
    const lodgingTemplate = await loadRequestLodgingHtmlFromSnippets(
      db,
      location,
    );
    const htmlTemplate = String(lodgingTemplate.html || "").trim();
    if (!htmlTemplate) {
      res.status(500).json({
        error: "Request lodging template is empty in " +
          presetValueDocPath(location, "Requestlodging") + ".",
      });
      return;
    }

    const firstName = pickSpeakerFirstName(data);
    const lastName = pickSpeakerLastName(data);
    const eventDatesLabel = eventDatesAfterCommaForCurrentEvent(
      settingsData,
      eventLabel,
    );
    const lodgingTokens = {
      event: eventLabel,
      eventDates: eventDatesLabel,
      firstName,
      lastName,
      name: `${firstName} ${lastName}`.trim(),
    };
    const subject = emailSubjectFromTopic(
      lodgingTemplate.topic,
      lodgingTokens,
    );
    if (!subject) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, "Requestlodging") + ".",
      });
      return;
    }
    const html = fillObservedEmailTokens(htmlTemplate, lodgingTokens);

    const accessToken = await refreshGmailSpeakerSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: toAddress,
      cc: speakerEmail,
      subject,
      html,
    });

    const lodgingLogLine = speakerLogLodgingRequestedLine();
    await itemRef.set({
      "lodging": "Requested",
      "Lodging": "Requested",
      "Speaker log": FieldValue.arrayUnion(lodgingLogLine),
    }, {merge: true});

    logger.info("sendSpeakerRequestLodgingHttp ok", {
      speakerId,
      to: toAddress,
      cc: speakerEmail,
      from: fromAddress,
    });

    res.status(200).json({
      ok: true,
      speakerId,
      to: toAddress,
      cc: speakerEmail,
      from: fromAddress,
      lodging: "Requested",
      logLine: lodgingLogLine,
      message: firstName ?
        "Lodging requested for " + firstName :
        "Lodging requested.",
    });
  } catch (err) {
    logger.error("sendSpeakerRequestLodgingHttp failed", {speakerId, err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Failed to send lodging request.",
    });
  }
});

/**
 * Upload content image via Admin SDK to avoid client Storage rule issues.
 * Expects JSON: { docId, fileName, contentType, dataBase64 }.
 */
export const uploadContentImageHttp = onRequest({
  serviceAccount: "tbs-app-e2062@appspot.gserviceaccount.com",
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  try {
    const slugPart = (input: unknown): string => {
      let t = String(input ?? "")
        .trim()
        .toLowerCase()
        .replace(/[\s/]+/g, "-")
        .replace(/[^a-z0-9-]+/g, "")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      if (!t) t = "x";
      return t.slice(0, 120);
    };
    const body = (req.body || {}) as Record<string, unknown>;
    const docId = String(body.docId || "").trim();
    const eventRaw = body.event;
    const nameRaw = body.name;
    const fileNameRaw = String(body.fileName || "image").trim();
    const contentTypeRaw = String(body.contentType || "image/jpeg").trim();
    const dataBase64Raw = String(body.dataBase64 || "").trim();

    if (!docId) {
      res.status(400).json({error: "Missing docId."});
      return;
    }
    if (!dataBase64Raw) {
      res.status(400).json({error: "Missing dataBase64."});
      return;
    }

    const safeDocId = docId.replace(/[^a-zA-Z0-9_-]+/g, "");
    if (!safeDocId) {
      res.status(400).json({error: "Invalid docId."});
      return;
    }
    const safeContentType =
      /^[a-z]+\/[a-z0-9.+-]+$/i.test(contentTypeRaw) ?
        contentTypeRaw :
        "image/jpeg";

    /**
     * Stable object name under thumbnails folder (matches Airtable sync).
     * @param {string} contentType MIME type.
     * @param {string} uploadedName Original filename fallback.
     * @return {string} e.g. `image.png`.
     */
    const imageBasename = (
      contentType: string,
      uploadedName: string,
    ): string => {
      const ct = String(contentType || "").toLowerCase();
      if (ct.includes("png")) return "image.png";
      if (ct.includes("webp")) return "image.webp";
      if (ct.includes("gif")) return "image.gif";
      if (ct.includes("jpeg") || ct.includes("jpg")) return "image.jpg";
      const fn = String(uploadedName || "").toLowerCase();
      const m = fn.match(/\.([a-z0-9]+)$/i);
      if (m) return `image.${m[1].toLowerCase()}`;
      return "image.jpg";
    };
    const base64 = dataBase64Raw.includes(",") ?
      dataBase64Raw.split(",").pop() || "" :
      dataBase64Raw;
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.length) {
      res.status(400).json({error: "Invalid image payload."});
      return;
    }

    const bucket = getStorage().bucket("tbs-app-e2062.firebasestorage.app");
    const eventStr = Array.isArray(eventRaw) ?
      eventRaw.filter(Boolean).join("-") :
      String(eventRaw || "");
    const nameStr = String(nameRaw || "");
    const eventPart = slugPart(eventStr);
    const namePart = slugPart(nameStr);
    const slugBase = `${eventPart}-${namePart}`.replace(/^-+|-+$/g, "");
    const slug = slugBase && slugBase !== "-" ?
      slugBase :
      slugPart(safeDocId || "content");
    const thumbPrefix = `TBS/thumbnails/${slug}/`;
    const objectName = imageBasename(safeContentType, fileNameRaw);
    const objectPath = `${thumbPrefix}${objectName}`;

    const [existingInFolder] = await bucket.getFiles({prefix: thumbPrefix});
    for (const existing of existingInFolder) {
      const n = existing.name || "";
      if (!n.startsWith(thumbPrefix)) continue;
      const base = n.slice(thumbPrefix.length);
      if (!/^image\.[a-z0-9]+$/i.test(base)) continue;
      try {
        await existing.delete({ignoreNotFound: true});
      } catch (delErr) {
        logger.warn("uploadContentImageHttp: remove old image", {
          name: n,
          err: delErr,
        });
      }
    }

    const file = bucket.file(objectPath);
    const downloadToken = randomUUID();
    await file.save(bytes, {
      metadata: {
        contentType: safeContentType,
        metadata: {
          firebaseStorageDownloadTokens: downloadToken,
        },
      },
      resumable: false,
    });
    const bucketName = bucket.name;
    const encodedPath = encodeURIComponent(objectPath);
    const downloadUrl =
      `https://firebasestorage.googleapis.com/v0/b/${bucketName}` +
      `/o/${encodedPath}?alt=media&token=${downloadToken}`;

    logger.info("uploadContentImageHttp ok", {
      docId: safeDocId,
      path: objectPath,
      downloadUrl: downloadUrl,
      size: bytes.length,
      contentType: safeContentType,
    });
    res.status(200).json({
      ok: true,
      path: objectPath,
      downloadUrl: downloadUrl,
    });
  } catch (err) {
    logger.error("uploadContentImageHttp failed", {err});
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to upload image.",
    });
  }
});

/**
 * Slug for guest id segments (event + first + last name).
 * @param {unknown} input Raw string.
 * @return {string} Alphanumeric slug segment.
 */
function registrationSlugPart(input: unknown): string {
  let t = String(input ?? "")
    .trim()
    .replace(/[\s/]+/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "");
  if (!t) t = "x";
  return t.slice(0, 80);
}

const REGISTRATION_DEFAULT_EVENT = "TBS27";
const REGISTRATION_ALLOWED_EVENTS = new Set([
  "TBS27",
  "TBS Alaska",
]);

/**
 * Resolves guest Event from the request body.
 * Missing/empty defaults to TBS27 (home form). Unknown values are rejected.
 * @param {unknown} input Raw event from JSON body.
 * @return {string|null} Allowed event label, or null if invalid.
 */
function resolveRegistrationEvent(input: unknown): string | null {
  const t = String(input ?? "").trim();
  if (!t) return REGISTRATION_DEFAULT_EVENT;
  if (REGISTRATION_ALLOWED_EVENTS.has(t)) return t;
  return null;
}

/**
 * Builds base guest document id: event + first + last (no separators).
 * @param {string} event Current event label.
 * @param {string} firstName Guest first name.
 * @param {string} lastName Guest last name.
 * @return {string} Firestore subcollection id.
 */
function buildRegistrationGuestId(
  event: string,
  firstName: string,
  lastName: string,
): string {
  const ev = registrationSlugPart(event);
  const first = registrationSlugPart(firstName);
  const last = registrationSlugPart(lastName);
  const id = `${ev}${first}${last}`.slice(0, 150);
  return id || "guest";
}

/**
 * YYYY-MM-DD for Application date.
 * @param {Date} date Submit timestamp.
 * @return {string} Date string.
 */
function formatApplicationDate(date: Date): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Public registration: writes `tbs/Guests/{guestId}/item` and updates manifest.
 * Expects JSON body with form fields (no reCAPTCHA).
 */
export const submitRegistrationHttp = onRequest({
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const firstName = String(body.firstName || "").trim();
    const lastName = String(body.lastName || "").trim();
    const email = String(body.email || "").trim();
    const emailConfirm = String(body.emailConfirm || "").trim();
    const cityRegion = String(body.cityRegion || "").trim();
    const country = String(body.country || "").trim();
    const employer1 = String(body.employer1 || "").trim();
    const employer2 = String(body.employer2 || "").trim();
    const trainingLevel = String(body.trainingLevel || "").trim();
    const veryBriefBio = String(body.veryBriefBio || "").trim();
    const pastTbs = String(body.pastTbs || "").trim();

    const baseSpeciality = Array.isArray(body.baseSpeciality) ?
      body.baseSpeciality.map((v) => String(v || "").trim()).filter(Boolean) :
      [];
    const clinicalContext = Array.isArray(body.clinicalContext) ?
      body.clinicalContext.map((v) => String(v || "").trim()).filter(Boolean) :
      [];

    if (!firstName || !lastName) {
      res.status(400).json({error: "First and last name are required."});
      return;
    }
    if (!email || !email.includes("@")) {
      res.status(400).json({error: "A valid email is required."});
      return;
    }
    if (email !== emailConfirm) {
      res.status(400).json({error: "Email addresses must match."});
      return;
    }
    if (!cityRegion || !country || !employer1) {
      res.status(400).json({
        error: "City/region, country, and employer 1 are required.",
      });
      return;
    }
    if (!baseSpeciality.length) {
      res.status(400).json({
        error: "Select at least one base medical speciality.",
      });
      return;
    }
    if (!trainingLevel) {
      res.status(400).json({error: "Level of training is required."});
      return;
    }
    if (!clinicalContext.length) {
      res.status(400).json({error: "Select at least one clinical context."});
      return;
    }
    if (pastTbs !== "Yes" && pastTbs !== "No") {
      res.status(400).json({
        error: "Please indicate whether you have attended TBS in the past.",
      });
      return;
    }

    const event = resolveRegistrationEvent(body.event);
    if (!event) {
      res.status(400).json({error: "Invalid event."});
      return;
    }

    const db = getFirestore();
    const submittedAt = new Date();
    const applicationDate = formatApplicationDate(submittedAt);

    const parentRef = db.collection("tbs").doc("Guests");
    const baseGuestId = buildRegistrationGuestId(event, firstName, lastName);
    let guestId = baseGuestId;
    let suffix = 0;
    let itemSnap = await parentRef.collection(guestId).doc("item").get();
    while (itemSnap.exists) {
      suffix += 1;
      guestId = `${baseGuestId}${suffix}`.slice(0, 150);
      itemSnap = await parentRef.collection(guestId).doc("item").get();
    }
    const guestsCol = parentRef.collection(guestId);

    const itemPayload: Record<string, unknown> = {
      "Name": firstName,
      "Last Name": lastName,
      "E-mail": email,
      "City/region": cityRegion,
      "Country": country,
      "Employer 1": employer1,
      "Employer 2": employer2,
      "Base medical speciality": baseSpeciality,
      "Level of Training": trainingLevel,
      "Clinical context": clinicalContext,
      "Brief bio": veryBriefBio,
      "Past TBS?": pastTbs,
      "Application date": applicationDate,
      "Attended": false,
      "Briefed": "No",
      "CME sent": "No",
      "Event": event,
      "Invited": "No",
      "Invoiced": "No",
      "Paid": "No",
      "Read": "No",
      "Log": [guestLogApplicationReceivedLine()],
    };

    await guestsCol.doc("item").set(itemPayload, {merge: false});
    await parentRef.set(
      {guestIds: FieldValue.arrayUnion(guestId)},
      {merge: true},
    );

    logger.info("submitRegistrationHttp ok", {guestId, event, email});
    res.status(200).json({ok: true, guestId, event});
  } catch (err) {
    logger.error("submitRegistrationHttp failed", {err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Registration could not be saved.",
    });
  }
});

/**
 * Lists subcollections under a document in `tbs/Lodging`.
 * House names are subcollections of `tbs/Lodging/{event}/{event}`.
 * Room names are subcollections of `…/{house}/{house}`.
 * Browser clients cannot call Firestore listCollectionIds (403).
 * Expects JSON: { segments: string[] } — an even-length document path.
 */
export const listTbsLodgingCollectionIdsHttp = onRequest({
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const raw = Array.isArray(body.segments) ? body.segments : [];
  const segments = raw
    .map((part) => String(part || "").trim())
    .filter(Boolean);
  if (
    segments.length < 4 ||
    segments.length % 2 !== 0 ||
    segments[0] !== "tbs" ||
    segments[1] !== "Lodging" ||
    segments.some((part) => part.includes("/") || part === "." || part === "..")
  ) {
    res.status(400).json({error: "Path must be a document under tbs/Lodging."});
    return;
  }

  try {
    const db = getFirestore();
    let ref: DocumentReference = db.collection(segments[0]).doc(segments[1]);
    for (let i = 2; i < segments.length; i += 2) {
      ref = ref.collection(segments[i]).doc(segments[i + 1]);
    }
    const cols = await ref.listCollections();
    const collectionIds = cols
      .map((col) => String(col.id || "").trim())
      .filter(Boolean);
    res.status(200).json({collectionIds});
  } catch (err) {
    logger.error("listTbsLodgingCollectionIdsHttp failed", {err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Could not list lodging.",
    });
  }
});

/**
 * Lists every subcollection under document `tbs/Team`.
 * Each subcollection is one team member. Browser clients cannot call
 * Firestore listCollectionIds (403).
 */
export const listTbsTeamCollectionIdsHttp = onRequest({
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  try {
    const db = getFirestore();
    const cols = await db.collection("tbs").doc("Team").listCollections();
    const collectionIds = cols
      .map((col) => String(col.id || "").trim())
      .filter(Boolean);
    res.status(200).json({collectionIds});
  } catch (err) {
    logger.error("listTbsTeamCollectionIdsHttp failed", {err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Could not list team members.",
    });
  }
});

/**
 * Lists every subcollection under document `tbs/Contacts`.
 * Each subcollection is one contact. Browser clients cannot call
 * Firestore listCollectionIds (403).
 */
export const listTbsContactsCollectionIdsHttp = onRequest({
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  try {
    const db = getFirestore();
    const cols = await db.collection("tbs").doc("Contacts").listCollections();
    const collectionIds = cols
      .map((col) => String(col.id || "").trim())
      .filter(Boolean);
    res.status(200).json({collectionIds});
  } catch (err) {
    logger.error("listTbsContactsCollectionIdsHttp failed", {err});
    res.status(500).json({
      error: err instanceof Error ?
        err.message :
        "Could not list contacts.",
    });
  }
});

/**
 * Send one bulk e-mail as updates@tbs-zermatt.org.
 * Uses GMAIL_UPDATES_SEND_* only. Never the registration mailbox.
 * The pre-set must be Type e-mail and Where bulk_e-mails under the
 * current event location. The recipient is one guest or speaker item.
 * Expects JSON: { field, kind: "guest"|"speaker", id }.
 */
export const sendBulkEmailHttp = onRequest({
  secrets: [
    gmailUpdatesSendClientIdParam,
    gmailUpdatesSendClientSecretParam,
    gmailUpdatesSendRefreshTokenParam,
    gmailUpdatesSendFromParam,
  ],
  invoker: "public",
  cors: true,
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({error: "Method not allowed"});
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const field = String(body.field || "").trim();
  const kind = String(body.kind || "").trim().toLowerCase();
  const id = String(body.id || "").trim();
  if (!field || /[\\/]/.test(field) || field === "." || field === "..") {
    res.status(400).json({error: "Invalid bulk e-mail."});
    return;
  }
  if ((kind !== "guest" && kind !== "speaker") || !id || /[\\/]/.test(id)) {
    res.status(400).json({error: "Missing bulk e-mail recipient."});
    return;
  }

  const configuredFrom = String(gmailUpdatesSendFromParam.value() || "").trim();
  try {
    assertEmailerFromAddress(configuredFrom);
  } catch (fromErr) {
    res.status(500).json({
      error: fromErr instanceof Error ?
        fromErr.message :
        "E-mailer must send as updates@tbs-zermatt.org.",
    });
    return;
  }
  const fromAddress = EMAILER_FROM_ADDRESS;
  const db = getFirestore();

  try {
    const settingsData = await loadTbsSettingsData(db);
    const eventLabel = currentEventFromSettingsData(settingsData);
    if (!eventLabel) {
      res.status(500).json({error: "Current event is not set."});
      return;
    }
    const location = await loadEventLocationForEvent(db, eventLabel);
    if (!location) {
      res.status(500).json({
        error: "event_location is missing for the current event.",
      });
      return;
    }

    const presetSnap = await tbsPresetValueDocRef(db, field, location).get();
    if (!presetSnap.exists) {
      res.status(404).json({
        error: "Bulk e-mail not found at " +
          presetValueDocPath(location, field) + ".",
      });
      return;
    }
    const preset = (presetSnap.data() || {}) as Record<string, unknown>;
    const presetType = String(preset.Type || "").trim().toLowerCase();
    const presetWhere = String(preset.Where || "").trim().toLowerCase();
    if (presetType !== "e-mail" || presetWhere !== "bulk_e-mails") {
      res.status(400).json({error: "That pre-set is not a bulk e-mail."});
      return;
    }
    const htmlTemplate = presetHtmlFromField(
      preset[FIRESTORE_TBS_PRESET_VALUE_FIELD],
    );
    const topic = presetTopicFromData(preset);
    if (!String(htmlTemplate).trim()) {
      res.status(500).json({
        error: "Bulk e-mail template is empty in " +
          presetValueDocPath(location, field) + ".",
      });
      return;
    }
    if (!topic.trim()) {
      res.status(500).json({
        error: "E-mail topic is empty in " +
          presetValueDocPath(location, field) + ".",
      });
      return;
    }

    const itemRef = db
      .collection("tbs")
      .doc(kind === "guest" ? "Guests" : "Speakers")
      .collection(id)
      .doc("item");
    const personSnap = await itemRef.get();
    if (!personSnap.exists) {
      res.status(404).json({error: "Contact not found."});
      return;
    }
    const person = (personSnap.data() || {}) as Record<string, unknown>;
    const email = kind === "guest" ?
      pickGuestEmail(person) :
      pickSpeakerEmail(person);
    if (
      !email ||
      /[\r\n]/.test(email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      res.status(400).json({error: "Contact has no valid email."});
      return;
    }

    const firstName = kind === "guest" ?
      String(
        person.Name || person.name ||
        person["First name"] || person.firstName || "",
      ).trim() :
      pickSpeakerFirstName(person);
    const lastName = kind === "guest" ?
      String(
        person["Last name"] || person.lastName || person.LastName || "",
      ).trim() :
      pickSpeakerLastName(person);
    const fullName = `${firstName} ${lastName}`.trim();
    const tokens = {
      event: eventLabel,
      eventDates: eventDatesAfterCommaForCurrentEvent(settingsData, eventLabel),
      firstName,
      lastName,
      name: fullName || firstName || lastName,
      invoiceUrl: kind === "guest" ?
        String(
          person["Stripe Invoice Url"] || person.stripeInvoiceUrl || "",
        ).trim() :
        "",
      invoiceNumber: kind === "guest" ?
        String(person["Stripe Invoice Number"] || "").trim() :
        "",
    };
    const subject = emailSubjectFromTopic(topic, tokens);
    if (!subject) {
      res.status(500).json({error: "E-mail topic is empty."});
      return;
    }
    const html = fillObservedEmailTokens(htmlTemplate, tokens);
    const accessToken = await refreshGmailUpdatesSendAccessToken();
    await sendGmailHtmlMessage(accessToken, {
      from: fromAddress,
      to: email,
      subject,
      html,
    });

    let logLine = bulkEmailSentLogLine(field);
    try {
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(itemRef);
        const freshData = (fresh.data() || {}) as Record<string, unknown>;
        const logField = bulkEmailLogFieldName(kind, freshData);
        const lines = logLinesFromField(freshData, logField);
        lines.push(logLine);
        tx.set(itemRef, {[logField]: lines}, {merge: true});
      });
    } catch (logErr) {
      logLine = "";
      logger.error("sendBulkEmailHttp log update failed", {
        field,
        kind,
        id,
        logErr,
      });
    }

    logger.info("sendBulkEmailHttp ok", {
      field,
      kind,
      id,
      to: email,
      from: fromAddress,
      location,
      logLine,
    });
    res.status(200).json({ok: true, to: email, subject, logLine});
  } catch (err) {
    logger.error("sendBulkEmailHttp failed", {field, kind, id, err});
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to send bulk e-mail.",
    });
  }
});
