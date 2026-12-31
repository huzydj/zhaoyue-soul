# Prompt KV-Cache Prefix Stability Guide

For the same provider and model, an identical prompt prefix allows a provider to reuse cached computations. The hit rate also depends on the provider and its retention policy.

`zhaoyue-soul` enforces a strict prefix discipline across `packages/soul-core` and `packages/owner-compaction`. Follow these rules whenever modifying prompts, tools, or plugins:

---

## Desktop sharing and SIWC

Full SIWC requests from verified owner channels use the same session cache key even when explicit breakpoints are off. The key cannot guarantee a cache hit. Measure provider reads and WebSocket continuation separately. A previous temporary frame or observation can invalidate continuation (`prefix-changed`). Let it expire. Do not retain an old screen in history to make the prefix match. With no visual input or clues, skip the temporary block.

## The 4 Golden Rules

1. **Never inject volatile data into the system prompt**:
   - Current timestamps, ticking hardware temperatures, live sensor numbers, mood counters, or per-turn RAG snippets must **never** be interpolated into static `systemPrompt` sections.
   - Put volatile per-turn context into trailing `user` turn context (`prompt-context.js` / `systemPrompt.context`) or on-demand tools.

2. **Keep the tool declaration list fixed within a permission tier**:
   - Do **not** conditionally add or remove tools based on time of day, chat topic, or whether a background task happens to be running.
   - Keep the same ordered function names, descriptions and argument schemas for the five owner entries. Put the source and permissions in the dynamic context. Bilibili receives the shared function catalog on supported routes and cannot execute any tools. Enforce this in the backend for every retry or derived turn. Guest, group and background policies remain separate.

3. **Keep the event log append-only and the visible prefix stable**
   - Keep ordinary turns unchanged when the owner switches channels. Use [the shared request adapter](../packages/soul-core/lib/loop-request.js) to select a route before preparation, project admitted history at stream time, then add temporary desktop evidence. Compute cache breakpoints against that final view.
   - For a discarded draft or a partially delivered QQ reply, replace only the affected visible nodes. Preserve the original events and tool results. Carry over unattempted text for one turn and exclude it from summaries. During an ongoing send, another entry sees only the confirmed paragraphs. This view lasts for one request and does not alter the stored thread. A corrected prefix may require a full request before incremental reuse resumes.
   - `packages/owner-compaction` normally waits for an idle period before summarizing complete exchanges. Higher usage shortens that wait. A new message cancels idle work. Before dispatch, the prepared model's window and the [owner's configured budget](INSTANCE.md#主人会话压缩) can trigger immediate compaction. Recheck a custom ceiling after attaching temporary evidence. Keep these limits out of provider settings, request headers and prompts.

4. **Avoid unstable JSON key ordering or random IDs in static sections**:
   - When rendering persona cards, worldbook entries, or quirk packs into stable prompt blocks, sort keys deterministically and only rewrite when the underlying content actually changes.

---

## Local owner inputs

The [Sol adapter](../packages/soul-core/lib/sol-cache.js) checks the physical QQ address only for QQ private messages. A verified desktop or room input has its own request ID and can reuse a stable prefix in a Web-only installation with no QQ account. Changing the input source ends a run of consecutive questions from the same source. Reuse still depends on the provider, exact text and history projection.

The [subscription adapter](../packages/soul-core/lib/siwc-cache.js) leaves explicit breakpoints off by default. A stable tool catalog also helps providers that use native caching.

## Automated Verification

Run the built-in prompt stability regression test after any prompt or tool change:

```bash
node packages/soul-core/test/prompt-stability.mjs
node packages/soul-core/test/sol-cache.mjs
node packages/soul-core/test/siwc-cache.mjs
node packages/soul-core/test/siwc-routing.mjs
```
