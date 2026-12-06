# Belist petition bot

A dependency-free Telegram petition bot on Cloudflare Workers and D1. Inline mode lets users place petition messages in groups without adding the bot as a group member.

## Setup

1. Create a Cloudflare D1 database named belist-petitions with npx wrangler d1 create belist-petitions.
2. Replace the placeholder database_id in wrangler.toml with the database ID printed by Wrangler.
3. For local development, apply the schema with npx wrangler d1 execute belist-petitions --local --file=./schema.sql.
4. Apply the production schema before deploying with npx wrangler d1 execute belist-petitions --remote --file=./schema.sql.
5. Set secrets with npx wrangler secret put TELEGRAM_BOT_TOKEN and npx wrangler secret put WEBHOOK_SECRET.
6. Deploy with npx wrangler deploy.
7. Set TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, and WORKER_URL in your environment, then run node scripts/set-webhook.mjs.
8. Enable inline mode for the bot through BotFather.

Wrangler is the deployment tool; application runtime code has no external package dependencies. The first account to start the bot and successfully register an email becomes the initial admin.

## Usage

- To join your first petition, tap **Register in private** on the petition or open the bot username shown in the message. Tap **Start**, send your email in the private chat, and wait for confirmation. Then return to the group and tap **Enlist / revoke** to join. The bot checks basic email format, trims and lowercases addresses, and enforces uniqueness. It does not verify ownership.
- In a group, type @botusername followed by a petition title and select the result. The petition is saved when someone presses its first button; unused inline candidates expire after 15 minutes.
- The inline message shows title, count, and up to five active email addresses. Enlist / revoke toggles the account's status. See list sends the current list privately, 10 addresses per page.
- Use `/my_petitions` privately and select a petition to export its active email list:
  - **Copy-ready CC list (.txt):** Copy the comma-separated addresses into the CC field of a new message.
  - **Importable contacts (.vcf):** Import the vCard file into a contacts app or address book that supports vCard (such as Google Contacts or Apple Contacts), then select the imported contacts in the CC field.
  - **Export emails (.txt):** Download the original list with one address per line.
  An empty petition returns a message instead of an empty file.
- /change_email updates the registered address; existing enlistments keep their email snapshot.
- The privacy notice explains indefinite storage, list access, owner exports, and lack of email ownership verification.

## Admin commands

/id shows your Telegram user ID. /admins lists admins. /addadmin <telegram_user_id> and /removeadmin <telegram_user_id> manage admins. /rates shows limits. /setrate <inline|toggle|list|export> <max_requests> <window_seconds> changes a limit.

Starting limits are 30 inline queries per user per minute, 10 enlistment toggles per minute, 5 list requests per minute, and 3 exports per hour. Admin values may be 1–10,000 requests and 1–86,400 seconds.

## Validation

Run node --test. The webhook requires Telegram's X-Telegram-Bot-Api-Secret-Token header to match WEBHOOK_SECRET. GET responds with a health message and does not expose configuration.
