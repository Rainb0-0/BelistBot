const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.WEBHOOK_SECRET;
const workerUrl = process.env.WORKER_URL;
if (!token || !secret || !workerUrl) throw new Error("Set TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, and WORKER_URL.");

const response = await fetch("https://api.telegram.org/bot" + token + "/setWebhook", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    url: workerUrl,
    secret_token: secret,
    allowed_updates: ["message", "inline_query", "callback_query"]
  })
});
const result = await response.json();
if (!response.ok || !result.ok) throw new Error("Telegram setWebhook failed: " + (result.description || response.status));
console.log("Webhook configured.");
