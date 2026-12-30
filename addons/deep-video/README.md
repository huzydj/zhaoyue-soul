# @zhaoyue-soul/addon-deep-video

Optional video understanding addon for **zhaoyue-soul**.

- **Local video contact-sheet analysis** (`@zhaoyue-soul/shared/video`) decodes uploaded MP4/MOV/MKV/WebM/AVI clips (up to 32 MiB, first 120s) into 3×3 storyboard contact sheets using `ffmpeg` (resource-limited with `prlimit` when available on Linux) plus optional audio transcription.
- **Bilibili / YouTube storyboard bridge** (`bridge.js`) uses an optional service compatible with the [video job API](video-service.mjs). Set `ZHAOYUE_VIDEO_SUMMARIZER_URL` to the service URL (default `http://127.0.0.1:8016`).
- The **seven DSH tools** are `video_storyboard`, `video_status`, `video_zoom`, `video_locate`, `video_probe`, `video_omni`, `video_help`.

## Configuration

Merge this block into your private instance JSON, run `npm run init` and check `npm run doctor -- --models` before starting your instance.

```json
{
  "addons": {
    "deep-video": {
      "mode": "auto",
      "maxFrames": 128,
      "maxSheets": 6,
      "longAfterSec": 900
    }
  }
}
```

**Owner QQ links** use the video service's summary in `service` mode. In `direct` mode, a compatible service receives `purpose=fish-deep` and returns raw storyboard material. The default `auto` mode selects direct processing when the owner's background subscription permission is on. Other channels and the foreground owner model retain their own settings. Bilibili video links sent in owner Bilibili DMs retain the digest-only route.

In direct mode, clips up to 900 seconds supply up to four time-selected sheets and 8,000 characters of evidence to the chat. Longer videos can use an isolated `videoWatch` call with up to six sheets and 24,000 characters. Its note is limited to 2,000 characters plus up to two preview sheets. By default, a failed or unavailable watcher returns at most three sheets and 4,000 characters of evidence without trying a paid watcher. Foreground replies and external summary services may incur separate charges.

Direct processing uses the current part's measured duration and timestamped `segments` when available. The formatted sheet index can omit individual lines. If the captions exceed the budget, the bridge keeps lines around up to two requested times, or samples the beginning, middle and end. Older responses can supply a text index or plain transcript.

See the [configuration table](../../docs/BACKGROUND-MODELS.md) and [complete example](../../templates/background.example.json) for all budgets, strategy names and optional API routing. The external service must provide compatible submit, job and PNG storyboard endpoints. No server or account is provisioned by this addon.

The queue records the original session and its binding generation before processing a share. Pending submissions preserve their exact parameters and request key across retries and restarts, and another pending share of the same video in the same scope reuses that submission instead of creating a second job. Restarting can reload a remote job by ID. It does not restore permission to call the personal watcher or request a new paid summary on the owner's behalf. With the watcher disabled, the bridge fetches only the sheets needed for the chat sample.

The queue keeps a private copy of the question and destination while awaiting delivery. A ready result expires after one day. Unbound legacy results cannot be forwarded to a new session. Attachment storage and the external video service have separate retention policies.

Environment variables:

- `ZHAOYUE_FFMPEG_BIN` / `FISH_SOUL_FFMPEG`: Path to `ffmpeg` binary (defaults to `ffmpeg` on `PATH`).
- `ZHAOYUE_VIDEO_SUMMARIZER_URL`: Base URL for the optional storyboard backend (default `http://127.0.0.1:8016`).

The addon and the core media importer use the same decoder in `packages/shared/video.mjs`. Local clips require an FFmpeg build with the `fd` protocol and the `scale` filter's `reset_sar` option. They work without a storyboard server. A missing FFmpeg executable only affects operations that decode video. Text imports and local video dry runs still work.

The plugin's explicit `base` and the core importer's `videoApiBase` each override the environment URL for their respective caller. Omit these overrides to configure both with one environment variable.

## Attribution & License

The storyboard tool contract and bridge design are adapted from [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard) (Copyright 2026 SAOS-3624). See the [upstream notice](https://github.com/SAOS-3624/dsh-video-storyboard/blob/main/NOTICE).

The zhaoyue-soul contributors adapted tool registration and video job handling for this gateway. The local integration adds channel-specific queues, owner checks, background viewing and configurable limits for uploaded clips.

This package, including its tests, and the [shared video decoder](../../packages/shared/video.mjs) are distributed under [Apache-2.0](../../LICENSE-APACHE-2.0). Include the [notices](../../NOTICE) and license when redistributing these components. FFmpeg and the remote video service are supplied separately.
