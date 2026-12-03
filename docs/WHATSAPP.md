# WhatsApp two-way assistant: how it works

Handoff notes for anyone (person or AI agent) working on the WhatsApp side of the
Vice Principal AI Assistant. No secrets are in this file; they live in `server/.env`
(local, never committed) and in the Vercel project's environment variables.

## 1. The method in one paragraph

We use the **official Meta WhatsApp Business Cloud API** (not WhatsApp Web
automation, not an unofficial library, and never Ma'am's personal WhatsApp).
The assistant has its own WhatsApp Business number. When Ma'am sends that number
a text or voice note, **Meta calls our webhook** (an HTTPS POST to our server on
Vercel). The server checks the message really came from Meta (HMAC signature),
checks it came from Ma'am's number, turns a voice note into text (Google Gemini),
runs the same assistant brain the website uses (AI model + 18 tools: calendar,
tasks, reminders, Drive...), and **sends the answer back through the Graph API**
`/messages` endpoint.

```
Ma'am's WhatsApp ──► Meta Cloud API ──(webhook POST, signed)──► /api/whatsapp/webhook (Vercel)
                                                                  │ verify signature + sender
                                                                  │ voice note → download → Gemini transcription
                                                                  │ runTurn() = AI + tools (same as website)
Ma'am's WhatsApp ◄── Meta Cloud API ◄──(POST /{phone-id}/messages)─┘
```

## 2. Pieces and where they live

