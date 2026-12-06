const MAX_TITLE_LENGTH = 128;
const PAGE_SIZE = 10;
const PETITION_PAGE_SIZE = 10;
const PREVIEW_SIZE = 5;
const CANDIDATE_TTL_SECONDS = 15 * 60;
const UPDATE_LEASE_SECONDS = 60;
const DEFAULT_LIMITS = Object.freeze({
  inline: { max: 30, seconds: 60 },
  toggle: { max: 10, seconds: 60 },
  list: { max: 5, seconds: 60 },
  export: { max: 3, seconds: 3600 }
});
let botIdentity;

export default {
  async fetch(request, env) {
    if (request.method === "GET") return new Response("Belist petition bot is running.");
    if (request.method !== "POST") return new Response("Method not allowed.", { status: 405 });
    if (!env.DB || !env.TELEGRAM_BOT_TOKEN || !env.WEBHOOK_SECRET) {
      return new Response("Bot is not configured.", { status: 503 });
    }
    const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!constantTimeEqual(supplied, env.WEBHOOK_SECRET)) return new Response("Unauthorized.", { status: 401 });

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON.", { status: 400 });
    }
    try {
      if (!Number.isSafeInteger(update.update_id)) {
        await handleUpdate(update, env);
      } else {
        const now = Math.floor(Date.now() / 1000);
        const claim = await env.DB.prepare(
          "INSERT INTO processed_updates (update_id, claimed_at, completed) VALUES (?, ?, 0) " +
          "ON CONFLICT (update_id) DO UPDATE SET claimed_at = excluded.claimed_at " +
          "WHERE processed_updates.completed = 0 AND processed_updates.claimed_at < ?"
        ).bind(update.update_id, now, now - UPDATE_LEASE_SECONDS).run();
        if (!claim.meta || claim.meta.changes > 0) {
          try {
            await handleUpdate(update, env);
            await env.DB.prepare("UPDATE processed_updates SET completed = 1 WHERE update_id = ?")
              .bind(update.update_id).run();
          } catch (error) {
            await env.DB.prepare("DELETE FROM processed_updates WHERE update_id = ? AND completed = 0")
              .bind(update.update_id).run();
            throw error;
          }
        }
      }
      return new Response("ok");
    } catch (error) {
      console.error("Update processing failed", update.update_id, error && error.message);
      return new Response("Temporary processing error.", { status: 500 });
    }
  }
};

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}
export function isValidEmail(value) {
  const email = normalizeEmail(value);
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
export function normalizeTitle(value) {
  const title = String(value || "").trim();
  return title && Array.from(title).length <= MAX_TITLE_LENGTH ? title : null;
}
export function renderPetition(title, emails, total, botUsername) {
  const preview = emails.length
    ? emails.slice(0, PREVIEW_SIZE).map((email, i) => (i + 1) + ". " + email).join("\n")
    : "No emails yet.";
  const signup = botUsername ? "\n\nFirst time? Tap “Register in private” to open @" + botUsername +
    ". Tap Start and send your email, then return here and tap “Enlist / revoke”." : "";
  return title + "\nEnlisted: " + total + signup + "\n\nEmails (first " + PREVIEW_SIZE + "):\n" + preview;
}
export function defaultRateLimit(action) {
  const limit = DEFAULT_LIMITS[action];
  return limit ? { max: limit.max, seconds: limit.seconds } : null;
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}
function nowIso() {
  return new Date().toISOString();
}
function randomId() {
  return crypto.randomUUID().replaceAll("-", "");
}
async function telegram(env, method, payload) {
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error("Telegram " + method + " failed: " + (result.description || response.status));
  }
  return result.result;
}
async function getBotUsername(env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (botIdentity?.token === token) return botIdentity.username;
  const { username } = await telegram(env, "getMe", {});
  botIdentity = { token, username };
  return username;
}
async function sendDocument(env, chatId, filename, contents, caption, type = "text/plain") {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("caption", caption);
  form.set("document", new Blob([contents], { type: type + "; charset=utf-8" }), filename);
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendDocument", {
    method: "POST",
    body: form
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error("Telegram sendDocument failed: " + (result.description || response.status));
  }
}

