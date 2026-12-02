// Filing a customer request -- what the request tool does, on a call
// (routes/webhook.js) or in a WhatsApp conversation (services/whatsapp).
//
// Every outcome is a sentence for the model, never an error: there is a
// customer waiting, and a sentence telling it what to do lets it recover --
// ask for the confirmation it skipped, or pick a real request type.
const { REQUEST_TYPES, pickFields } = require('../lib/request-types');

/**
 * The company's own closing line for a filed request, e.g. "تم رفع طلبك وسيتم
 * التواصل معك خلال 72 ساعة عمل". Configured per company, because the promise
 * belongs to the company; with none set the model is told only that the
 * request was recorded, and no service-level commitment is invented for it.
 */
async function confirmationMessage(companyId, sql) {
  try {
    const row = await sql.getCompanyFeature.get(companyId, 'request_creation');
    const cfg = row?.config ? JSON.parse(row.config) : null;
    const msg = String(cfg?.confirmationMessage || '').trim();
    return msg || null;
  } catch {
    return null;
  }
}

/**
 * File (or update) one request from the tool's arguments.
 *
 * `conversationId` groups what belongs together: the same call (or WhatsApp
 * conversation) filing the same type again -- a provider retry, or the model
 * correcting an answer -- updates that request instead of filing a duplicate
 * lead. Null (a browser test) is never deduplicated.
 *
 * `contactPhone` is for a channel with no call record to join: the number the
 * customer wrote from, never one the model supplied. Stored as given, so the
 * caller passes it encrypted.
 *
 * Returns { result } for the model, plus { requestId, updated } when filed.
 */
async function fileRequest({ companyId, conversationId = null, body, channel = null, contactPhone = null }, { sql, logger }) {
  const b = body || {};
  const type = String(b.request_type || '').trim();
  if (!REQUEST_TYPES[type]) {
    const options = Object.entries(REQUEST_TYPES).map(([k, v]) => `${k} (${v.labelAr})`).join('، ');
    return { result: `نوع الطلب غير معروف. اختر واحداً من: ${options}` };
  }

  // Question 31: the customer confirms before anything is filed. The flag is
  // the model's own assertion, so it is a nudge rather than proof — but it
  // makes skipping the confirmation an explicit act instead of an oversight.
  const confirmed = b.customer_confirmed === true || String(b.customer_confirmed) === 'true';
  if (!confirmed) {
    return { result: 'لم يُسجَّل الطلب بعد. اقرأ البيانات على العميل واطلب تأكيده الصريح، ثم أعد المحاولة.' };
  }

  const fields = pickFields(type, b);
  try {
    const found = conversationId
      ? await sql.getCustomerRequestByConversation.get(companyId, conversationId, type)
      : null;
    // Merge only while the previous request of this type is still open. Once it
    // was successfully sent to Estate, a new filing of the same type (same
    // customer, same day) is a GENUINELY new request -- not a provider retry or
    // the model correcting an answer -- so it gets its own row instead of
    // silently updating the one already sent (which Estate then rejects as a
    // duplicate while the agent still says "تم رفع الطلب").
    const existing = found && found.estate_status !== 'sent' ? found : null;
    let requestId;
    if (existing) {
      // Merge so a second call that re-sends fewer fields cannot erase what
      // the first one captured.
      let prior = {};
      try { prior = existing.fields ? JSON.parse(existing.fields) : {}; } catch {}
      const merged = { ...prior, ...fields };
      await sql.updateCustomerRequestFields.run({
        id: existing.id, company_id: companyId,
        customer_name: merged.customer_name || null,
        fields: JSON.stringify(merged),
      });
      requestId = existing.id;
    } else {
      // A new request. If a previous request of this type on the same
      // conversation was already sent to Estate, the unique
      // (company, conversation_id, request_type) key is taken -- so give the new
      // row its own conversation_id (a suffix) instead of colliding with the
      // sent one (which would throw a duplicate-key error). getCustomerRequest-
      // ByConversation matches both the base key and its "#…" suffixes, so the
      // next correction still finds this new row.
      const convId = found && conversationId ? `${conversationId}#${Date.now()}` : conversationId;
      const r = await sql.insertCustomerRequest.run({
        company_id: companyId, conversation_id: convId,
        request_type: type, customer_name: fields.customer_name || null,
        fields: JSON.stringify(fields),
        channel, contact_phone: contactPhone,
      });
      requestId = r.lastInsertRowid;
    }
    logger.info('request tool: filed', {
      companyId, requestId, type, channel: channel || 'call', updated: !!existing, fieldCount: Object.keys(fields).length,
    });

    const closing = await confirmationMessage(companyId, sql);
    return {
      requestId, updated: !!existing,
      result: closing
        ? `تم تسجيل الطلب. أخبر العميل بهذا بأسلوبك: ${closing}`
        : 'تم تسجيل الطلب بنجاح.',
    };
  } catch (e) {
    logger.error('request tool: insert failed', { err: e.message, companyId, type });
    return { result: 'تعذّر تسجيل الطلب تقنياً. اعتذر للعميل وأخبره أن فريق المبيعات سيتواصل معه.' };
  }
}

module.exports = { fileRequest, confirmationMessage };