| Piece | Where |
|---|---|
| Webhook (receive, verify, reply) | `server/src/routes/whatsappWebhook.ts` |
| Mounted at `/api/whatsapp/webhook`, **before** the PIN check | `server/src/app.ts` |
| Raw body kept for the signature check (`express.json({ verify })` sets `req.rawBody`) | `server/src/app.ts` |
| Voice-note transcription (Gemini, or Groq Whisper if `GROQ_API_KEY` is set) | `server/src/ai/transcribe.ts` |
| AI brain + tools (shared with the website) | `server/src/assistant/agent.ts`, `tools.ts`, `prompt.ts` |
| AI provider switch (Gemini free / Claude paid) | `server/src/ai/claude.ts`, `server/src/ai/gemini.ts` |
| Outgoing reminders to Ma'am (template messages) | `server/src/connectors/whatsappSelf.ts` |
| Messages to other people (prepared, Ma'am taps Send) | `server/src/connectors/whatsappConnector.ts` |
| WhatsApp guidance for the AI's tone ("## On WhatsApp") | `server/src/assistant/prompt.ts` |
| Tests | `server/tests/whatsappWebhook.test.ts`, `server/tests/transcribe.test.ts` |

## 3. Step by step: what happens to one message

1. **GET verification (one time, at setup).** Meta calls
   `GET /api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`.
   If `hub.verify_token` equals `META_WA_VERIFY_TOKEN`, we echo `hub.challenge` (200), else 403.
2. **POST arrives.** Body is Meta's standard `entry[].changes[].value.messages[]` shape.
3. **Signature check.** `X-Hub-Signature-256: sha256=<hex>` must equal
   HMAC-SHA256(raw request body, `META_APP_SECRET`), compared with `timingSafeEqual`.
   Wrong or missing → 401. (If the Meta app is recreated, the app secret changes and
   every message is rejected until `META_APP_SECRET` is updated.)
4. **Sender filter.** Only messages whose `from` digits equal `VP_WHATSAPP_NUMBER`
   digits are handled. Everyone else is silently ignored.
5. **De-duplication.** Meta can deliver twice. Each message id is stored in
   `ActivityLog` (`kind = "whatsapp.in"`, `refId = message id`); a repeat is skipped.
6. **Read + typing.** One call marks the message read (blue ticks) and shows
   "typing…": `POST /{phone-id}/messages` with
   `{ messaging_product, status: "read", message_id, typing_indicator: { type: "text" } }`.
7. **Text or voice.**
   - Text → `"[WhatsApp message] " + body`.
   - Audio → `GET /{media-id}` gives a short-lived URL → download bytes with the
     same bearer token → `transcribeAudio()` (Gemini) → `"[WhatsApp voice note, transcribed automatically] " + text`, input mode `VOICE`.
   - Anything else (photo, file) → polite "not supported, use the app" reply.
8. **One conversation per day.** `todaysConversation()` reuses today's
   conversation (stored as `ActivityLog kind = "whatsapp.conversation"`, refId =
   conversation id, day boundary in Asia/Kolkata), so follow-ups like "and tomorrow?" work.
9. **Think.** `runTurn(conversationId, text, inputMode, undefined, whatsappModel())`:
   the AI reads the context block (date, today's list) and may call tools, looping until it answers.
10. **Format + send.** Markdown `**bold**` → WhatsApp `*bold*`. If the AI prepared a
    message for someone else (a "send" card), the reply adds "open the app and tap Send"
    plus `PUBLIC_ORIGIN`. Sent with `type: "text"` via `POST /{phone-id}/messages`,
    split into 4000-character chunks.
11. **Errors** are logged and Ma'am gets "Sorry, something went wrong…". The webhook
    always answers 200 at the end so Meta does not retry endlessly.

## 4. Meta-side setup (developers.facebook.com)

1. Create an app (type Business) and add the **WhatsApp** product.
2. Register the business phone number (WhatsApp → API Setup / Production setup).
   Note its **Phone number ID** and the **WhatsApp Business Account (WABA) ID**.
3. **Webhook:** WhatsApp → Configuration → Callback URL
   `https://vp-assistant.vercel.app/api/whatsapp/webhook`, Verify token = the value of
   `META_WA_VERIFY_TOKEN`. Verify and save, then subscribe the **messages** field.
4. **Link the WABA to the app** (needed or no webhooks arrive):
   `POST https://graph.facebook.com/v21.0/{WABA-ID}/subscribed_apps` with the token
   (or the "Subscribe webhooks" toggle). Check with
   `GET /{APP-ID}/subscriptions?access_token={APP-ID}|{APP-SECRET}`.
5. **Permanent token:** business.facebook.com → Settings → System users → Add (Admin)
   → Assign assets: the app **and the WhatsApp account** (full control) → Generate token,
   expiry *Never*, scopes `whatsapp_business_messaging` + `whatsapp_business_management`.
   Generate the token *after* assigning the WhatsApp account, or it cannot see it
   ("Viewer cannot access … Paid Message Account"). Temporary tokens from API Setup last ~24 h.
6. **App Secret:** App settings → Basic → App Secret → put in `META_APP_SECRET`.

Current (non-secret) ids: app `1621097995960582`, WABA `910046008802577`,
phone number ID `1408049809066057`, number **+1 555-878-4942**.

## 5. Environment variables

Set in `server/.env` locally and in Vercel (Production). After changing one on
Vercel, **redeploy**: `npx vercel deploy --prod --yes` from the repo root. Use
`vercel env update NAME production --yes` (value on stdin) for existing names.

| Variable | Meaning |
|---|---|
| `META_WA_TOKEN` | Permanent system-user token (bearer for all Graph calls) |
| `META_WA_PHONE_NUMBER_ID` | Sending number's Phone number ID |
| `META_APP_SECRET` | App secret, for the webhook signature check |
| `META_WA_VERIFY_TOKEN` | Our own random string, typed into Meta's webhook form |
| `VP_WHATSAPP_NUMBER` | Ma'am's number; the only sender answered |
| `META_WA_TEMPLATE`, `META_WA_TEMPLATE_LANG` | Approved template for reminders (`vp_task_reminder`, `en`) |
| `WHATSAPP_SELF_PROVIDER` | `meta` |
| `AI_PROVIDER` | `gemini` (free, current) or unset for Claude |
| `GEMINI_API_KEY` | Chat AI and voice transcription |
| `GEMINI_CHAT_MODEL`, `GEMINI_FALLBACK_MODELS` | Optional; default `gemini-3.5-flash-lite`, backups `gemini-3.1-flash-lite,gemini-3.8-flash` |
| `WHATSAPP_MODEL` | Optional model override for WhatsApp (ignored if not a Gemini name while on Gemini) |
| `PUBLIC_ORIGIN` | App link added to "tap Send" replies |

## 6. Rules and limits to respect

- **24-hour window:** free-text replies only work within 24 h of Ma'am's last
  message to the number. Messages the assistant starts itself (reminders) need an
  **approved template** and a **payment method** on the WhatsApp account.
- `hello_world` template only sends from Meta's public test numbers.
- **Never send to other people automatically.** For staff/parents the assistant
  prepares the message; Ma'am confirms and taps Send in the app.
- Never automate her personal WhatsApp.
- Keep secrets out of git (`server/.env`, service-account JSON are ignored).
- Vercel function limit is 60 s (`server/vercel.json`); the Gemini client gives up on a
  busy model after 12 s and tries the next so a reply fits.

## 7. Troubleshooting checklist

| Symptom | Check |
|---|---|
| No reply at all, nothing logged | Is the app alive? `GET /{APP-ID}?access_token={APP-ID}\|{SECRET}` ("Application has been deleted" happened once). Webhook subscribed? WABA `subscribed_apps`? |
| Logged nothing but Meta shows delivered | Signature failing: `META_APP_SECRET` is from a different app |
| Error 190 "Session has expired" | Temporary token; replace with system-user token |
| "Viewer cannot access … Paid Message Account" | System user not assigned the WhatsApp account; assign, then regenerate token |
| Webhook verify fails | `META_WA_VERIFY_TOKEN` mismatch, or deploy not finished |
| Function timeout | AI slow/busy; see `server/src/ai/gemini.ts` model list and timeouts |

Quick checks:
- Webhook alive: `curl "https://vp-assistant.vercel.app/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=ok"` → `ok`.
- Received messages: `ActivityLog` rows with `kind = 'whatsapp.in'`; replies are in `ConversationMessage` for today's conversation.
- Logs: `npx vercel logs vp-assistant.vercel.app --since 10m`.