async function handleUpdate(update, env) {
  if (!update || typeof update !== "object") return;
  if (update.message) await handleMessage(update.message, env);
  else if (update.inline_query) await handleInlineQuery(update.inline_query, env);
  else if (update.callback_query) await handleCallback(update.callback_query, env);
}
async function handleMessage(message, env) {
  if (!message.from || !message.chat || message.chat.type !== "private") return;
  const userId = message.from.id;
  const text = typeof message.text === "string" ? message.text.trim() : "";
  const command = text.split(/\s+/, 1)[0].split("@", 1)[0].toLowerCase();

  if (command === "/start") {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO users (telegram_id, email, awaiting_email, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)"
    ).bind(userId, nowIso(), nowIso()).run();
    const user = await getUser(env.DB, userId);
    if (user.email) {
      await env.DB.prepare("UPDATE users SET awaiting_email = 0 WHERE telegram_id = ?").bind(userId).run();
      await sendMessage(env, userId, "You’re already registered. Return to the group petition and tap “Enlist / revoke” to join. Use /help to see bot commands.");
    } else {
      await env.DB.prepare("UPDATE users SET awaiting_email = 1 WHERE telegram_id = ?").bind(userId).run();
      await sendMessage(env, userId, "Step 1: Send your student email address here in this private chat.\n" +
        "Step 2: After registration is confirmed, return to the group petition and tap “Enlist / revoke” to join.\n\n" +
        privacyNotice());
    }
    return;
  }

  const user = await getUser(env.DB, userId);
  if (user && user.awaiting_email && command === "/cancel") {
    await env.DB.prepare("UPDATE users SET awaiting_email = 0 WHERE telegram_id = ?").bind(userId).run();
    await sendMessage(env, userId, "Email entry cancelled.");
    return;
  }
  if (user && user.awaiting_email) {
    await saveEmail(env, userId, text, !user.email);
    return;
  }

  if (command === "/id") return sendMessage(env, userId, "Your Telegram ID is " + userId + ".");
  if (command === "/help") return sendMessage(env, userId, helpText());
  if (command === "/change_email") {
    if (!isRegistered(user)) return sendMessage(env, userId, "Start with /start and register an email first.");
    await env.DB.prepare("UPDATE users SET awaiting_email = 1 WHERE telegram_id = ?").bind(userId).run();
    return sendMessage(env, userId, "Send your new email address. Existing enlistments keep their email snapshot. Use /cancel to stop.");
  }
  if (command === "/my_petitions") {
    if (!isRegistered(user)) return sendMessage(env, userId, "Start with /start and register an email first.");
    return showOwnerPetitions(env, userId, 0);
  }
  if (["/admins", "/addadmin", "/removeadmin", "/rates", "/setrate"].includes(command)) {
    return handleAdminCommand(env, userId, command, text);
  }
  if (text) await sendMessage(env, userId, "Use /help to see available commands.");
}
function privacyNotice() {
  return "Privacy notice: emails are stored indefinitely. Addresses may appear in petition lists and can be exported by petition owners. Registered users who can press a petition's list button can receive its list privately. Email ownership is not verified.";
}
function helpText() {
  return [
    "Petition bot commands:",
    "/my_petitions — export your petition emails as plain text, a CC list, or contacts",
    "/change_email — change your registered email",
    "/id — show your Telegram ID",
    "In a group, type @botusername followed by a petition title and select the result.",
    "Enlistment buttons toggle your status. The list button sends the current list privately."
  ].join("\n");
}
function isRegistered(user) {
  return Boolean(user && user.email);
}
async function getUser(db, userId) {
  return db.prepare("SELECT telegram_id, email, awaiting_email FROM users WHERE telegram_id = ?")
    .bind(userId).first();
}
async function saveEmail(env, userId, value, firstRegistration) {
  const email = normalizeEmail(value);
  if (!isValidEmail(email)) {
    await sendMessage(env, userId, "That does not look like a valid email address. Please send a valid address.");
    return;
  }
  const now = nowIso();
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET email = ?, awaiting_email = 0, updated_at = ? WHERE telegram_id = ?")
        .bind(email, now, userId),
      env.DB.prepare("INSERT INTO admins (telegram_id, added_at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM admins)")
        .bind(userId, now)
    ]);
  } catch (error) {
    const existing = await env.DB.prepare("SELECT telegram_id FROM users WHERE email = ? AND telegram_id <> ?")
      .bind(email, userId).first();
    if (existing) {
      await sendMessage(env, userId, "That email is already registered to another Telegram account. Please use your own address.");
      return;
    }
    throw error;
  }
  const admin = await env.DB.prepare("SELECT 1 FROM admins WHERE telegram_id = ?").bind(userId).first();
  const confirmation = admin
    ? "Email registered. You are a bot admin. Use /help and /admins for admin commands."
    : "Email registered. Use /help to see commands.";
  await sendMessage(env, userId, confirmation +
    (firstRegistration ? "\n\nTo join, return to the group petition and tap “Enlist / revoke”." : ""));
}

