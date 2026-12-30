# Optional Speech & Local GPU ASR / TTS Guide

`zhaoyue-soul` works out of the box with pure text. When you want voice conversations (on Desktop Pet, Room Station, or QQ), you can choose between **cloud APIs** and **fully local GPU inference**.

> Note: Large model weights and personal voice reference recordings are **never** bundled in this repository.

---

## 1. Cloud STT & TTS Providers (Zero Local GPU Needed)

Use the **Voice** panel or put the settings below under `core.voice` in your private `instance.json`. The panel saves overrides under `voice` in `stateDir/fish-soul-config.json`. Keep keys in the instance's private `.env`. Restart the gateway after changing the JSON or environment.

| Provider | STT | TTS | Notes |
| --- | --- | --- | --- |
| **OpenAI-compatible / SiliconFlow** | `/audio/transcriptions` (SenseVoiceSmall / Whisper) | `/audio/speech` (CosyVoice2 / OpenAI TTS) | Default provider |
| **StepFun (StepAudio-2.5 / 3)** | — | HTTP + WebSocket streaming | Supports `【语气：…】` and `<cot text=…>` expressive control + laughter rewriting |
| **Volcengine (Seed-TTS 2.0)** | — | V1 (AppID + Token) & V3 (API Key) | Supports `seed-tts-2.0-expressive` |
| **MiniMax** | `/v1/speech_to_text` | `/v1/t2a_v2` | Automatic hex audio decoding |
| **Alibaba DashScope** | `qwen3-asr-flash` | — | Automatic `/compatible-mode/v1` path normalization |

---

<a id="local-asr"></a>

## 2. Local Self-Hosted ASR (Paraformer / SenseVoice)

Start an OpenAI-compatible server on the gateway machine that accepts `POST /v1/audio/transcriptions`. Merge this example into `instance.json`, replacing the port and model ID with your server's values.

```json
{
  "core": {
    "voice": {
      "enabled": true,
      "sttProvider": "openai",
      "sttBaseURL": "http://127.0.0.1:8027/v1",
      "sttModel": "paraformer"
    }
  }
}
```

Select `openai` explicitly. Automatic selection can route names starting with `paraformer` or `sensevoice` to the DashScope adapter. Set a nonempty `ZHAOYUE_STT_API_KEY` in `.env` even for a local server. If it needs no authentication, use a placeholder it accepts, such as `ZHAOYUE_STT_API_KEY=local`. The gateway sends this value as a bearer token.

Room recordings and push-to-talk using the room microphone default to HTTP on `127.0.0.1` or `localhost`, ports 1024–65535. To narrow that range, use a list such as `ZHAOYUE_LOCAL_ASR_PORTS=8026,8027` and include `/v1` in the URL. Enabling `core.voice.roomAllowRemoteStt` or `ZHAOYUE_ROOM_STT_ALLOW_REMOTE=1` permits the configured LAN or cloud service to receive those recordings. Desktop microphone audio and QQ voice messages use the selected STT provider independently. Transcripts and reply text may reach the configured chat and speech providers even with local ASR.

---

## 3. Local Self-Hosted TTS (Qwen3-TTS / `qwentts.cpp`)

The [Qwen TTS adapter](../packages/soul-core/lib/voice-providers/qwentts.js) supports `/v1/audio/speech` (streaming PCM and WAV) and optional registration via `/v1/audio/voices`.

1. Start your local `qwentts.cpp` / Qwen3-TTS server (default `http://127.0.0.1:17744/v1`).
2. Use voices already registered on that server, or set `ZHAOYUE_LOCAL_TTS_DIR` to an absolute private directory containing the reference WAVs and a `voices.json` file like this one. If the service reports an unknown voice, the gateway may send the matching recording and transcript to the configured TTS server to register it and retry. Only use a trusted endpoint.
   ```json
   {
     "voices": {
       "default": { "file": "ref_default.wav", "ref_text": "Transcript of your default voice sample." },
       "playful": { "file": "ref_playful.wav", "ref_text": "Transcript of your playful voice sample." }
     }
   }
   ```
3. Merge the following fields into the same `core.voice` object as your STT settings. Use your server's model and voice IDs.
   ```json
   {
     "enabled": true,
     "ttsProvider": "qwentts",
     "ttsBaseURL": "http://127.0.0.1:17744/v1",
     "ttsModel": "qwen3-tts-0.6b-base-q8",
     "ttsVoice": "default"
   }
   ```
4. The default voice IDs are `default` and `playful`. A cue such as `【语气：俏皮】` selects the latter. Set `ZHAOYUE_LOCAL_TTS_VOICE` and `ZHAOYUE_LOCAL_TTS_PLAYFUL_VOICE` to change them. An explicit `ttsVoice` overrides the normal default. For one voice, set `ttsVoice` and `ZHAOYUE_LOCAL_TTS_PLAYFUL_VOICE` to that ID. Check the panel for inherited speech or embedding keys before testing a new endpoint.
5. Install `ffmpeg` on `PATH` or set `ZHAOYUE_FFMPEG_BIN` for audio conversion. For a [room instance](../modules/room-station/README.md#voice), configure both STT and TTS before running `npm run doctor`. Use the panel's voice preview to verify actual synthesis.
