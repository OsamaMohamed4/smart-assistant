// Estate (e-statee.com): the real-estate ERP the client's companies run their
// sales in, each on its own address (Maheer's is maher.e-statee.com). A
// request the agent files on a call goes on to the company's Estate as a new
// attention request -- a lead -- through the endpoint Estate documents for
// Make & Zapier (https://api-docs.e-statee.com/new-attention-request-19392637e0):
//
//   POST {company's Estate}/api/v1/make/attention-request/attention-request-store
//   Authorization: Bearer {the company's Estate API key}
//   form-encoded body
//
// What Estate asked for, in its reply of 2026-10-21 (relayed by the client):
// the customer's name, phone, the project they are interested in, and their
// notes; rooms, district, budget and the like when the call has them; no
// email and no campaign data. `platform` is `ai_chat`. The project goes as
// its short code in project_codes[0] (M-10 for Maheer, W-38 for Wakan), not
// as an id. Both companies' projects live on one Estate, Maheer's address,
// with one key -- told apart by the project code.
//
// What goes:
//   - name, phone (from the call record, never from the model), platform,
//     project_codes[0] for the project the customer named, and a note with
//     whatever has no field of its own, labelled as on the requests page.
//   - The project code is Estate's form, made from the company's letter (W for
//     Wakan, M for Maheer -- a superadmin sets it) and the project's number as
//     the customer said it (projectCode). Each company files its own projects.
//   - After the call ends: the customer's number is attached from the call
//     record, which exists only then. A request made on WhatsApp carries the
//     WhatsApp number instead, and goes as soon as the customer confirms it
//     (services/whatsapp/requests.js).
//
// Nothing is sent until a superadmin has set the address, the key and the
// platform value and switched it on. Every attempt, and why one did not go,
// is kept on the request (estate_status / estate_detail).
//
// Three kinds of request, three endpoints (Estate's guides of 2026-11-01):
//   - purchase interest: the Make & Zapier endpoint above, with the API key.
//     Its choices (property type, reason for buying, payment, how they heard)
//     go as fields Estate resolves by name; the rest goes in the note.
//   - rental interest, residential, commercial or office: the system endpoint
//     /api/v1/system/rental-attention-requests/store, with the API key and a
//     secret key (x-api-key, x-secret-key), its choices by Estate's ids.
//   - maintenance: /api/v1/system/maintenance-requests/store, same keys. It
//     takes the unit by Estate's own ids -- project, building, unit -- which
//     are looked up in Estate's maintenance form data from what the customer
//     said (locateUnit). What cannot be matched is not guessed: the request
//     stays on the requests page, with the reason.
// Each kind is switched on apart.
//
// deps.post / deps.postSystem / deps.getSystem (and check's `send…`) replace
// the HTTP calls in tests; production always uses the functions below, with
// their SSRF check.
const axios = require('axios');
const { assertSafeUrl } = require('../lib/ssrf');
const { REQUEST_TYPES, FIELDS } = require('../lib/request-types');
const EO = require('../lib/estate-options');

const PATH = '/api/v1/make/attention-request/attention-request-store';
const SYSTEM = {
  rental         : '/api/v1/system/rental-attention-requests/store',
  maintenance    : '/api/v1/system/maintenance-requests/store',
  maintenanceForm: '/api/v1/system/maintenance-requests/get-form-data',
};
const TIMEOUT_MS = 15_000;
// Which endpoint each request type goes to.
const SCOPE_OF = { interest: 'interest', leasing: 'rental', leasing_commercial: 'rental', maintenance: 'maintenance' };
const SCOPE_LABEL = { interest: 'طلبات الاهتمام', rental: 'طلبات التأجير', maintenance: 'طلبات الصيانة' };
const PLATFORM_MAX = 60;
// Estate's value for a lead from the assistant (its reply of 2026-10-21).
const PLATFORM_DEFAULT = 'ai_chat';

// "https://maher.e-statee.com" from what was pasted -- the bare address or the
// full endpoint. Only an Estate address: customer details go nowhere else.
function estateOrigin(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || !/^[a-z0-9-]+\.e-statee\.com$/i.test(u.hostname)) return null;
  return `https://${u.hostname.toLowerCase()}`;
}

// The company's letter in Estate's project codes: W for Wakan, M for Maheer.
const LETTER = /^[A-Z]{1,4}$/;
// A company saved before the letter existed had a project list; its codes say it.
const letterFromList = (projects) => (Array.isArray(projects) ? projects : [])
  .map((p) => /^([A-Z]{1,4})-/.exec(String(p?.code || '').toUpperCase())?.[1]).find(Boolean) || null;

function settingsOf(company) {
  const e = company?.settings?.estate || {};
  const letter = String(e.letter || '').trim().toUpperCase();
  return {
    url: estateOrigin(e.url),
    platform: String(e.platform || '').trim().slice(0, PLATFORM_MAX) || PLATFORM_DEFAULT,
    enabled: e.enabled === true,
    letter: LETTER.test(letter) ? letter : letterFromList(e.projects),
    // Interest went before the other two existed, so it stays on unless turned off.
    scopes: { interest: e.interest !== false, rental: e.rental === true, maintenance: e.maintenance === true },
    // Estate → Masar outbound callback (webhook-triggered). OFF unless turned on
    // per company; delay defaults to 15 min; a dedicated prompt overrides the
    // agent's prompt for these calls only.
    autoContact: e.autoContact === true,
    callbackDelayMin: (() => {
      const n = Number(e.callbackDelayMin);
      return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 1440) : 15;
    })(),
    callbackPrompt: String(e.callbackPrompt || '').slice(0, 8000),
  };
}

const toLatin = (s) => String(s || '').replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
  .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6F0));

/**
 * The project's Estate code, in Estate's form (its note of 2026-10-31): the
 * company's letter, a hyphen, the project's number -- "وكن 38" and "وكن 038"
 * are W-38 for Wakan, "مهير ١٢" is M-12 for Maheer. A code the customer gave
 * outright ("W-38") goes as given, unless it is another company's. Nothing is
 * guessed: no number, or more than one, and the lead goes without a project
 * (named in the note all the same).
 */