async function handleInlineQuery(query, env) {
  const user = await getUser(env.DB, query.from.id);
  if (!isRegistered(user)) {
    await telegram(env, "answerInlineQuery", {
      inline_query_id: query.id, results: [], cache_time: 0, is_personal: true,
      switch_pm_text: "Start bot and register", switch_pm_parameter: "register"
    });
    return;
  }
  if (query.chat_type !== "group" && query.chat_type !== "supergroup") {
    await telegram(env, "answerInlineQuery", {
      inline_query_id: query.id, results: [], cache_time: 0, is_personal: true,
      switch_pm_text: "Use this bot in a group", switch_pm_parameter: "register"
    });
    return;
  }
  if (!(await rateAllowed(env.DB, query.from.id, "inline"))) {
    await telegram(env, "answerInlineQuery", { inline_query_id: query.id, results: [], cache_time: 0, is_personal: true });
    return;
  }
  const title = normalizeTitle(query.query);
  if (!title) {
    await telegram(env, "answerInlineQuery", { inline_query_id: query.id, results: [], cache_time: 0, is_personal: true });
    return;
  }

  const botUsername = await getBotUsername(env);
  const id = randomId();
  const expires = Math.floor(Date.now() / 1000) + CANDIDATE_TTL_SECONDS;
  await env.DB.prepare("DELETE FROM inline_candidates WHERE expires_at <= ?")
    .bind(Math.floor(Date.now() / 1000)).run();
  await env.DB.prepare("INSERT INTO inline_candidates (id, owner_id, title, expires_at) VALUES (?, ?, ?, ?)")
    .bind(id, query.from.id, title, expires).run();
  await telegram(env, "answerInlineQuery", {
    inline_query_id: query.id,
    cache_time: 0,
    is_personal: true,
    results: [{
      type: "article", id,
      title,
      description: "Insert this petition into the group.",
      input_message_content: { message_text: renderPetition(title, [], 0, botUsername) },
      reply_markup: petitionKeyboard(id, botUsername)
    }]
  });
}
function petitionKeyboard(id, botUsername) {
  return { inline_keyboard: [
    [
      { text: "Enlist / revoke", callback_data: "toggle:" + id },
      { text: "See list", callback_data: "list:" + id }
    ],
    [{ text: "Register in private", url: "https://t.me/" + botUsername + "?start=register" }]
  ] };
}

