# Desktop companion and room bridge

This DSH plugin serves desktop chat, screen sharing, voice and verified room requests over loopback HTTP. Live replies use NDJSON. The [protocol](PROTOCOL.md) describes the endpoints for a separate desktop client. The room Python client lives in [room-station](../room-station/README.md).

The separate Windows client, `zhaoyue-desktop-pet`, includes the Crescent Cat avatar. Both the Windows Lite download and a build from source can connect to Soul. Follow the client's `docs/CONNECTION.md` and launch `Zhaoyue.exe` without preview flags. The [Windows guide](../../docs/WINDOWS-TEST.md#desktop-test) covers isolated checks with a native Windows or WSL2 gateway.

## Enable the bridge

Set `bridge.enabled` to `true` in the private JSON named by `ZHAOYUE_CONFIG`, then initialize that instance and start it with the repository's normal commands. The instance script writes the plugin settings into the DSH profile. Keep the desktop and room credentials separate.

```json
{
  "stateDir": "./state",
  "bridge": { "enabled": true, "host": "127.0.0.1", "port": 17743 }
}
```

* Paths in the instance JSON are relative to that file. `DSH_HOME` overrides `stateDir`. The bridge keeps its receipts and replay cache in `desktop-pet.sqlite` there.
* The bridge requires a regular `desktop-pet.token` file. The room endpoints also require a distinct `room-voice.token` with the same protections. A missing, invalid or reused room credential leaves the room endpoints disabled.
* Linux and WSL2 require mode `0600` and at least 32 characters. Use the Linux filesystem. Native Windows requires the built-in Windows PowerShell and [DPAPI CurrentUser](PROTOCOL.md#credentials). Initialize and run the gateway and local desktop client under the same Windows user. Keep the instance directory private. Only give the desktop client the path to `desktop-pet.token`.
* Initialization preserves existing credentials, including invalid files, even with `--force`. If switching systems or rotating a credential, stop the gateway and clients, back up the instance privately, move the affected file out of the instance, then run `npm run init -- --with-bridge` and `npm run doctor`. Update the corresponding client before restarting. Windows refuses plaintext files. Linux refuses DPAPI files.
* `ZHAOYUE_BRIDGE_HOST` and `ZHAOYUE_BRIDGE_PORT` override the profile. Both `localhost` and `127.0.0.1` bind IPv4 loopback. Forward the port over SSH for a remote client. Keep credentials out of client logs.
* The gateway must have an active owner session and desktop access enabled for desktop turns. Room turns use their own admission and voice proof. Check `GET /v1/health` or `GET /v1/room/health` with the corresponding token. A reachable bridge alone does not establish model, tool or voice readiness.
* Open Terminal host IDs come from `desktopPet.trustedHosts` or `FISH_DESKTOP_TERMINAL_HOSTS`. Leave the list empty to disable these tools. Choose a [screen sharing model](../../docs/INSTANCE.md#桌宠屏幕共享) in the model panel. The default follows the owner route. ChatGPT requires a connected subscription with an image-capable selection. A regular visual API requires its own explicit grant and has no terminal access. A chat fallback does not grant screen access.
* Room recordings and push-to-talk using the room microphone default to [local OpenAI-compatible ASR](../../docs/LOCAL-SPEECH.md#local-asr). In `core.voice`, set `enabled` to `true`, `sttProvider` to `openai`, `sttBaseURL` to your server (for example `http://127.0.0.1:8027/v1`) and `sttModel` to its model ID. Set a nonempty `ZHAOYUE_STT_API_KEY` in the private `.env`, using a placeholder your server accepts if it requires no authentication.
* To restrict local ASR, set `ZHAOYUE_LOCAL_ASR_PORTS` to comma-separated ports in 1024–65535 and include `/v1` in the URL. The bridge uses numeric loopback for accepted local targets and rejects redirects. Enabling `core.voice.roomAllowRemoteStt` or `ZHAOYUE_ROOM_STT_ALLOW_REMOTE=1` allows a configured LAN or cloud provider to receive room recordings. Desktop microphone recordings use the configured STT provider independently. `ZHAOYUE_LOCAL_TTS_PORTS` controls TTS health classification and defaults to `17744`.
* `ZHAOYUE_VOICE_PREVIEW_TEXT` sets the preview utterance. Reply replay is cached locally.
* To prevent the room waking on desktop speech, implement [capture and speaker events](PROTOCOL.md#31-one-microphone-and-one-playback-destination-per-turn) in the desktop client. A screen share no longer suppresses room wake while idle. Run the bridge and room voice worker as the same user. They coordinate over `stateDir/room-run/zhaoyue-ptt.sock` with an explicit instance or `${XDG_RUNTIME_DIR}/zhaoyue-ptt.sock` (default `/run/user/<uid>`) otherwise.

## Screen sharing and chat history

[Manual questions](PROTOCOL.md#manual-questions-and-presets) during sharing, including dictation, use the same bound owner session, persona, memory, conversation history and tool checks as ordinary desktop chat. The question and final reply count as one normal exchange even if the user discards the optional screen recap.

Build the Windows client from current source to use the same optional MiniCPM-V 4.7 1B component in Lite and Soul modes. Install and test it once on Windows, then enable it separately in each mode you use. The published `v1.0.0-alpha.2` Windows download offers this component only in Lite mode. Soul requires an authorized [screen sharing model](../../docs/INSTANCE.md#桌宠屏幕共享) to start sharing. Manual questions work without the local component.

During a Soul share the client can send [local observations](companion/EVENTS.md#本地选帧) as text, including highlights, a 30-minute summary and details from the latest two minutes. The bridge uses them as temporary clues for the current view. A privacy pause clears those live clues. Earlier text can still contribute to the optional recap. Manual questions and automatic observations can send selected images to the authorized model. Lite's permissions, chat history and memory stay separate.

In follow mode, manual owner questions can include frames for the matching SIWC model. By default a chat retry gets only text. To allow frames on a retry to one specific image-capable chat API, [authorize that API separately](../../docs/INSTANCE.md#桌宠屏幕共享). Explicit visual routes still extract text separately without tools. The bridge keeps frames and unconfirmed visual notes out of chat history and receipts. Presets and background observations stay separate from owner chat.

The bridge selects a visual route when the share starts. A routing or authorization change requires a new share. Ending a share releases room push-to-talk and cancels unfinished questions, observation and speech. The optional recap can use completed exchanges and eligible observations. Current clients can review a pending local recap after a disconnect.

## Offline verification

From the repository root, use the declared Node runtime and an isolated `HOME` and `DSH_HOME`. Set `ZHAOYUE_FFMPEG_BIN` to a local FFmpeg executable if it is outside `PATH`.

```sh
node --test modules/desktop-companion/test*.mjs modules/desktop-companion/companion/test*.mjs
```

Bridge tests use temporary loopback and Unix sockets and mock provider responses.
