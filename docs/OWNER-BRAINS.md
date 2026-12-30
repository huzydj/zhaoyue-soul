# Owner Brain Routing (Standard API / ChatGPT SIWC / Antigravity ACP)

One instance has one owner conversation. The Web UI, owner QQ, owner Bilibili DMs, desktop pet and speaker-verified room voice use the same DSH session. Each turn carries its own source and permissions. Guest, group and [background model settings](BACKGROUND-MODELS.md) are independent.

In the model panel, **配置与回退顺序** shows each entry’s current plan. For SIWC and eligible ACP turns, the normal sequence is the selected backend, an optional `ownerBrain.fallbackApi`, then the session API. The router skips duplicates and only retries eligible failures before output or actions. Paid providers may receive history and recalled context when selected. See [notifications](NOTIFICATIONS.md) for delivery and recovery.

Use **刷新记录** to see the last actual inference for each of the five owner channels. Screen vision, screen recaps, session compaction and video follow-ups have their own entries. Each entry lists the requested model and effort when available, the fallback tier and reason, the start time, and the result. A successful inference does not confirm delivery. Preflight checks do not count. Pending requests are kept in memory. The latest completed attempt per source survives restart in the local `models.latestCalls` record, without prompts, frames, response text, session IDs or raw errors.

The subscription health line combines all sources and names the source of its latest observation when known. A Sol success for a background task can follow an Astra Web turn while the Web entry still shows Astra. For task-level results, open **功能模型 → 后台任务分流**.

---

The public starter configuration explicitly selects `api`. For installations without an explicit `ownerBrain.route`, the host default is `siwc`. Other settings such as `desktopEffort` or `fallbackApi` do not change that default. An invalid route name resolves to `api`.

## 1. Standard API

Works with any OpenAI-compatible, DeepSeek, or Anthropic provider configured under `llm-pi-ai` in `state/profiles/web/cordis.patch.yml`:

```json
{
  "ownerBrain": {
    "route": "api"
  }
}
```

In the instance file, put this setting under `core`. In the panel settings file use it at the top level.

---

## 2. Official ChatGPT Sign-In-With-ChatGPT (`SIWC`)

`packages/soul-core/vendor/siwc` adapts [Fanch-hui/dsh-plugin-chatgpt-siwc](https://github.com/Fanch-hui/dsh-plugin-chatgpt-siwc) (MIT) for personal **Sign In With ChatGPT** authentication. The owner route only authorizes verified turns. An independent, default-off `core.ownerBrain.backgroundSiwc` setting permits eligible personal jobs such as autonomous browsing. Groups, guest messages, imports and third-party replies cannot use either grant. See the [background policy](BACKGROUND-MODELS.md).

### Enabling SIWC

1. Set `siwc` to `true` in the instance JSON and run `npm run init`. Configure a regular API for the owner session. The router may inherit a model from an explicit `openai` session selection, host default or first fallback. With another provider, select a dedicated subscription model in the panel after enabling SIWC. A matching model name on another provider never selects SIWC by itself.
2. Restart `zhaoyue-soul`, open the Soul Web dashboard, and complete the official Sign In With ChatGPT login flow. On the gateway computer you can open the browser directly. A remote browser can use the manual loopback tunnel shown in the panel. For optional automatic forwarding to a Windows workstation, configure key-based SSH and a trusted host key first, then set `FISH_SIWC_FORWARD_HOST=user@workstation` in the gateway environment. The panel only shows that option when a target is configured.
3. Select `"ownerBrain": { "route": "siwc" }` in the dashboard.
4. Review the fallback model before use. Subscription failures may trigger a paid API request when credentials are configured. Sign-in and API credentials are separate.
5. Check the subscription panel for the last successful inference, when a failure was first observed, the first fallback request and recovery. These are local observations. An idle gateway cannot reconstruct the exact time a remote grant expired.

The subscription model and reasoning level are instance preferences. Pausing or disconnecting keeps this choice while clearing the authorization confirmation. Enabling again requires a fresh confirmation. If the current subscription catalog lacks the saved combination, the panel shows the mismatch. The regular API fallback rules still apply. Select the follow option and save to clear the dedicated choice.

With QQ enabled and an owner configured, the gateway sends private alerts for subscription failures, actual API fallback and successful inference after an incident. The gateway checks for missing authorization on startup and deduplicates alerts. While QQ is offline it keeps the latest pending update and rechecks the recipient on reconnect. Explicitly rejected sends get up to three retries. Unknown delivery outcomes are not retried. An unavailable model selection is marked recovered only after inference succeeds on the affected channel. Manually pausing or disconnecting the subscription suppresses alerts. Extensions can still listen for quota events with `gateway.registerNoticeHook('siwc-limit', handler)`.

Automatic compaction can use SIWC for a verified owner turn or an eligible idle checkpoint. The compactor validates the same model selection and turn or session evidence at request time. A previous subscription response in the history cannot grant access. Run `npm run doctor -- --models` to preview configured routes offline. Check the live model panel for the saved subscription preference, catalog and most recent requests.

---

## 3. Official Antigravity ACP (`agy acp`)

`packages/soul-core/lib/owner-acp.js` and `lib/acp-dsh-adapter.js` integrate with the local **Antigravity CLI** (`agy acp`) over its official Agent Client Protocol interface:

- **Isolated DSH Adapter**: `acp-dsh-adapter.js` wraps DSH's `agent.step` boundary cleanly with zero monkey-patching of DSH core files.
- **Automatic fallback** applies to eligible failures before output or tool execution.
- **Bilibili owner DMs** go directly to the session API when the configured backend is ACP. They keep access to the conversation and automatic recall. Tool execution stays disabled through retries and video follow-ups. An independently verified Web, QQ, desktop or room turn can continue that discussion.
- **ACP history** can include up to 12 recent owner chat messages from the preceding 24 hours, including discussion from the configured Bilibili owner DM. Review the selected provider before enabling it.

### Enabling ACP

1. Ensure the official `agy` CLI is installed and signed in on the host machine (`which agy`).
2. Set `AGY_BIN` to the absolute executable path if it is outside `~/.local/bin/agy`. The local ACP adapter requires Linux, setpriv and an existing Antigravity CLI state directory.
3. Select `"ownerBrain": { "route": "acp" }` in `state/fish-soul-config.json` (or the Web dashboard).

## 4. Desktop sharing

The [screen model](INSTANCE.md#桌宠屏幕共享) is chosen separately at share start. The screen API needs explicit approval. An interactive question during sharing goes to the owner conversation with the approved visual context. Passive observations do not initiate owner turns. ACP cannot receive screen frames through the sharing route.