function projectCode(value, letter) {
  const s = toLatin(value).toUpperCase().replace(/[\u2010-\u2015\u2212]/g, '-');
  if (!s.trim()) return null;
  const given = /(?:^|[^A-Z])([A-Z]{1,4})\s*-\s*0*(\d{1,6})(?!\d)/.exec(s);
  if (given) return letter && given[1] !== letter ? null : `${given[1]}-${Number(given[2])}`;
  const nums = s.match(/\d+/g);
  if (!letter || !nums || nums.length !== 1 || nums[0].length > 6) return null;
  return `${letter}-${Number(nums[0])}`;
}

// Digits with the country code, no "+" and no local 0: 966501234567,
// 966115009384. Estate asked for exactly this (2026-10-24), after a lead went
// as "+0115009384"; its docs' example (0551234567) is not what it wants.
function estatePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^966[1-9]\d{8}$/.test(d)) return d;
  if (/^0[1-9]\d{8}$/.test(d)) return `966${d.slice(1)}`;
  if (/^5\d{8}$/.test(d)) return `966${d}`;
  // A local number of any other length is not one this can place.
  if (d.startsWith('0')) return null;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

function parseFields(request) {
  try { return request.fields ? JSON.parse(request.fields) || {} : {}; } catch { return {}; }
}

// Where the request was made, in words.
function sourceOf(request) {
  if (request.channel === 'whatsapp') return 'محادثة واتساب';
  if (request.call_direction === 'inbound') return 'مكالمة واردة';
  if (request.call_direction === 'outbound') return 'مكالمة صادرة';
  return 'مكالمة';
}

// The assistant the customer spoke to, as the note names it: its name and its
// company's. Both companies' leads land on one Estate, and Estate asked
// (2026-10-31) for the agent in the note to tell them apart.
function agentLabel(company) {
  if (!company) return null;
  const { fillGlobals } = require('../companies');
  const name = String(fillGlobals('{{agent_name}}', company) || '').trim();
  return [name, company.name].filter(Boolean).join(' — ') || null;
}

// Every answer the customer gave, one per line, in the client's own labels,
// under where it was made -- an inbound or outbound call, or a WhatsApp
// conversation -- and with which assistant. `omit`: answers sent as Estate's
// own choices, which would only repeat here.
function buildNote(request, fields, company = null, { omit = [] } = {}) {
  const type = REQUEST_TYPES[request.request_type];
  const agent = agentLabel(company);
  const head = `${type?.labelAr || request.request_type} من ${sourceOf(request)}`;
  const lines = agent ? [head, `المساعد الذكي: ${agent}`] : [`${head} مع المساعد الذكي`];
  const skip = new Set(['customer_name', ...omit]);
  for (const k of type?.fields || Object.keys(fields)) {
    if (skip.has(k) || !fields[k]) continue;
    lines.push(`${FIELDS[k]?.labelAr || k}: ${fields[k]}`);
  }
  return lines.join('\n');
}

// ─── Purchase interest: the Make endpoint's choices ───────────────
// Estate resolves these by name (its docs: "option id or its ar/en name").
// Each is [Estate's field, the value, our field it came from].
function paymentCode(v) {
  const s = String(v || '');
  if (/كاش|نقد/.test(s)) return 'cash';
  if (/بنك|تمويل/.test(s)) return 'bank';
  return null;
}
function interestChoices(fields) {
  const out = [];
  const pay = paymentCode(fields.payment_method);
  if (pay) out.push(['payment_method', pay, 'payment_method']);
  if (fields.property_type) out.push(['property_type', fields.property_type, 'property_type']);
  if (fields.purchase_reason) out.push(['reason_for_buy', fields.purchase_reason, 'purchase_reason']);
  const heard = EO.HOW_HEARD_BY_NAME.get(fields.referral_source);
  if (heard) out.push(['how_hear_about_us[]', heard.name, 'referral_source']);
  return out;
}

// The forms to try, in order: with the choices, and -- should Estate refuse a
// choice's name -- without them, everything in the note. A lead is never lost
// to a name Estate spells differently.
function interestForms({ request, fields, name, phone, cfg, company }) {
  const rawProj = fields.project || fields.residence_project || fields.project_code || fields.project_name || '';
  const code = projectCode(rawProj, cfg.letter);
  const base = (withCode) => {
    const form = new URLSearchParams();
    form.set('name', name);
    form.set('phone', phone);
    form.set('platform', cfg.platform);
    if (withCode && code) form.set('project_codes[0]', code);
    return form;
  };
  const forms = [];
  const choices = interestChoices(fields);
  if (choices.length) {
    const rich = base(true);
    for (const [k, v] of choices) rich.append(k, v);
    rich.set('note', buildNote(request, fields, company, { omit: choices.map((c) => c[2]) }));
    forms.push(rich);
  }
  const plain = base(true);
  plain.set('note', buildNote(request, fields, company));
  forms.push(plain);
  // A project number Estate has no project for: the lead still goes, the
  // project named in its note.
  if (code) {
    const bare = base(false);
    bare.set('note', buildNote(request, fields, company));
    forms.push(bare);
  }
  return forms;
}