async function handleCallback(callback, env) {
  const userId = callback.from.id;
  const data = String(callback.data || "");
  const parts = data.split(":");
  const action = parts[0];
  const user = await getUser(env.DB, userId);
  if (!isRegistered(user)) {
    if (action === "toggle" || action === "list") {
      const botUsername = await getBotUsername(env);
      const retry = action === "toggle" ? "Enlist / revoke" : "See list";
      await answerCallback(env, callback.id, "Register first: tap “Register in private” or open @" + botUsername +
        " in a private chat. Tap Start, send your email, then return and tap “" + retry + "”.", true);
    } else {
      await answerCallback(env, callback.id, "Start the bot and register your email first.", true);
    }
    return;
  }

  if (action === "toggle" || action === "list") {
    if (!(await rateAllowed(env.DB, userId, action))) {
      await answerCallback(env, callback.id, "Rate limit reached. Please try again shortly.", true);
      return;
    }
    const petition = await activateCandidate(env.DB, parts[1]);
    if (!petition) {
      await answerCallback(env, callback.id, "This petition link expired. Insert it again from inline mode.", true);
      return;
    }
    const botUsername = await getBotUsername(env);
    if (action === "toggle") {
      await env.DB.prepare(
        "INSERT INTO enlistments (petition_id, user_id, email_snapshot, active, updated_at) VALUES (?, ?, ?, 1, ?) " +
        "ON CONFLICT (petition_id, user_id) DO UPDATE SET " +
        "active = 1 - enlistments.active, " +
        "email_snapshot = CASE WHEN enlistments.active = 1 THEN enlistments.email_snapshot ELSE excluded.email_snapshot END, " +
        "updated_at = excluded.updated_at"
      ).bind(petition.id, userId, user.email, nowIso()).run();
    }
    await answerCallback(env, callback.id, action === "toggle" ? "Enlistment status updated." : "Sending the list privately.");
    await refreshPetitionMessage(env, callback, petition.id, botUsername);
    if (action === "list") await sendListPage(env, userId, petition.id, 0, false, null);
    return;
  }
  if (action === "listpage") {
    if (!(await rateAllowed(env.DB, userId, "list"))) {
      await answerCallback(env, callback.id, "Rate limit reached. Please try again shortly.", true);
      return;
    }
    await answerCallback(env, callback.id);
    return sendListPage(env, userId, parts[1], parseNonNegative(parts[2], 0), true, callback.message);
  }
  if (action === "own") {
    await answerCallback(env, callback.id);
    return showPetitionOwnerControls(env, userId, parts[1]);
  }
  if (action === "ownpage") {
    await answerCallback(env, callback.id);
    return showOwnerPetitions(env, userId, parseNonNegative(parts[1], 0), callback.message);
  }
  if (action === "export") return exportPetition(env, callback, userId, parts[1], parts[2]);
  await answerCallback(env, callback.id, "Unknown action.", true);
}
function parseNonNegative(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}
async function activateCandidate(db, id) {
  if (!id || !/^[a-f0-9]{32}$/.test(id)) return null;
  let petition = await db.prepare("SELECT id, owner_id, title FROM petitions WHERE id = ?").bind(id).first();
  if (petition) return petition;
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare(
      "INSERT INTO petitions (id, owner_id, title, created_at) " +
      "SELECT id, owner_id, title, ? FROM inline_candidates WHERE id = ? AND expires_at > ? " +
      "ON CONFLICT (id) DO NOTHING"
    ).bind(nowIso(), id, now),
    db.prepare("DELETE FROM inline_candidates WHERE id = ?").bind(id)
  ]);
  petition = await db.prepare("SELECT id, owner_id, title FROM petitions WHERE id = ?").bind(id).first();
  return petition || null;
}
async function rateAllowed(db, userId, action) {
  const configured = await db.prepare("SELECT max_requests, window_seconds FROM rate_limits WHERE action = ?")
    .bind(action).first();
  const limit = configured
    ? { max: Number(configured.max_requests), seconds: Number(configured.window_seconds) }
    : DEFAULT_LIMITS[action];
  if (!limit) return false;
  const now = Math.floor(Date.now() / 1000);
  const start = Math.floor(now / limit.seconds) * limit.seconds;
  await db.prepare(
    "INSERT INTO rate_windows (user_id, action, window_start, request_count) VALUES (?, ?, ?, 1) " +
    "ON CONFLICT (user_id, action) DO UPDATE SET " +
    "request_count = CASE WHEN rate_windows.window_start = excluded.window_start THEN rate_windows.request_count + 1 ELSE 1 END, " +
    "window_start = excluded.window_start"
  ).bind(userId, action, start).run();
  const current = await db.prepare("SELECT request_count FROM rate_windows WHERE user_id = ? AND action = ?")
    .bind(userId, action).first();
  return current.request_count <= limit.max;
}
async function countEnlistments(db, petitionId) {
  const row = await db.prepare("SELECT COUNT(*) AS total FROM enlistments WHERE petition_id = ? AND active = 1")
    .bind(petitionId).first();
  return Number(row.total);
}
async function currentEmails(db, petitionId, limit, offset) {
  const result = await db.prepare(
    "SELECT email_snapshot FROM enlistments WHERE petition_id = ? AND active = 1 " +
    "ORDER BY updated_at ASC, user_id ASC LIMIT ? OFFSET ?"
  ).bind(petitionId, limit, offset).all();
  return (result.results || []).map((row) => row.email_snapshot);
}
async function refreshPetitionMessage(env, callback, petitionId, botUsername) {
  const target = callback.inline_message_id
    ? { inline_message_id: callback.inline_message_id }
    : callback.message ? { chat_id: callback.message.chat.id, message_id: callback.message.message_id } : null;
  if (!target) return;
  const petition = await env.DB.prepare("SELECT title FROM petitions WHERE id = ?").bind(petitionId).first();
  const total = await countEnlistments(env.DB, petitionId);
  const emails = await currentEmails(env.DB, petitionId, PREVIEW_SIZE, 0);
  try {
    await telegram(env, "editMessageText", {
      ...target, text: renderPetition(petition.title, emails, total, botUsername), reply_markup: petitionKeyboard(petitionId, botUsername)
    });
  } catch (error) {
    if (!String(error.message).includes("message is not modified")) throw error;
  }
}
async function answerCallback(env, id, text, alert) {
  const payload = { callback_query_id: id };
  if (text) payload.text = String(text).slice(0, 200);
  if (alert) payload.show_alert = true;
  await telegram(env, "answerCallbackQuery", payload);
}
async function sendListPage(env, userId, petitionId, page, edit, message) {
  const petition = await env.DB.prepare("SELECT id, title FROM petitions WHERE id = ?").bind(petitionId).first();
  if (!petition) return sendMessage(env, userId, "Petition not found.");
  const total = await countEnlistments(env.DB, petitionId);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), pages - 1);
  const emails = await currentEmails(env.DB, petitionId, PAGE_SIZE, safePage * PAGE_SIZE);
  const body = petition.title + "\nEnlisted: " + total + "\nPage " + (safePage + 1) + " of " + pages +
    "\n\n" + (emails.length ? emails.join("\n") : "No emails enlisted yet.");
  const nav = [];
  if (safePage > 0) nav.push({ text: "Previous", callback_data: "listpage:" + petitionId + ":" + (safePage - 1) });
  if (safePage + 1 < pages) nav.push({ text: "Next", callback_data: "listpage:" + petitionId + ":" + (safePage + 1) });
  const extra = nav.length ? { reply_markup: { inline_keyboard: [nav] } } : {};
  if (edit && message) {
    return telegram(env, "editMessageText", {
      chat_id: message.chat.id, message_id: message.message_id, text: body, ...extra
    });
  }
  return sendMessage(env, userId, body, extra);
}
async function sendMessage(env, chatId, text, extra) {
  return telegram(env, "sendMessage", { chat_id: chatId, text, ...(extra || {}) });
}
function truncate(value, max) {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : value;
}
async function showOwnerPetitions(env, ownerId, page, message) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM petitions WHERE owner_id = ?").bind(ownerId).first();
  const pages = Math.max(1, Math.ceil(Number(row.total) / PETITION_PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), pages - 1);
  const result = await env.DB.prepare(
    "SELECT id, title FROM petitions WHERE owner_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?"
  ).bind(ownerId, PETITION_PAGE_SIZE, safePage * PETITION_PAGE_SIZE).all();
  const buttons = (result.results || []).map((item) => [{
    text: truncate(item.title, 60), callback_data: "own:" + item.id
  }]);
  if (!buttons.length) {
    const text = "You do not have published petitions yet. Insert a title inline in a group; it is saved when its first button is pressed.";
    if (message) return telegram(env, "editMessageText", { chat_id: message.chat.id, message_id: message.message_id, text });
    return sendMessage(env, ownerId, text);
  }
  const nav = [];
  if (safePage > 0) nav.push({ text: "Previous", callback_data: "ownpage:" + (safePage - 1) });
  if (safePage + 1 < pages) nav.push({ text: "Next", callback_data: "ownpage:" + (safePage + 1) });
  if (nav.length) buttons.push(nav);
  const text = "Your petitions (page " + (safePage + 1) + " of " + pages + "). Choose one to export.";
  const extra = { reply_markup: { inline_keyboard: buttons } };
  if (message) return telegram(env, "editMessageText", { chat_id: message.chat.id, message_id: message.message_id, text, ...extra });
  return sendMessage(env, ownerId, text, extra);
}
async function showPetitionOwnerControls(env, ownerId, petitionId) {
  const petition = await env.DB.prepare("SELECT id, title FROM petitions WHERE id = ? AND owner_id = ?")
    .bind(petitionId, ownerId).first();
  if (!petition) return sendMessage(env, ownerId, "That petition is not yours or no longer exists.");
  const total = await countEnlistments(env.DB, petitionId);
  return sendMessage(env, ownerId, petition.title + "\nEnlisted: " + total, {
    reply_markup: { inline_keyboard: [
      [{ text: "Export emails (.txt)", callback_data: "export:" + petitionId }],
      [{ text: "Copy-ready CC list (.txt)", callback_data: "export:" + petitionId + ":cc" }],
      [{ text: "Importable contacts (.vcf)", callback_data: "export:" + petitionId + ":vcf" }]
    ] }
  });
}
function canPasteIntoCc(email) {
  // Keep list separators and display-name syntax out of unquoted addresses.
  return /^(?:"(?:[^"\\\s\x00-\x1f\x7f]|\\[!-~])+"|[^@,;:<>()"\\[\]\s\x00-\x1f\x7f]+)@[^@,;:<>()"\\[\]\s\x00-\x1f\x7f]+$/u.test(email);
}
function renderVCardContacts(emails) {
  const encoder = new TextEncoder();
  return emails.map((email) => {
    const value = email.replaceAll("\\", "\\\\").replace(/\r\n|\r|\n/g, "\\n")
      .replaceAll(";", "\\;").replaceAll(",", "\\,");
    const lines = ["BEGIN:VCARD", "VERSION:3.0", "FN:" + value, "N:" + value + ";;;;",
      "EMAIL;TYPE=INTERNET:" + value, "END:VCARD"];
    return lines.map((line) => {
      let folded = "";
      let length = 0;
      for (const char of line) {
        const bytes = encoder.encode(char).length;
        if (length + bytes > 75) {
          folded += "\r\n ";
          length = 1;
        }
        folded += char;
        length += bytes;
      }
      return folded;
    }).join("\r\n") + "\r\n";
  }).join("");
}
async function exportPetition(env, callback, ownerId, petitionId, format) {
  const petition = await env.DB.prepare("SELECT id, title FROM petitions WHERE id = ? AND owner_id = ?")
    .bind(petitionId, ownerId).first();
  if (!petition) return answerCallback(env, callback.id, "Only the petition owner can export this list.", true);
  if (!(await rateAllowed(env.DB, ownerId, "export"))) {
    return answerCallback(env, callback.id, "Export limit reached. Please try again later.", true);
  }
  const emails = await currentEmails(env.DB, petitionId, -1, 0);
  if (!emails.length) {
    await answerCallback(env, callback.id, "There are no enlisted emails to export.", true);
    return sendMessage(env, ownerId, "This petition has no enlisted emails yet.");
  }
  const filename = "petition-" + petitionId;
  const caption = petition.title + " — " + emails.length + " enlisted email(s)";
  if (format === "cc") {
    const uniqueEmails = [...new Set(emails)];
    const recipients = uniqueEmails.filter(canPasteIntoCc);
    if (!recipients.length) {
      return answerCallback(env, callback.id, "None of the enlisted addresses can be formatted for CC.", true);
    }
    const skipped = uniqueEmails.length - recipients.length;
    const note = skipped ? "\nSkipped " + skipped + " address(es) with unsupported CC syntax." : "";
    await answerCallback(env, callback.id, "Preparing your CC list.");
    return sendDocument(env, ownerId, filename + "-cc.txt", recipients.join(", "),
      petition.title + " — " + recipients.length + " CC recipient(s)\nCopy the file contents into the CC field." + note);
  }
  if (format === "vcf") {
    const contacts = [...new Set(emails)];
    await answerCallback(env, callback.id, "Preparing your contacts.");
    return sendDocument(env, ownerId, filename + "-contacts.vcf", renderVCardContacts(contacts),
      petition.title + " — " + contacts.length + " contact(s)\nImport this file into your email app’s contacts or address book.",
      "text/vcard");
  }
  await answerCallback(env, callback.id, "Preparing your export.");
  return sendDocument(env, ownerId, filename + ".txt", emails.join("\n"), caption);
}

