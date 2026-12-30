# Desktop Companion & Room Bridge Protocol (v1)

Default listen address: `http://127.0.0.1:17743` (loopback only; remote desktop clients should forward via `ssh -N -L 127.0.0.1:17743:127.0.0.1:17743 <user>@<host>`).

## Credentials

All requests require `Authorization: Bearer <token>`. Desktop clients use `state/desktop-pet.token`. Room voice clients use a separate `state/room-voice.token`. Never send the protected file contents as a bearer token.

- Linux and WSL2 store the token in a regular file with mode `0600`. Trim surrounding whitespace.
- Native Windows stores one line in UTF-8 with the prefix `dpapi:v1:`, standard Base64 payload and a final LF (CRLF is accepted). Decode the payload and call .NET `ProtectedData.Unprotect(bytes, null, DataProtectionScope.CurrentUser)` as the Windows user who initialized this instance. Decode the result as UTF-8 and require exactly 64 lowercase hexadecimal characters representing 32 random bytes. Use that string for the request. Fail closed on a bad file, decryption failure or an invalid string. Keep the token out of command arguments and logs.

## 1. Health & Readiness

| Endpoint | Auth | Response |
| :--- | :--- | :--- |
| `GET /v1/health` | Desktop token | `{ gateway, plugins, addons, owner, desktopTools, audioCoordination, roomVoiceEnabled, companion, stt, tts, asrPort, localTts }` |
| `GET /v1/room/health` | Room token | Same read-only readiness shape without updating desktop activity timestamps |

Check `companion.available` before sharing. The companion object identifies `route` (`siwc` or `api` when ready), `provider`, `model`, optional `reasoningEffort` and `fallback`. When applicable, `fallbackReason` identifies why the primary choice could not be used. Display `code` and `reason` if unavailable. Health checks read local state. The start request performs the final checks.

## 2. Idempotent Chat Requests