// ─── Rental interest: the system endpoint, by Estate's ids ────────
const RENTAL_TYPE = { 'مكتبي': 'office', 'تجاري': 'commercial' };
function rentalType(request, fields) {
  if (request.request_type === 'leasing') return 'residential';
  return RENTAL_TYPE[fields.rental_category] || 'commercial/office';
}
// "120 متر", "٣٥٠ م٢" -> a number, or null.
function areaOf(text) {
  const d = String(text || '').replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660)).replace(/[,٬]/g, '');
  const m = /\d+(?:\.\d+)?/.exec(d);
  return m ? Number(m[0]) : null;
}
// Estate's size option for this type, when the area falls in one of its ranges.
function rentalSizeId(type, area) {
  const n = areaOf(area);
  if (n == null) return null;
  return (EO.RENTAL_SIZES[type] || []).find((r) => n >= r.from && n <= r.to)?.id ?? null;
}
// The reasons the customer gave, as Estate's ids ("الموقع، السعر" names two).
const REASON_WORDS = [[/موقع/, 99], [/سعر/, 100], [/مواصفات|تصميم|جودة/, 101]];
function interestReasonIds(text) {
  const s = String(text || '');
  return [...new Set(REASON_WORDS.filter(([re]) => re.test(s)).map(([, id]) => id))];
}
function rentalForm({ request, fields, name, phone, cfg, company }) {
  const type = rentalType(request, fields);
  const form = new URLSearchParams();
  form.set('client[name]', name);
  form.set('client[phone]', phone);
  form.set('platform', cfg.platform);
  form.set('type', type);
  form.set('interest_status', 'interested');                 // filed only once the customer confirmed
  const size = rentalSizeId(type, fields.unit_area);
  if (size) form.set('unit_size_range_option_id', String(size));
  const omit = [];
  const heard = EO.HOW_HEARD_BY_NAME.get(fields.referral_source);
  if (heard) { form.append('how_hear_about_us[]', String(heard.id)); omit.push('referral_source'); }
  const reasons = interestReasonIds(fields.interest_reasons);
  for (const id of reasons) form.append('interested_option_ids[]', String(id));
  if (reasons.length) omit.push('interest_reasons');
  form.set('note', buildNote(request, fields, company, { omit }));
  return form;
}

// ─── Maintenance: the unit, by Estate's own ids ───────────────────
const toLatinDigits = (s) => String(s || '').replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660))
  .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6F0));
const textOf = (v) => (v && typeof v === 'object' ? (v.ar || v.en || '') : String(v ?? ''));
const labelsOf = (rec) => [rec.name, rec.name_text, rec.title, rec.code, rec.project_code, rec.number]
  .map(textOf).map((s) => s.trim()).filter(Boolean);
const numbersIn = (s) => (toLatinDigits(s).match(/\d+/g) || []).map(Number);

// Customers don't speak in codes. Arabic worded numbers (ordinal + cardinal)
// 1..12 -> a digit, so "الدور الثاني"، "العمارة الثالثة"، "الوحدة الأولى" are
// understood as people actually say them. Teens are listed first so "الثاني
// عشر" is not caught by "الثاني".
const WORD_NUM = [
  [/الحادي عشر|حادي عشر/, 11],
  [/الثاني عشر|ثاني عشر/, 12],
  [/الأول|الاول|أولى|اولى|(?:^|\s)أول|(?:^|\s)اول/, 1],
  [/الثاني|الثانيه|الثانية|ثاني/, 2],
  [/الثالث|الثالثه|الثالثة|ثالث/, 3],
  [/الرابع|الرابعه|الرابعة|رابع/, 4],
  [/الخامس|الخامسه|الخامسة|خامس/, 5],
  [/السادس|السادسه|السادسة|سادس/, 6],
  [/السابع|السابعه|السابعة|سابع/, 7],
  [/الثامن|الثامنه|الثامنة|ثامن/, 8],
  [/التاسع|التاسعه|التاسعة|تاسع/, 9],
  [/العاشر|العاشره|العاشرة|عاشر/, 10],
];
const wordNumber = (s) => { const t = String(s || ''); for (const [re, n] of WORD_NUM) if (re.test(t)) return n; return null; };
// The numbers a customer gave, as digits or, failing that, as words.
const codeNums = (s) => { const d = numbersIn(s); if (d.length) return d; const w = wordNumber(s); return w != null ? [w] : []; };

// Every list of records in Estate's answer, by the key it came under, nested
// lists included -- the form data's shape is read, not assumed.
function listsIn(data) {
  const out = {};
  const walk = (v, key, depth) => {
    if (depth > 8 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      const recs = v.filter((x) => x && typeof x === 'object' && !Array.isArray(x) && x.id != null);
      if (recs.length) (out[key] = out[key] || []).push(...recs);
      for (const x of v) walk(x, key, depth + 1);
      return;
    }
    for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(data, '', 0);
  return out;
}
const recordsUnder = (lists, re) => {
  const seen = new Set();
  return Object.entries(lists).filter(([k]) => re.test(k)).flatMap(([, v]) => v)
    .filter((r) => (seen.has(String(r.id)) ? false : seen.add(String(r.id))));
};

// "مبنى ب", "عمارة A", "B" -> "B". Arabic letters in their abjad order.
const AR_LETTER = { 'أ': 'A', 'ا': 'A', 'ب': 'B', 'ج': 'C', 'د': 'D', 'ه': 'E', 'هـ': 'E', 'و': 'F' };
function buildingKey(s) {
  const t = toLatinDigits(s).replace(/المبنى|مبنى|العمارة|عمارة|البرج|برج|بلوك|building|block|tower|رقم|no\.?|#/gi, '').replace(/[\s\-_.]+/g, ' ').trim();
  return (AR_LETTER[t] || t).toUpperCase();
}

const FORM_CACHE_MS = 10 * 60 * 1000;
const formCache = new Map();
async function maintenanceFormData(cfg, keys, query, deps) {
  const qs = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v != null)).toString();
  const url = `${cfg.url}${SYSTEM.maintenanceForm}${qs ? `?${qs}` : ''}`;
  const hit = formCache.get(url);
  if (hit && Date.now() - hit.at < FORM_CACHE_MS) return hit.data;
  const r = await (deps.getSystem || getSystem)(url, keys);
  if (!(r.status >= 200 && r.status < 300)) throw new Error(`تعذّر جلب بيانات الصيانة من Estate: ${estateReason(r.status, r.data)}`);
  formCache.set(url, { at: Date.now(), data: r.data });
  if (formCache.size > 200) formCache.delete(formCache.keys().next().value);
  return r.data;
}

// Extracts the project string from whichever field the model or tool stored it in.
function extractMaintenanceProject(fields, request = {}) {
  const candidates = [
    fields?.residence_project,
    fields?.project,
    fields?.project_code,
    fields?.project_name,
    request?.project,
    request?.project_code,
    request?.project_name,
  ];
  for (const c of candidates) {
    const val = String(c || '').trim();
    if (val) return val;
  }
  return '';
}

