# Support

One conversation per person, stored only on the home server
(`SHARES_DIR/support/support.db`, in the nightly backup).

- **App:** Help & support chat, behind the feature switch `support_chat` (off
  by default). Text, a screenshot, the app's error log. While the switch is
  off the app keeps the old Send feedback form.
- **Public support bot (optional):** make a second bot in @BotFather and set
  `SUPPORT_BOT_TOKEN` (never the admin bot's token). Same conversations.
- **Admin:** dashboard Support tab (unread badge, reply, block), and the admin
  bot posts every message: reply to it in Telegram, or press Reply / Block.
- **FAQ:** `<PUBLIC_URL>/faq`; texts in `src/faq.js` (one entry per language).
- **Limits:** 20 messages per person per hour, 4000 characters, screenshot
  1 MB (JPEG/PNG), log 100 kB. The bot, over everyone: 60 new conversations
  per hour, 500 messages per day. Screenshots and logs: 200 MB in all (the
  oldest go first). Screenshots
  and logs are dropped after 90 days; deleting an account deletes its thread.
