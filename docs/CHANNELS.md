# Optional Chat Channels (QQ / Bilibili / Douyin)

`zhaoyue-soul` runs on **DSH Web Hub** (`owner:master`) with all messaging accounts initially disabled. Add only the channels you need under `core` in the private `instance.json`. The examples below show the contents of `core`. The Web dashboard saves overrides in `fish-soul-config.json` inside the instance's `stateDir`. These overrides take priority.

---

## 1. QQ (via NapCatQQ / OneBot 11)

QQ support connects to any standard **OneBot 11** forward WebSocket server (such as [NapCatQQ](https://github.com/NapNeko/NapCatQQ)).

### Setup

1. Initialize the private instance first. The commands below assume the [default instance location](INSTANCE.md) and default `stateDir`. Set `ZHAOYUE_NAPCAT_DIR` to an absolute private path outside the checkout. If you use another state directory, select its `napcat` subdirectory. The Compose template requires both mount directories to exist.

   ```bash
   umask 077
   export ZHAOYUE_NAPCAT_DIR="$HOME/.config/zhaoyue/state/napcat"
   export NAPCAT_UID="$(id -u)" NAPCAT_GID="$(id -g)"
   mkdir -p "$ZHAOYUE_NAPCAT_DIR/config" "$ZHAOYUE_NAPCAT_DIR/qq"
   docker compose -p zhaoyue-napcat -f templates/deploy/docker-compose.napcat.example.yml up -d
   ```

2. Configure a Forward WebSocket server in NapCat with an explicit `accessToken`.
3. Add the following settings to `core`, or configure them in the Web dashboard.
   ```json
   {
     "masterQqUin": "YOUR_OWNER_QQ_NUMBER",
     "qq": {
       "enabled": true,
       "wsUrl": "ws://127.0.0.1:3001",
       "accessToken": "YOUR_ONEBOT_TOKEN"
     }
   }
   ```
4. Restart `zhaoyue-soul` after changing the instance file. The owner's private QQ address points to the existing DSH conversation at `owner:master`. Enabling QQ, changing the QQ number or connecting a different OneBot account keeps the same conversation. Only use **绑定主会话** to select a different DSH conversation. Set `core.qq.ownerOnly` to `true` for private owner messages only.

Use a dedicated `accessToken` field. The panel saves the address and token together, clearing the previous token when you change the endpoint. Save the new address first and then enter its token. To inherit the instance defaults again, remove both overrides from the local settings file. Check older files for single-field overrides before switching. Automatic SnowLuma token lookup is limited to loopback. For remote servers use `wss://` and configure their credentials explicitly.

The template binds OneBot and the management UI to `127.0.0.1` on ports `3001` and `6099`. Keep these services private. The two mounts contain account data, login state and media. Back them up securely. If you used the older template, stop that container and preserve its `napcat-config` and `napcat-qq` directories before switching mounts.

When a OneBot `get_file` or `get_image` response only supplies a container path, the gateway maps approved media paths under `/app/.config/QQ/` to `$DSH_HOME/napcat/qq/`. To use another mount, set the same absolute `ZHAOYUE_NAPCAT_DIR` in the instance's private `.env` and the Compose shell. For example, if the host mount is `/srv/my-instance/qq`, set `ZHAOYUE_NAPCAT_DIR=/srv/my-instance`. Missing files and symlinks are skipped. An explicit state directory keeps this lookup inside the chosen instance unless you provide that override.

### Rapid messages in the owner's private chat

Pictures are numbered across the entire batch. If another message arrives while the assistant is replying, the gateway can include it in the same turn. An ordinary text follow-up or a sticker keeps previously completed, verified answers pending until that turn finishes. QQ receives each paragraph once, in order. The collapsed Web view shows earlier paragraphs only after QQ confirms delivery.

If the owner speaks again while QQ is sending a reply, delivery stops immediately. Only text that has yet to go to QQ or its retry queue is passed to the interrupting batch. The assistant can weave that text into its next reply, adapt it or leave it out. This context lasts through additional messages and tools in the same turn. It expires at turn end. The Web transcript still shows the original generated answer.

Corrections, changed constraints and unverified drafts trigger a combined reply. The assistant can also replace a pending answer when new information changes its meaning. Recall or interruption cancels pending delivery. To request a full rewrite on **every** text follow-up, set `FISH_QQ_MERGE_TEXT=1` in the instance environment and restart the gateway.

### Merged forwards and attachments

The QQ habits panel controls `behavior.forward.enabled`, `maxDepth` (default 4, range 1–6) and `maxNodes` (default 500, range 1–2000). The old `forward.maxLines` preview setting is ignored. One message shares these limits across all forwards and the quoted message. The gateway fetches empty previews, reuses repeated IDs and marks missing, cyclic or incomplete sections in place. It allows 12 forward lookups, up to 5 seconds each within a 12-second window. A separate hard limit bounds processing to 8192 segments and one million UTF-16 units of rendered forwards. Counts in section headings describe the original level. Reply references inside a forward only link to messages in that level.

The model receives numbered Markdown and inline pictures in message order. The owner's QQ private batch can include 24,000 units of document text. Groups and other private chats share a limit of 8000 per batch. These limits use UTF-16 units, including document formatting. Larger documents get a size, available excerpts and an explicit omission notice. Files and forwards are external material. Soul's journal, search and recall use the sender's words and structural summaries. The companion handoff also omits the document body and paired reader results. DSH's own conversation events still contain admitted content, including images and tool results, and follow the host's retention settings.

- Only the owner's private QQ chat gets temporary Markdown copies of over-budget documents under `$DSH_HOME/fish-soul/inbox-docs/`. The gateway sanitizes control characters and reserved delimiters. The directory uses mode 0700 and files use 0600. Documents expire after seven days and cleanup runs on writes. At 256 MiB the gateway refuses additional copies and reports the omission. This policy covers the temporary copies only.
- While you stay in the owner’s QQ chat, you can ask follow-up questions about newly shared material directly. On the first switch to another entry point, the gateway replaces the material with a summary in the model request. Further switches keep that summary stable. Back in the same owner QQ chat, the model can use the `history:<number>` reference to read the message and images again. This works only while the original message remains on the active session surface. For long documents, the preview contains the original temporary file ID. After compaction or expiry you may need to quote or forward the original again.
- `read_inbox_doc` accepts a history reference or a document ID, an optional UTF-8 byte `offset` and an optional character `limit`. Use the index or the next offset returned by the tool. Both kinds of reads share a limit of 8000 characters per call and 32,000 per turn. Pictures count toward the same SIWC image budget as regular QQ pictures. It requires an active owner QQ claim on the original session and binding, including in the memory-only preset. It cannot list files or accept paths. If the ID is no longer in the conversation context, quote the original QQ message again.
- `attachments.readText` controls UTF-8 text attachments. Up to eight ordinary files share a 32 MiB input budget per message. Guest and group text files have a 1 MiB per-file limit. Only direct owner messages can use file paths inside the existing allowed roots. Quoted and forwarded files use the channel download adapter. `attachments.saveBinary` must be enabled for owner-only binary copies under `fish-soul/files/`. These files have independent retention and require manual cleanup.
- The owner's forwarded images share the normal private batch limits of 20 inline images, 12 MiB inline and 32 stored images. The host can impose tighter limits. Other chats allow up to four forwarded pictures per batch. Guests and groups never get overflow references. If the host would attach a local path to an image, they see a placeholder instead. The host may still store normalized images during admission.

---

### Owner-only chats

Set `core.qq.ownerOnly` to `true` to receive ordinary QQ messages only from `core.masterQqUin` in private chat. This excludes group chats, even messages sent there by the owner. Set `core.bili.ownerOnly` independently to restrict Bilibili direct messages to `core.bili.masterUid`. This takes precedence over mutual follows and guest allowlists. Each option defaults to `false`. With the option enabled and no owner ID configured, that channel accepts no ordinary chats. Group administration and autonomous browsing have separate controls.

## 2. Bilibili (Optional)

Supports private messages, comment replies, and optional browsing/video interactions (inherited from `dsh-fish-soul`).

1. Set `"bili": { "enabled": true, "autoReply": true, "ownerOnly": true, "masterUid": "YOUR_BILI_UID" }` under `core`. The owner UID identifies the sender. Use a separate receiving account for the companion. The verified owner can share context, recall and video analysis with the main DSH conversation even when QQ is off. The backend blocks tool calls for Bilibili messages, retries and video follow-ups.
2. Sign in by QR code via the Soul Web dashboard Bilibili tab. Keep the credentials under the instance's `fish-soul/` directory private.
3. When changing accounts, the previous account stays active until the replacement is verified. The inbox keeps cursors per receiving account. Logging out leaves the owner conversation intact. Check the dashboard for missing sign-in, revoked authorization, renewal failures, network problems and last contact. Review delivery in **运行总览 → 系统通知**.

If the owner adds a message during a multipart reply, sending stops. The companion can use the remaining unsent text when responding to that follow-up in the same conversation and account. This excludes attachments, messages already sent and any part whose delivery is in doubt. Withdrawing the interrupting message before the batch is processed discards that handoff.

When a voice reply is set to go to the owner's QQ and QQ becomes unavailable before sending, the companion can reply in text on Bilibili. An uncertain QQ delivery is never automatically repeated as text.

After a disconnect the inbox reads up to five pages of 20 messages per conversation per poll. It resumes from the last completed page on the next poll. Existing reply eligibility rules still apply.

---

## 3. Douyin (Optional)

The [Douyin adapter](../addons/douyin/) is an optional workspace, based on the `dsh-fish-soul` integrations with `dsh-douyin-bridge` and `douyin-im`. Run `npm ci` at the repository root to install it alongside the core.

The channel switch controls loading. Leave it off to skip the browser, login check, polling, browsing and social tasks. Settings remain available. Saving an enabled configuration retries a failed activation without starting a second gateway.

1. Set `"douyin": { "enabled": true }` under `core`.
2. Follow the login flow inside the Soul Web dashboard Douyin tab.

> Note: Platform web endpoints for Bilibili and Douyin may change upstream. Keep them disabled if you only need Web Hub, Desktop Pet, Room Voice, or QQ.