| Endpoint | Payload / Behavior |
| :--- | :--- |
| `PUT /v1/requests/{uuid}` | Body: `{"text": "..."}` (≤ 32 KiB UTF-8). Returns `202` (`queued`/`waiting`/`tool`) or `200` (`completed`/`failed`). Re-submitting the same `uuid` + `text` is idempotent; conflicting text returns `409`. |
| `GET /v1/requests/{uuid}` | Polls current status, optional `tool` / `lastTool`, `answer`, and optional [expression](#avatar-expression). |
| `PUT /v1/room/requests/{uuid}` | Room voice turn with `text` and per-utterance `voiceAuth` proof. |
| `GET /v1/room/requests/{uuid}` | Polls room turn status. Add `?supplement=1` to check `canSupplement`. |

A room proof contains `verified: true`, a numeric `score`, a numeric `threshold` and `mode` (`wake`, `barge` or `follow`). The score must meet the threshold and be at most 1. The minimum threshold is 0.50 for wake and barge, 0.40 for follow. A follow-up supplement includes `after` with the parent request UUID and requires an open supplement window. The client must obtain the proof from local verification of the current recording. The bridge binds the admitted request to the active session, binding ID, transcript and proof. Rebinding invalidates pending work and the supplement window even when the session ID stays the same. Completed receipts remain readable.

### Avatar expression

A completed desktop PUT or GET receipt and the matching NDJSON `text` event with `final: true` can include the same optional `expression`, even in text-only mode. Never trigger an action from a draft, tool label or user text. Apply the expression once per request, including when polling after a stream. Audio may start earlier. Follow the actual playback level for lip sync and clear it immediately on pause, cancellation or completion.

```json
{ "emotion": "amused", "intensity": 0.5, "gesture": "shy", "mood": "shy" }
```

* `emotion` retains `cheer`, `amused`, `curious`, `worried`, `sleepy` or `focused`. `gesture` retains `happy`, `shy`, `ears`, `curious`, `sleep` or `thinking`.
* Prefer a recognized `mood` when present. The values are `happy`, `playful`, `warm`, `shy`, `surprised`, `sad`, `angry`, `sleepy` and `focused`. This refinement comes from explicit voice directions. A short, clear greeting or exclamation can still produce a legacy expression without `mood`.
* `intensity` is between 0 and 1 and scales the emotional accent. Listening, thinking, normal speech motion and mouth opening remain independent. Ignore unknown fields and unsupported cues. Resolve actions locally against the client's own model or [parameter profile](../room-station/display/model/README.md#optional-avatar-profile). Never interpret answer text as a parameter list or file path.

Room receipts keep their existing format. The room worker reads explicit voice directions from assistant text and forwards a mood with the caption to the local display.

## 3. Streaming Voice & Transcriptions

| Endpoint | Input | Output |
| :--- | :--- | :--- |
| `POST /v1/voice/transcriptions` | `Content-Type: audio/wav` (16 kHz mono 16-bit PCM, ≤ 30s) | `200 {"text": "..."}` |
| `POST /v1/room/voice/transcriptions` | Same WAV input with room token | `200 {"text": "..."}` |
| `GET /v1/requests/{uuid}/voice/stream` | Optional `?audio=0` for text-only | `application/x-ndjson` events: `status`, `text` (`final` boolean), `audio` (Base64 24 kHz S16LE mono PCM), `done`, `error` |
| `GET /v1/room/requests/{uuid}/voice/stream` | Same NDJSON stream with room token | Same event stream |
| `GET /v1/requests/{uuid}/voice` | Completed desktop request UUID | `200 audio/mpeg` (cached locally up to 30 days / 256 items / 16 MiB) |
| `GET /v1/room/requests/{uuid}/voice` | Completed room request UUID and room token | `200 audio/mpeg` |
| `GET /v1/voice/preview` | None | `200 audio/mpeg` preview clip |

### 3.1 One microphone and one playback destination per turn

The Windows desktop client owns the physical start and end events. Use the desktop token and check `audioCoordination: 1` on `GET /v1/health` for bridge support. `roomVoiceEnabled` indicates that the room bridge has a credential and a local audio coordinator socket. Always respect an explicit busy response even if the room started after this check. The following controls require an active owner binding but no screen share. They work with the desktop's own microphone and speakers. They never return microphone samples or confer room authority.

For each capture **or** playback, generate a fresh 32-character lowercase hex ID. Send only `{"id":"0123456789abcdef0123456789abcdef"}` as `application/json`. Use the same ID for all events of this one operation. Never reuse it for a new operation.

| POST endpoint | When the Windows client calls it |
| --- | --- |
| `/v1/voice/audio/capture` | Before recording with the desktop's microphone. Start only after the claim succeeds. |
| `/v1/voice/audio/play` | Immediately before submitting the first audio to the output device. This includes screen replies, proactive lines, stream audio, previews, replay and audio after a typed message. |
| `/v1/voice/audio/ping` | Once per second from acquisition until actual completion. Keep one claim across all segments, including buffering gaps. |
| `/v1/voice/audio/stop` | After recording stops or the speaker queue finishes playing its last sample. |
| `/v1/voice/audio/cancel` | On interruption, playback failure or local cancellation. Stop the device and discard queued sound first. |

A successful claim returns `{"ok":true,"coordinated":true}`. A missing room listener returns `{"ok":true,"coordinated":false}`. Desktop-only installs can proceed locally. On a dual-device install, show that coordination is unavailable and avoid unattended playback until the listener returns. A lost heartbeat, HTTP failure or change from coordinated to uncoordinated during a claim requires stopping that device. The room worker expires a lease after 2.8 seconds without renewal. Count that interval from when you sent the last acknowledged request, allowing time to stop locally. A busy room, another active device or an expired claim returns HTTP 409. Do not record, play or resubmit that utterance through the other channel.

**Examples**

* Desktop voice without sharing uses `capture → ping… → stop`, then submits the WAV and text to the existing desktop endpoints. When audio arrives it uses a new ID for `play → ping… → stop`. Follow the same pattern when chatting during sharing.
* The NDJSON `done` event, completion of a download, display feedback, and ending a screen share do **not** signal that the speakers are quiet. Keep the playback claim until the actual device drains or is interrupted. The room ignores trailing audio for about 400 ms and clears buffered wake-word context.
* If a user interrupts desktop playback, stop playback and send `cancel` before a new `capture`. During a room turn, the room alone handles interruptions and verifies each utterance. While a screen share is idle, the room can still wake normally.

The older `/v1/voice/ptt/*` endpoints borrow the **room array** only during an active authorized share with shared capture enabled. PTT already claims the microphone, so do not wrap it in `audio/capture`. Speaker output still needs its own `audio/play` claim. Use the updated bridge and room worker together. Old desktop clients without these callbacks can still exchange text and receive audio, but cannot suppress room wake during local capture or playback. An old room worker may reject new claims. Neither screen sharing nor the transport alone provides echo protection.

## 4. Screen / Window Companion (`/v1/companion/*`)

Start with `POST /v1/companion/start` and a JSON body such as `{"minutes":15,"deliveryVersion":2,"displayAck":true,"localObservation":true}`. Valid durations are 0, 15, 30, 60 and 120 minutes. Zero requests an open-ended session subject to the server limit. Use the returned `id` for all subsequent calls and check which features the server accepted.

Start returns the selected visual route and model fields at the top level. Show these fields before sending the first image. An unavailable route returns HTTP 503 with an error code. The start fallback applies only to selecting the initial visual route. Presets, observations and recap keep that route. Manual owner questions also respect the separate server-side retry grant below. If authorization changes, end that session and start again.

| Endpoint | Input and behavior |
| --- | --- |
| `POST /v1/companion/{id}/heartbeat` | Send state, observations, `feedback` or `snoozeMinutes`. Receive proactive lines in `say`. |
| `POST /v1/companion/{id}/observe` | Send `image/jpeg` or JSON with `imageBase64` and optional observations. Each JPEG is capped at 600000 bytes. |
| `POST /v1/companion/{id}/chat` | Send `text`, optional `imageBase64`, `historyImageBase64`, `detail`, `fromPreset`, `inputSource`, `sourceEpoch`, observations or feedback. A historical frame requires a current frame and is used only with negotiated local observation. |
| `POST /v1/companion/{id}/voice` | For voice-enabled v2 sessions, redeem a short-lived `voiceId` and integer `sourceEpoch` for `audio/pcm`. |
| `POST /v1/companion/{id}/stop` | End sharing. Use `remember: false` to discard, `remember: true` to request a summary, or `pending: true` for supported local review. |
| `POST /v1/voice/ptt/{start,ping,stop,cancel}` | Shared microphone lease during screen sharing. Send JSON with only `id`, a 32-character lowercase hex recording ID. |

With `displayAck`, include `feedback` entries such as `{"noteId":"…","action":"shown"}` on heartbeat, chat or stop. Initial actions are `shown`, `suppressed` or `expired`. A shown line may receive one `dismissed` or `replied` reaction.

### Manual questions and presets

For typed or dictated questions send `fromPreset: false` or `inputSource: "manual"` / `"voice"`. For buttons send `fromPreset: true` or `inputSource: "preset"`. The legacy `source` alias works when `inputSource` is absent. A preset marker wins a conflict. Without a marker the bridge recognizes the three original Windows button labels. `detail` only controls how closely to look.

Send the complete question in `text`. A blank message, embedded NUL or more than 4000 UTF-16 code units in a manual question returns HTTP 400 with `invalid_text`. The bridge preserves whitespace and line breaks when admitting the question.

The owner session receives the original manual question through the desktop channel and returns one final reply. In follow mode a matching SIWC owner call can include the authorized frames as untrusted, temporary user context. Recheck the pinned route, model, effort and live grant for every step. By default a retry gets only text including a notice that the screen is unavailable. Only an explicit server-side `share.retryVision` grant in follow mode can attach temporary frames to the existing owner fallback for the exact `share.api` provider and model. The PI adapter must still advertise image input. Frames expire at completion or cancellation and are never added to the attachment store. Separate visual routes first extract relevant facts without tools and provide bounded text to the owner turn. Without a frame the bridge skips extraction. Presets, observations and recaps stay on the tool-free visual route.

The response is `{"answer":"…"}` with optional `emote`, `expression` and `voiceId`. In delivery v2 a voice direction can supply the emote and a more specific [expression](#avatar-expression). An explicit action tag, including `[neutral]`, wins a conflict. Use either the refined expression or the emote for one reaction. Observation and heartbeat retain their existing emote format.

Use only the companion voice endpoint for that ID. A chat POST has no public request UUID. Do not also submit it to the ordinary desktop endpoint or automatically retry on timeout. The server budgets 35 seconds for text, 45 for a frame and 60 for a detailed frame, including queue and tool time.

Keep heartbeats running while waiting. Increment `sourceEpoch` on a source change and send it on heartbeats and chat requests. Closing the request, changing source or owner binding, losing the lease or stopping sharing invalidates pending work and tool approvals. The bridge never resubmits these questions on restart. Operations already performed cannot be undone by cancellation.

See [companion/EVENTS.md](companion/EVENTS.md) for local observation event rules.
