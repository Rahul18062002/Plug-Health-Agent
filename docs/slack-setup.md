# Slack setup

Plug Health posts to Slack **through viaSocket embed**: no Slack app of our own, no Slack token in our env. The
team's Slack account is connected once to viaSocket as the embed user `PLUG_HEALTH_USER_ID` (default
`plug-health-team`), and every message runs Slack's **Send Message** action (`Send_Message`, version `v110`) on that
connection.

## 1. Connect Slack (once)

1. Start the service (see the README) and open **`https://<your host>/connect-slack`**.
   - This page hands out an embed token, so it needs `DASHBOARD_PASSWORD` (basic auth, any user name) or a request
     from the machine itself (`http://localhost:8080/connect-slack`).
2. Click **Connect Slack**. viaSocket's popup opens on Slack's consent screen: sign in with the Slack account that
   should post (a shared team/bot account is best, so it outlives any one person), pick the workspace, click **Allow**.
3. The page says **Connected.** The service checked that the connection belongs to the Plug Health user, enabled
   Slack for it once, and stored the connection id and the enabled app's id (a credential: never shown or logged) in
   its database.

If the connection later expires, the page shows **expired**; click **Connect Slack** again and it reconnects in place.

## 2. Pick the channel

1. Create the channel if needed (default name: `#plug-health`, from `SLACK_CHANNEL`).
2. **Invite the connected account to it** (`/invite @<that account>` in the channel) so it can post there. For a
   private channel this is required; Slack answers `not_in_channel` otherwise.
3. On `/connect-slack`, the **Channel** list shows the channels that account can post to, pre-selected to
   `SLACK_CHANNEL`. Pick it and click **Save channel**.

## 3. Test

- On `/connect-slack`, click **Send a test message**. It should appear in the channel within a few seconds.
- Or from the host: `docker compose exec plug-health node dist/cli/liveTest.js --slack`.
- Then a dry run of the agent shows what it would post, without posting:
  `docker compose exec plug-health node dist/cli/agent.js --dry-run --wait`.

## What the agent can post

- `post_slack_message(kind: "alert")`: only when the team must act now.
- `post_slack_message(kind: "summary")`: exactly one per run. If a run ends without it, the service itself posts
  `⚠️ agent run incomplete (run N, date): reason`.
- `reply_in_thread`: only into threads of messages this service posted (escalations, "✅ Recovered").

All text goes through redaction before it is sent: e-mails, phone numbers, tokens, keys, IPs and long ids are masked;
Slack mentions (`<@U…>`) and message timestamps are kept. In dry runs nothing is sent: the text is stored with kind
`dry_run` and shown on the run's page.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Slack is not connected: open /connect-slack` | Step 1. |
| `No Slack channel picked` | Step 2. |
| `not_in_channel` / `channel_not_found` | Invite the connected account to the channel (step 2.2), then pick it again. |
| Channel list empty | The account sees no channels it can post to; check the workspace, or reconnect. |
| `Flow is currently paused` | Reconnect on `/connect-slack`; the service resumes the enabled app. |