/**
 * Estate's ids for the unit the customer named: { projectId, buildingId,
 * unitId|null } or { error } in words. A project or a building that does not
 * match exactly one record is an error, never a guess; the unit is optional
 * to Estate (a villa has none), so an unmatched unit is left out and its
 * number stays in the description.
 */
async function locateUnit({ cfg, keys, fields, request, deps }) {
  const said = extractMaintenanceProject(fields, request);
  if (!said) return { error: 'لا يُرسل: لم يذكر العميل المشروع' };
  const projects = recordsUnder(listsIn(await maintenanceFormData(cfg, keys, null, deps)), /project/i);
  if (!projects.length) return { error: 'لا يُرسل: لم نجد قائمة المشاريع في بيانات الصيانة من Estate' };

  const { letter } = cfg;
  const normalizedCode = projectCode(said, letter); // e.g., "وكن 48" -> "W-48", "المغرزات 10" -> "M-10"
  const nums = normalizedCode ? numbersIn(normalizedCode) : numbersIn(said);
  const plainSaid = estateName(said);

  const matches = projects.filter((p) => labelsOf(p).some((l) => {
    const code = /^([A-Z]{1,4})\s*-\s*0*(\d+)$/i.exec(l);
    if (code) {
      const targetNum = Number(code[2]);
      const targetLetter = code[1].toUpperCase();
      if (normalizedCode) return `${targetLetter}-${targetNum}` === normalizedCode;
      return nums.includes(targetNum) && (!letter || targetLetter === letter);
    }
    const name = estateName(l);
    if (!name) return false;
    if (name === plainSaid) return true;
    if (normalizedCode && name.includes(normalizedCode.toLowerCase())) return true;
    // The district / landmark / partial name, as customers say it ("النهضة"),
    // when they don't know the code. A unique hit is required below, so a word
    // that fits two projects is treated as ambiguous, not guessed.
    if (plainSaid.length >= 3 && name.includes(plainSaid)) return true;
    if (name.length >= 4 && plainSaid.includes(name)) return true;
    return false;
  }));

  if (matches.length !== 1) {
    return { error: matches.length
      ? `لا يُرسل: «${said}» يطابق أكثر من مشروع في Estate (${matches.slice(0, 4).map((p) => labelsOf(p)[0]).join('، ')})`
      : `لا يُرسل: لم نجد المشروع «${said}» بين مشاريع Estate` };
  }
  const project = matches[0];

  const inProject = listsIn(await maintenanceFormData(cfg, keys, { project_id: project.id }, deps));
  const buildings = recordsUnder(inProject, /building/i)
    .filter((b) => b.project_id == null || String(b.project_id) === String(project.id));
  let building = null;
  let buildingUnmatched = false;                               // true: sent on the project's first building, the real one flagged in the note
  if (buildings.length === 1) [building] = buildings;
  else if (buildings.length) {
    const want = buildingKey(fields.building);
    const wantNum = codeNums(fields.building).at(-1);
    const hits = (want || wantNum != null)
      ? buildings.filter((b) => labelsOf(b).some((l) => {
          if (want && buildingKey(l) === want) return true;        // letter / exact text (A، ب)
          const ln = codeNums(l).at(-1);
          return wantNum != null && ln != null && ln === wantNum;    // "09" or "الثاني" <-> "مبنى 9/2"
        }))
      : [];
    if (hits.length === 1) [building] = hits;
    else {
      // The customer's building was not matched to exactly one Estate record.
      // Do NOT block or interrogate the customer about Estate's own labels: send
      // the request on the project's first building so it reaches Estate, and
      // flag the building the customer actually named in the description for the
      // team to correct in Estate.
      [building] = buildings;
      buildingUnmatched = true;
    }
  }

  let unitId = null;
  let unitUnmatched = false;                                   // true: sent on the building's first unit, the real one flagged in the note
  if (building) {
    const inBuilding = listsIn(await maintenanceFormData(cfg, keys, { project_id: project.id, building_id: building.id }, deps));
    const units = recordsUnder(inBuilding, /unit/i)
      .filter((u) => u.building_id == null || String(u.building_id) === String(building.id));
    const unitSaid = codeNums(fields.unit);
    if (!buildingUnmatched && unitSaid.length) {
      const hits = units.filter((u) => labelsOf(u).some((l) => numbersIn(l).at(-1) === unitSaid.at(-1)));
      if (hits.length === 1) unitId = hits[0].id;
    }
    // Estate's maintenance form requires a unit to file the request against.
    // When the customer gave no unit, an unknown label, or it's a villa, fall
    // back to the building's first unit so the ticket still reaches Estate, and
    // flag the unit the customer actually named in the description for the team
    // to correct -- the same policy as buildingUnmatched above. A real
    // maintenance request is never turned away for a label the customer can't know.
    if (unitId == null && units.length) { unitId = units[0].id; unitUnmatched = true; }
  }
  return { projectId: project.id, buildingId: building ? building.id : null, unitId, buildingUnmatched, unitUnmatched };
}

