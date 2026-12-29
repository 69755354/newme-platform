# Click-to-WhatsApp ad leads (OS fix S18)

A customer who taps a Meta "click to WhatsApp" ad and writes to the company number arrives at
`/api/whatsapp/webhook` (alias `/api/meta/whatsapp-webhook`). Signature: `WHATSAPP_APP_SECRET` or
`META_APP_SECRET`. Verification token: `WHATSAPP_WEBHOOK_VERIFY_TOKEN`. Channels come from the existing
`whatsapp_pilot_channels` allowlist.

- Stored: customer phone, message id/time/direction, WABA and number ids, and the ad referral
  (`ctwa_clid`, ad id, ad link, headline). Never stored: chat text, ad body text, media links, contact or history sync content.
- `record_whatsapp_ad_event()` (service role only) serialises per customer phone, so replays, reordering and concurrent
  deliveries give one lead. Existing active lead with the same phone: gets the click id once (never replaced). No match and an
  ad referral: new lead (`source=whatsapp`, `source_channel=whatsapp_ctwa`, no owner). No match, no referral: new lead with
  `source_channel=whatsapp_direct` unless `WHATSAPP_ORGANIC_LEADS_ENABLED=false`. Our own outbound message never creates a lead.
- Feedback: `whatsapp_capi_events` outbox, one row per (lead, event). LeadSubmitted when the click id is first attached;
  QualifiedLead at requirement_confirmed or later, or quality good/normal; Purchase when the contract becomes active
  (contract amount). Differs from the form funnel only in that `contacted` queues nothing.
- Sender: `node scripts/whatsapp-capi-send.mjs [--execute]`; sends only with `META_WA_DATASET_ID` and `META_CAPI_ACCESS_TOKEN`
  set, otherwise the queue only fills. Exit code 1 on failures, review-required or events that used all 5 attempts.
- Marketing export: `GET /api/leads/whatsapp-ads/export` (admin, boss, operator), `?format=json`, `?from=&to=`.
- Switches: `WHATSAPP_AD_LEADS_ENABLED=false` turns the whole ad path off.

## 内部号码排除（S45）
环境变量 `NEWME_WA_INTERNAL_NUMBERS`：逗号分隔的 E.164 号码（例如 `+971500000000,+971500000001`），填员工号和私人号。留空或不设 = 完全不变（默认）。命中的号码：聊天照常保存，但不会新建线索、不带广告点击编号（因此不产生 Meta 事件）；若该号码此前已有未归档线索，聊天仍会挂到那条线索上。改值后需重启应用生效。

## Salesperson numbers (purpose `sales`)
Stored only in `whatsapp_sales_conversations` / `whatsapp_sales_messages`; never a lead, notification, Meta event or reply.

- **Before any application rollback to a release without this feature, set every `sales` channel to `enabled = false`.** The
  older application treats an enabled `sales` row as intake and would create leads and Meta events from staff chats.
- Chat history can be requested from Meta once per number, within 24 h of onboarding. First register and enable the channel,
  send one live message and confirm its row; only then request the history.
- Off: `enabled = false` on the channel (no restart) or `WHATSAPP_SALES_CHANNELS_ENABLED=false`.