async function handleAdminCommand(env, userId, command, text) {
  const admin = await env.DB.prepare("SELECT 1 FROM admins WHERE telegram_id = ?").bind(userId).first();
  if (!admin) return sendMessage(env, userId, "This command is available to bot admins only.");
  if (command === "/admins") {
    const rows = await env.DB.prepare("SELECT telegram_id FROM admins ORDER BY added_at").all();
    return sendMessage(env, userId, "Bot admins:\n" + (rows.results || []).map((r) => r.telegram_id).join("\n"));
  }
  if (command === "/addadmin" || command === "/removeadmin") {
    const target = Number(text.split(/\s+/)[1]);
    if (!Number.isSafeInteger(target) || target <= 0) return sendMessage(env, userId, "Usage: " + command + " <telegram_user_id>");
    if (command === "/addadmin") {
      await env.DB.prepare("INSERT OR IGNORE INTO admins (telegram_id, added_at) VALUES (?, ?)")
        .bind(target, nowIso()).run();
      return sendMessage(env, userId, "Admin access granted to " + target + ".");
    }
    const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM admins").first();
    if (target === userId && Number(count.total) <= 1) return sendMessage(env, userId, "You cannot remove the last bot admin.");
    await env.DB.prepare("DELETE FROM admins WHERE telegram_id = ?").bind(target).run();
    return sendMessage(env, userId, "Admin access removed from " + target + ".");
  }
  if (command === "/rates") {
    const lines = [];
    for (const action of Object.keys(DEFAULT_LIMITS)) {
      const configured = await env.DB.prepare("SELECT max_requests, window_seconds FROM rate_limits WHERE action = ?").bind(action).first();
      const limit = configured
        ? { max: Number(configured.max_requests), seconds: Number(configured.window_seconds) }
        : DEFAULT_LIMITS[action];
      lines.push(action + ": " + limit.max + " requests / " + limit.seconds + " seconds");
    }
    return sendMessage(env, userId, lines.join("\n") + "\n/setrate <action> <max_requests> <window_seconds>");
  }
  if (command === "/setrate") {
    const parts = text.split(/\s+/);
    const action = parts[1];
    const max = Number(parts[2]);
    const seconds = Number(parts[3]);
    if (!DEFAULT_LIMITS[action] || !Number.isInteger(max) || max < 1 || max > 10000 ||
        !Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
      return sendMessage(env, userId, "Usage: /setrate <inline|toggle|list|export> <max 1-10000> <window_seconds 1-86400>");
    }
    await env.DB.prepare(
      "INSERT INTO rate_limits (action, max_requests, window_seconds) VALUES (?, ?, ?) " +
      "ON CONFLICT (action) DO UPDATE SET max_requests = excluded.max_requests, window_seconds = excluded.window_seconds"
    ).bind(action, max, seconds).run();
    return sendMessage(env, userId, "Updated " + action + " rate limit.");
  }
}