// For comparing names: Arabic folded, no kashida or diacritics, one space.
function estateName(s) {
  return toLatinDigits(s).normalize('NFKC').replace(/[ً-ٰٟـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

// The issue type Estate will accept: the model's choice matched to Estate's
// closed list. An exact name wins; otherwise the customer's words (type +
// description) are matched by keyword to a main category; and anything still
// unmatched falls back to Estate's own «أخرى», so a real maintenance request is
// never turned away over wording. The customer's full words stay in the
// description either way.
const ISSUE_WORDS = [
  [/كهرب|أفياش|فيش|إنار|انار|إضاء|اضاء|لمب|قاطع|لوح.*كهرب/i, 172],
  [/سباك|ماسور|مواسير|صرف|مجاري|بيار|خلاط|مرح|سخان|خزان\s*م|تمديد.*مياه|تسرب.*ماء|حمام/i, 124],
  [/مكيف|تكييف|تبريد|سبليت|سبلت|كونسيلد/i, 94],
  [/باب|أبواب|نافذ|نوافذ|قفل|أقفال|مفصل|مقبض|انتر\s*كوم|انتركوم|خزائن|دولاب/i, 95],
  [/دهان|بوي|صبغ|طلاء/i, 96],
  [/عزل|تسريب|تسرب|رطوب|نز/i, 97],
  [/بلاط|تبليط|أرضي|سيراميك|رخام|باركي/i, 125],
  [/مصعد|مصاعد|أسانسير|اسانسير|ليفت/i, 196],
];
function resolveIssue(fields) {
  const exact = EO.MAINTENANCE_BY_NAME.get(String(fields.maintenance_issue || '').trim());
  if (exact) return exact;
  const hay = `${fields.maintenance_issue || ''} ${fields.issue_description || ''}`;
  for (const [re, optionId] of ISSUE_WORDS) {
    if (re.test(hay)) {
      const main = EO.MAINTENANCE.find((m) => m.id === optionId);
      if (main) return { name: main.name, optionId: main.id, subOptionId: null };
    }
  }
  const other = EO.MAINTENANCE.find((m) => m.name === 'أخرى');
  return other ? { name: other.name, optionId: other.id, subOptionId: null } : null;
}

async function maintenanceForm({ request, fields, name, phone, cfg, keys, company, deps }) {
  const issue = resolveIssue(fields);
  if (!issue) return { error: 'لا يُرسل: نوع المشكلة ليس من قائمة الصيانة في Estate' };
  const where = await locateUnit({ cfg, keys, fields, request, deps });
  if (where.error) return where;
  const form = new URLSearchParams();
  form.set('project_id', String(where.projectId));
  if (where.buildingId != null) form.set('building_id', String(where.buildingId));
  if (where.unitId != null) form.set('unit_id', String(where.unitId));
  form.append('option_id[]', String(issue.optionId));
  if (issue.subOptionId) form.append('sec_option_id[]', String(issue.subOptionId));
  form.set('title', issue.name.slice(0, 100));
  // When the building the customer named was not matched to one Estate record,
  // the request still goes (on the project's first building); flag the real
  // building at the top of the description so the team sets it in Estate.
  const flags = [];
  if (where.buildingUnmatched) flags.push(`⚠️ المبنى حسب العميل: ${fields.building || '—'} — لم يُطابَق في Estate، يرجى تأكيده/تصحيحه.`);
  if (where.unitUnmatched) flags.push(`⚠️ الوحدة حسب العميل: ${fields.unit || '—'} — لم تُطابَق في Estate، رُفع البلاغ على وحدة مبدئية، يرجى تأكيدها/تصحيحها.`);
  const flag = flags.join('\n');
  // The customer's own words, then the rest of what was said. The unit as named
  // stays in the note unless its real Estate id was matched (a fallback unit is
  // not the customer's, so keep theirs visible for the team).
  const unitMatched = where.unitId != null && !where.unitUnmatched;
  const extra = buildNote(request, fields, company, { omit: ['maintenance_issue', 'issue_description', ...(unitMatched ? ['unit'] : [])] });
  form.set('description', [flag, fields.issue_description, extra].filter(Boolean).join('\n\n'));
  if (name) form.set('applicant_name', name);
  form.set('applicant_phone', phone);
  return { form };
}

function buildForm({ name, phone, platform, projectCode: code, note }) {
  const form = new URLSearchParams();
  form.set('name', name);
  form.set('phone', phone);
  form.set('platform', platform);
  if (code) form.set('project_codes[0]', code);
  form.set('note', note);
  return form;
}

// Estate's answer in words: its validation errors, or its message.
function estateReason(status, data) {
  if (status === 401 || status === 403) {
    return `رفض Estate المفتاح${typeof data?.message === 'string' && data.message ? ` (${data.message.slice(0, 200)})` : ''}`;
  }
  if (status === 404) return 'لا توجد واجهة الطلبات هذه على عنوان Estate المحفوظ';
  const errs = data && typeof data.errors === 'object' && data.errors
    ? Object.values(data.errors).flat().filter(Boolean) : [];
  const text = errs.length ? errs.slice(0, 8).join(' — ') : (typeof data?.message === 'string' ? data.message : '');
  return String(text || `HTTP ${status}`).slice(0, 500);
}

// Accepted: a 2xx that does not itself say it failed (the system endpoints
// say so as the string "false").
const accepted = (r) => r.status >= 200 && r.status < 300 && r.data?.status !== false && r.data?.status !== 'false';

// The key as Estate issued it. Copied out of an Arabic chat or e-mail, a key
// picks up what does not show: direction marks (U+200E/F, U+202A-E,
// U+2066-9), zero-width characters, a BOM, non-breaking spaces, a line break,
// quotes around it -- and sometimes the word "Bearer". Any of them makes
// Estate answer "header api-key is missing or not correct". A key has none.
const HIDDEN = /[--- ]/g;
function cleanKey(token) {
  const QUOTES = /^["'`«»\s]+|["'`«»\s]+$/g;
  return String(token || '').replace(HIDDEN, '').replace(QUOTES, '')
    .replace(/^bearer\s+/i, '')
    .replace(/\s+/g, '')
    .replace(QUOTES, '');
}
const bareKey = cleanKey;

// Enough of the saved key to compare with what Estate sent, and no more.
function keyHint(token) {
  const k = cleanKey(token);
  if (!k) return null;
  const head = Math.min(3, Math.floor(k.length / 4));
  const tail = Math.min(2, Math.floor(k.length / 6));       // slice(-0) would be all of it
  return {
    length: k.length,
    start: k.slice(0, head),
    end: tail ? k.slice(-tail) : '',
    cleaned: k !== String(token || ''),
  };
}

// Estate's docs say Bearer, but its server reads the key from an `api-key`
// header: with Bearer alone it answers 403 "header api-key is missing or not
// correct" (seen live on maher.e-statee.com, 2026-10-22). Both are sent.
function estateHeaders(token) {
  const key = bareKey(token);
  return {
    'api-key': key,
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
  };
}

async function post(origin, token, form) {
  const url = origin + PATH;
  await assertSafeUrl(url);
  return axios.post(url, form.toString(), {
    headers: estateHeaders(token),
    timeout: TIMEOUT_MS,
    maxRedirects: 0,
    validateStatus: () => true,
  });
}

// The system endpoints (rental, maintenance): the API key and the secret key,
// each in its header; X-Requested-With so an error comes back as JSON.
function systemHeaders(keys) {
  return {
    'x-api-key': bareKey(keys?.key),
    'x-secret-key': bareKey(keys?.secret),
    'X-Requested-With': 'XMLHttpRequest',
    Accept: 'application/json',
  };
}

// multipart/form-data, as those endpoints document. Each repeated key
// (how_hear_about_us[]) goes as its own part.
async function postSystem(url, keys, form) {
  await assertSafeUrl(url);
  const body = new FormData();
  for (const [k, v] of form) body.append(k, v);
  const res = await fetch(url, { method: 'POST', headers: systemHeaders(keys), body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
async function getSystem(url, keys) {
  await assertSafeUrl(url);
  const res = await fetch(url, { headers: systemHeaders(keys), redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

const unreachable = (e) => (/^blocked url:/.test(e.message)
  ? 'عنوان Estate المحفوظ غير مسموح'
  : `تعذّر الوصول إلى Estate: ${e.code || e.message}`).slice(0, 500);

// The company's keys, decrypted: the Make endpoint's api-key, and the system
// endpoints' pair -- their own x-api-key where Estate issued one, else the
// same api-key -- with the secret key.
async function keysOf(company, deps) {
  const row = await deps.sql.getCompanyEstateToken.get(company.id);
  const key = deps.decryptField(row?.estate_token) || null;
  return {
    key,
    systemKey: deps.decryptField(row?.estate_system_key) || key,
    secret: deps.decryptField(row?.estate_secret) || null,
  };
}

// Ready to send: everything a superadmin sets is set. The secret key is
// needed only by rental and maintenance, and is checked there.
async function readiness(company, deps) {
  const cfg = settingsOf(company);
  const { key, systemKey, secret } = await keysOf(company, deps);
  return { ...cfg, token: key, systemKey, secret, ready: !!(cfg.enabled && cfg.url && cfg.platform && key) };
}

// What a request sends: each attempt's address, encoding ('form' for the
// Make endpoint, 'multipart' for the system ones) and fields -- or why it
// does not go. More than one attempt for interest: the next, without Estate's
// choices or the project, only if Estate refuses the one before (422). The
// keys ride in headers, never in here. Maintenance reads Estate's form data
// to find the unit, so this may call Estate (a GET) and may throw.
async function planRequest(cfg, company, request, deps, opts = {}) {
  const scope = SCOPE_OF[request.request_type];
  if (!scope) return { skip: 'لا يُرسل: ليس لهذا النوع من الطلبات واجهة في Estate' };
  if (!cfg.scopes[scope]) return { skip: `لا يُرسل: إرسال ${SCOPE_LABEL[scope]} إلى Estate غير مفعّل لهذه الشركة` };
  if (scope !== 'interest' && !cfg.secret) return { skip: `لا يُرسل: ${SCOPE_LABEL[scope]} تحتاج المفتاح السري (x-secret-key)، ولم يُحفظ لهذه الشركة` };
  const fields = parseFields(request);
  const name = String(request.customer_name || fields.customer_name || '').trim();
  // Estate's maintenance form takes a request without a name; the others do not.
  if (!name && scope !== 'maintenance') return { skip: 'لا يُرسل: الطلب بلا اسم عميل، وEstate يشترط الاسم' };
  // On an inbound voice call the customer's number is attached from the call
  // record only after the call ends. `ignorePhone` lets previewForAgent validate
  // the OTHER fields (the project/building/unit lookup, the choices) mid-call
  // with a placeholder, so the agent can correct them live; nothing is sent in
  // that mode, so the placeholder never reaches Estate.
  const phone = estatePhone(deps.decryptField(request.caller_number)) || (opts.ignorePhone ? '000000000' : null);
  if (!phone) return { skip: 'لا يُرسل بعد: رقم العميل يُضاف من سجل المكالمة عند انتهائها' };

  const ctx = { request, fields, name, phone, cfg, company, keys: { key: cfg.systemKey, secret: cfg.secret }, deps };
  if (scope === 'interest') {
    return { scope, attempts: interestForms(ctx).map((form) => ({ url: cfg.url + PATH, as: 'form', form })) };
  }
  const built = scope === 'rental' ? { form: rentalForm(ctx) } : await maintenanceForm(ctx);
  if (built.error) return { skip: built.error };
  return { scope, attempts: [{ url: `${cfg.url}${SYSTEM[scope]}`, as: 'multipart', form: built.form }] };
}

// In-call validation for the voice agent, mirroring the WhatsApp flow which
// pushes to Estate synchronously. On an inbound call the customer's number is
// not on the request yet (it is joined from the call record after the call), so
// a real push cannot run mid-call — but everything that does NOT depend on the
// phone CAN be checked now: for maintenance, that the project / building / unit
// resolve in Estate and the problem type is one Estate knows. This surfaces that
// as a field the agent asks the customer to correct, so the agent never claims a
// request was raised when Estate would reject it. The real send still happens
// after the call (afterCall). Returns { ok } or { fieldError }. Never throws.
//
// Only the customer-correctable problems are returned as fieldError; a
// configuration problem (scope off, secret missing, form data unreadable) is not
// the customer's to fix, so the request is left to file normally and go post-call.
const CUSTOMER_FIXABLE = /المشروع|المبنى|الوحدة|نوع المشكلة|اسم العميل|بلا اسم/;
const CONFIG_ISSUE = /غير مفعّل|المفتاح السري|واجهة في Estate|بيانات الصيانة من Estate|قائمة المشاريع في بيانات/;
async function previewForAgent(company, request, deps) {
  try {
    const cfg = await readiness(company, deps);
    if (!cfg.ready) return { ok: true };                       // not configured: file normally
    const plan = await planRequest(cfg, company, request, deps, { ignorePhone: true });
    if (plan.skip) {
      if (CONFIG_ISSUE.test(plan.skip)) return { ok: true, config: plan.skip };
      if (CUSTOMER_FIXABLE.test(plan.skip)) return { fieldError: plan.skip.replace(/^لا يُرسل:?\s*/, '') };
      return { ok: true };
    }
    return { ok: true };
  } catch (e) {
    // The maintenance form-data read refused: a project/building check the agent
    // should hear about. Anything else is a transient outage — never block a call.
    if (/^تعذّر جلب بيانات الصيانة/.test(e.message)) return { fieldError: e.message };
    deps?.logger?.warn?.('estate: preview failed', { companyId: company?.id, err: e.message });
    return { ok: true };
  }
}

// Estate's answer as kept in the trace: its JSON, cut short past a few KB.
const TRACE_ANSWER_MAX = 4000;
function traceAnswer(data) {
  if (data == null) return null;
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return text.length <= TRACE_ANSWER_MAX ? data : `${text.slice(0, TRACE_ANSWER_MAX)}…`;
}
const traceAttempt = (a, r) => ({ url: a.url, as: a.as, fields: [...a.form], ...(r ? { status: r.status, answer: traceAnswer(r.data) } : {}) });

// Kept on the request, encrypted as its phone is. Never fails the sending.
async function keepTrace(company, request, trace, deps) {
  try {
    const text = JSON.stringify(trace);
    await deps.sql.traceRequestEstate.run({ id: request.id, company_id: company.id, trace: deps.encryptField ? deps.encryptField(text) : text });
  } catch (e) {
    deps.logger.warn('estate: trace not kept', { companyId: company.id, requestId: request.id, err: e.message });
  }
}

/**
 * What was sent to Estate for a request and what it answered, as kept when
 * it was sent. One sent before traces were kept has none: it is rebuilt from
 * the request with today's settings (`rebuilt: true`) -- the same, unless
 * the settings changed since. Null for one never sent.
 */
async function requestTrace(company, request, deps) {
  if (request.estate_trace) {
    try { return { rebuilt: false, ...JSON.parse(deps.decryptField(request.estate_trace)) }; } catch {}
  }
  if (!request.estate_status) return null;
  const cfg = await readiness(company, deps);
  if (!cfg.ready) return { rebuilt: true, skip: 'ربط Estate غير مكتمل أو غير مفعّل لهذه الشركة' };
  try {
    const plan = await planRequest(cfg, company, request, deps);
    if (plan.skip) return { rebuilt: true, skip: plan.skip };
    return { rebuilt: true, attempts: plan.attempts.map((a) => traceAttempt(a)) };
  } catch (e) {
    return { rebuilt: true, skip: /^تعذّر جلب بيانات الصيانة/.test(e.message) ? e.message : unreachable(e) };
  }
}

// One request on to Estate. `retry` takes back one that failed or was
// skipped; a request already sent, or being sent, is never sent again.
async function pushRequest(company, request, deps, { retry = false } = {}) {
  const { sql, logger } = deps;
  const cfg = await readiness(company, deps);
  if (!cfg.ready) return { skipped: 'not configured' };

  const claim = await sql.claimRequestEstate.run({ id: request.id, company_id: company.id, retry: retry ? 1 : 0 });
  if (!claim.changes) return { duplicate: true };
  const finish = (status, detail) => sql.finishRequestEstate.run({ id: request.id, company_id: company.id, status, detail });
  const skip = async (detail) => { await finish('skipped', detail); return { skipped: detail }; };

  const trace = { at: new Date().toISOString(), attempts: [] };
  let sending = null;                                          // the attempt Estate has not answered yet
  try {
    const plan = await planRequest(cfg, company, request, deps);
    if (plan.skip) return skip(plan.skip);
    const keys = { key: cfg.systemKey, secret: cfg.secret };
    let r;
    for (const a of plan.attempts) {
      sending = a;
      r = a.as === 'form'
        ? await (deps.post || post)(cfg.url, cfg.token, a.form)
        : await (deps.postSystem || postSystem)(a.url, keys, a.form);
      sending = null;
      trace.attempts.push(traceAttempt(a, r));
      if (accepted(r) || r.status !== 422) break;
    }
    await keepTrace(company, request, trace, deps);
    const { scope } = plan;
    if (accepted(r)) {
      await finish('sent', typeof r.data?.message === 'string' ? r.data.message.slice(0, 300) : null);
      logger.info('estate: request sent', { companyId: company.id, requestId: request.id, scope });
      return { sent: true };
    }
    const reason = estateReason(r.status, r.data);
    await finish('failed', reason);
    logger.warn('estate: request refused', { companyId: company.id, requestId: request.id, scope, status: r.status, reason });
    return { failed: reason };
  } catch (e) {
    // Estate's own words, where they are (the maintenance form data refused).
    if (/^تعذّر جلب بيانات الصيانة/.test(e.message)) {
      await finish('failed', e.message.slice(0, 500));
      return { failed: e.message };
    }
    const reason = unreachable(e);
    if (sending) trace.attempts.push(traceAttempt(sending));
    if (trace.attempts.length) await keepTrace(company, request, { ...trace, error: reason }, deps);
    await finish('failed', reason);
    logger.warn('estate: request not sent', { companyId: company.id, requestId: request.id, err: e.message });
    return { failed: reason };
  }
}

// After a call: every request filed during it. Never throws into the call
// pipeline; each outcome is on its request.
async function afterCall(company, call, deps) {
  if (!settingsOf(company).enabled) return [];
  const rows = await deps.sql.listRequestsForEstate.all(company.id, String(call.id));
  const out = [];
  for (const r of rows) out.push(await pushRequest(company, r, deps));
  return out;
}

// Checks the address and the key with a request that carries no fields:
// Estate refuses it (422) and names the fields it enforces -- which is also
// how its real requirements, as opposed to its docs', come to light. Auth is
// checked before validation, so a 422 means the key was accepted.
//
// With the secret key saved, the two system endpoints are checked too: rental
// the same way (an empty request, refused with the fields it enforces), and
// maintenance by reading its form data -- what the unit lookup will read --
// and counting the projects, buildings and units found in it.
async function checkEmptyStore(fn, what) {
  try {
    const r = await fn();
    if (r.status === 401 || r.status === 403) return { ok: false, text: `${what}: ${estateReason(r.status, r.data)}. تأكد أن المفاتيح المحفوظة هي التي أعطاك إياها Estate، منسوخة كاملة.` };
    if (r.status === 404) return { ok: false, text: `${what}: لا توجد واجهة الطلبات هذه على عنوان Estate المحفوظ. تأكد من العنوان.` };
    if (r.status === 422) return { ok: true, text: `${what}: المفتاح مقبول. يشترط Estate في الطلب: ${estateReason(422, r.data)}` };
    if (accepted(r)) return { ok: true, warn: true, text: `${what}: قبل Estate طلباً بلا بيانات، فربما أنشأ طلباً فارغاً. احذفه من Estate.` };
    return { ok: false, text: `${what}: ردّ Estate: ${estateReason(r.status, r.data)}` };
  } catch (e) {
    return { ok: false, text: `${what}: ${unreachable(e)}` };
  }
}
async function check({ url, token, systemKey = null, secret = null, send = post, sendSystem = postSystem, getForm = getSystem }) {
  const origin = estateOrigin(url);
  if (!origin) return { ok: false, text: 'عنوان Estate غير صالح. مثال: https://maher.e-statee.com' };
  if (!token) return { ok: false, text: 'لم يُحفظ مفتاح Estate لهذه الشركة بعد.' };
  const interest = await checkEmptyStore(() => send(origin, token, new URLSearchParams()), 'الاهتمام');
  if (!secret) return { ...interest, more: [{ ok: false, warn: true, text: 'التأجير والصيانة: احفظ المفتاح السري (x-secret-key) ليُفحصا.' }] };
  const keys = { key: systemKey || token, secret };
  const rental = await checkEmptyStore(() => sendSystem(`${origin}${SYSTEM.rental}`, keys, new URLSearchParams()), 'التأجير');
  let maintenance;
  try {
    const r = await getForm(`${origin}${SYSTEM.maintenanceForm}`, keys);
    if (!(r.status >= 200 && r.status < 300)) {
      maintenance = { ok: false, text: `الصيانة: ${estateReason(r.status, r.data)}` };
    } else {
      const lists = listsIn(r.data);
      const n = (re) => recordsUnder(lists, re).length;
      const counts = { projects: n(/project/i), buildings: n(/building/i), units: n(/unit/i), categories: n(/categor/i) };
      maintenance = counts.projects
        ? { ok: true, text: `الصيانة: المفتاحان مقبولان. في بيانات الصيانة من Estate: ${counts.projects} مشروعاً، و${counts.buildings} مبنى، و${counts.units} وحدة، و${counts.categories} نوعاً من المشاكل.` }
        : { ok: false, warn: true, text: `الصيانة: المفتاحان مقبولان، لكن لم نجد قائمة المشاريع في بيانات الصيانة. ما وصل منها: ${Object.keys(lists).filter(Boolean).slice(0, 12).join('، ') || 'لا شيء'}` };
    }
  } catch (e) {
    maintenance = { ok: false, text: `الصيانة: ${unreachable(e)}` };
  }
  return { ...interest, more: [rental, maintenance] };
}

// Settings as a superadmin saves them. Returns { estate } or { error }.
function validateSettings(body, { hasToken, hasSecret = false }) {
  const b = body || {};
  const rawUrl = String(b.url || '').trim();
  const url = rawUrl ? estateOrigin(rawUrl) : null;
  if (rawUrl && !url) return { error: 'عنوان Estate غير صالح. يجب أن يكون مثل https://maher.e-statee.com' };
  const platform = String(b.platform || '').trim();
  if (platform.length > PLATFORM_MAX) return { error: 'قيمة المصدر (platform) أطول من المسموح' };
  const letter = String(b.letter || '').trim().toUpperCase();
  if (letter && !LETTER.test(letter)) return { error: 'حرف الشركة في رموز Estate حرف أو أكثر بالإنجليزية، مثل W لوكن وM لمهير' };
  const enabled = b.enabled === true;
  if (enabled && (!url || !hasToken)) {
    return { error: 'للتشغيل: احفظ عنوان Estate والمفتاح أولاً' };
  }
  const interest = b.interest !== false;
  const rental = b.rental === true;
  const maintenance = b.maintenance === true;
  if (enabled && (rental || maintenance) && !hasSecret) {
    return { error: 'التأجير والصيانة يحتاجان المفتاح السري (x-secret-key): احفظه أولاً' };
  }
  // Estate outbound-callback settings.
  const autoContact = b.autoContact === true;
  const rawDelay = Number(b.callbackDelayMin);
  const callbackDelayMin = Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.min(Math.round(rawDelay), 1440) : 15;
  const callbackPrompt = String(b.callbackPrompt || '').trim().slice(0, 8000);
  if (autoContact && !enabled) {
    return { error: 'لتفعيل الاتصال التلقائي: فعّل تكامل Estate أولاً' };
  }
  return { estate: { url, platform: platform || null, enabled, letter: letter || null, interest, rental, maintenance, autoContact, callbackDelayMin, callbackPrompt: callbackPrompt || null } };
}

module.exports = {
  afterCall, pushRequest, previewForAgent, requestTrace, check, validateSettings, settingsOf, readiness,
  estateOrigin, estatePhone, buildNote, buildForm, estateReason, estateHeaders, systemHeaders, cleanKey, keyHint, projectCode,
  interestForms, rentalForm, rentalSizeId, interestReasonIds, locateUnit, listsIn, buildingKey,
  PATH, SYSTEM, PLATFORM_DEFAULT,
};
