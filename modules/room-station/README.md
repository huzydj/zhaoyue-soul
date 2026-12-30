# Room station

`display/run.py` runs the [local display](display/model/README.md) with a PNG avatar, Live2D or a photo frame. `voice/assistant.py` runs wake detection, voice verification and playback. The display can run on its own. Voice uses the [desktop bridge](../desktop-companion/README.md) for transcription, chat and reply audio. The display receives captions and mouth updates from the voice process through its own loopback HTTP endpoint.

## Configuration

Point `ZHAOYUE_CONFIG` at the same private JSON used to initialize the DSH instance. Use an absolute path when launching processes from different directories. The Python programs read the JSON directly. Export any environment overrides in their own launch environment. Changes take effect at startup.

```sh
export ZHAOYUE_CONFIG="$HOME/.config/zhaoyue/instance.json"
```

[config.example.json](config.example.json) shows both services. For voice only, copy `bridge` and `room.voice` and omit `room.display` entirely. The offline check verifies each configured service. Its relative paths assume a copy in this directory. If `ZHAOYUE_CONFIG` is unset, the Python scripts look for `modules/room-station/config.json`. Relative paths in JSON are resolved against the file's directory. Use the following keys to reuse existing local files without copying them into the repository.

| Key | Meaning |
| --- | --- |
| `stateDir` | The DSH state directory, overridden by `DSH_HOME`. With an explicit JSON file, defaults to `state` beside it. |
| `bridge.enabled` | Set to `true` for the Node instance to load the bridge. |
| `bridge.host`, `bridge.port` | Default `127.0.0.1:17743`. Only IPv4 loopback and `localhost` are accepted. `ZHAOYUE_BRIDGE_HOST` and `ZHAOYUE_BRIDGE_PORT` override the file. |
| `room.voice.captureDevice`, `playbackDevice` | ALSA names, each defaulting to `default`. Override with `ROOM_MIC` or `ROOM_SPEAKER`. |
| `room.voice.arrayDevice`, `arrayChannel` | Use the same AEC array for capture and playback to enable barge-in. Defaults are `plughw:CARD=Array,DEV=0` and `mix`. Choose `left` for the left beam. |
| `room.voice.modelsDir`, `keywordsFile` | Existing wake model directory and UTF-8 sherpa-onnx keyword file. Explicit `ZHAOYUE_WAKE_KEYWORDS` takes priority. |
| `room.voice.ffmpegPath` | FFmpeg executable for MP3 fallback. With `npm run room:voice`, `ZHAOYUE_FFMPEG_BIN` wins, followed by this path relative to the instance JSON. The launcher then checks the legacy `FISH_SOUL_FFMPEG`, `FFMPEG_PATH` and `ffmpeg` on PATH in that order. Invoking Python directly uses `ZHAOYUE_FFMPEG_BIN`, `FFMPEG_PATH`, then the JSON setting. |
| `room.voice.speakerVerification` | See the verification settings below. |
| `room.voice.brain2b` | Optional `enabled` and `socketPath` for an existing local intent service. The service can filter backchannels, detect farewells and wait for unfinished sentences. |
| `room.voice.waitForSupplement` | Enable shared array capture during reply preparation and borrowing the array for desktop PTT. Requires array barge-in. |
| `room.voice.warmEmbedding` | Enable the array-mode warmup check for a local BGE service or Ollama on loopback. Disabled by default. |
| `room.display.modelPath`, `backgroundPath` | A local `.sprite.json` or `.model3.json` file and an optional WebP background. Only Live2D needs `cubismCore` and `cubismAdapter`. |
| `room.display.frameOnly` | Set to `true` to show exported favorites without loading an avatar. The owner also needs to enable the frame in the album. |
| `room.display.assistantName`, `workstationLabel` | Names shown on the dashboard and in subtitles. Foreground voice replies also use `assistantName`, falling back to “伙伴”. Wake phrases come from the keyword file. |
| `room.display.avatarProfile` | Optional path to a [private JSON profile](display/model/README.md#optional-avatar-profile) that maps speaking moods and listening states to model parameters. |
| `room.display.defaultPreset`, `subtitles`, `port` | Choose `natural`, `lively` or `calm`, a boolean for subtitles and a local port. Port 0 selects a free port. |

## Display

Use Python 3.11 or newer and a WebGL browser. The repository includes PixiJS. [Install Cubism Core, the pixi-live2d-display 0.4.0 adapter and your model](display/model/README.md) before starting the display. The command below runs from the repository root.

```sh
python3 modules/room-station/display/run.py
```

With an explicit instance, use `npm run room:display` and `npm run room:voice` from the repository root. Both resolve `room.python` and use `stateDir/room-run` for display discovery, kiosk settings and the PTT socket. To target an existing X session, set `room.display.xDisplay`, `xAuthority` and `kioskPosition` (for example `0,0` or `auto-hdmi`). The latter queries the active HDMI output with xrandr. Use `npm run room:display -- --no-open` for a URL without a browser. Without an explicit instance, the standalone Python clients use the legacy XDG runtime location. The workstation telemetry receiver is optional and only runs in kiosk mode with `ZHAOYUE_WORKSTATION_LISTEN`, `ZHAOYUE_WORKSTATION_SOURCE` and `ZHAOYUE_WORKSTATION_TOKEN_FILE` set.

The display accepts local `POST /command` requests with an action and value. It sends presentation state and live dialogue to the browser over `GET /events`. The local control API assumes a trusted user account on the host. Keep it off public networks.

Kiosk preferences live in `presentation.json` under the configured instance’s `stateDir/room-run`. When migrating a standalone display, close the kiosk first. To keep its previous settings, copy `${XDG_CONFIG_HOME:-$HOME/.config}/zhaoyue-lite/presentation.json` only if the destination is missing. Configure the machine title separately with `room.display.workstationLabel`.

## Voice

On Linux, install ALSA tools (`arecord`, `aplay`) and FFmpeg. Use Python 3.11 or newer with the [voice dependencies](requirements.txt). Run the Python commands below in that environment and point `room.python` at its interpreter. Provide the following files in `modelsDir`, which defaults to `voice/wake-models`.

* A `sherpa-onnx-kws-*` subdirectory with `tokens.txt` and matching chunk-8 encoder, decoder and joiner ONNX files. The encoder and joiner use int8.
* `silero_vad.onnx` for voice activity detection and `speaker.onnx` for the default CPU speaker backend.
* A keyword file with one pinyin token sequence and `@display_name` per line. See [the example](voice/keywords.example.txt). Omit comment lines because sherpa-onnx interprets `#` as a threshold marker. If the path is omitted, an explicitly configured model directory's `keywords.txt` is tried first, then the local keyword files and example.

Enable the [bridge](../desktop-companion/README.md#enable-the-bridge) and configure [transcription and synthesis](../../docs/LOCAL-SPEECH.md) in `core.voice`. Room recordings stay on loopback unless you explicitly allow remote transcription. The configured chat and synthesis providers can receive the transcript and reply text.

For first use, set `room.voice.speakerVerification.backend` to `campplus`. Use a separate `templateFile` for each instance. From the repository root, run the following commands with the same `ZHAOYUE_CONFIG`. Initialization provisions a distinct `room-voice.token` file under the instance state directory (mode `0600`, at least 32 characters).

```sh
npm run init
# In an interactive terminal, speak three sentences of 4–8 seconds each.
python3 modules/room-station/voice/assistant.py enroll
npm run doctor
# Start the gateway, bind the primary Web session and leave it running.
npm start
# In another terminal with the same configuration
npm run room:voice
```

If the CPU template already exists, skip enrollment. To replace it deliberately, use `python3 modules/room-station/voice/assistant.py enroll --refresh` with the microphone free. The worker replaces the primary template after all three recordings succeed.

During array barge-in, playback can reach the transcription channel before the user starts speaking. The room worker uses the conference channel to bound that prefix. For short overlaps it looks for aligned speech on both channels and trims only contiguous, digitally silent conference blocks. If the two channels disagree it keeps the normal onset margin. This timing check has no bearing on the voiceprint threshold. Verify the result with your microphone, a quiet first syllable and a reply already playing.

The `serve` process coordinates [desktop recording and playback](../desktop-companion/PROTOCOL.md#31-one-microphone-and-one-playback-destination-per-turn) even on a single microphone without array barge-in. It ignores wake input during desktop audio and drops playback tails. Once room wake is accepted, the room retains its turn through verification, playback, interruptions and the follow-up window. A screen share alone leaves room wake available. A Windows client must report its actual device events for this to work. Only shared-array PTT can borrow room samples, and only while sharing.

Every utterance sent to chat requires voice verification. The default CPU template is `~/.local/share/zhaoyue-room/owner.npy`. The [optional ERes2NetV2 service](#optional-eres2netv2-enrollment) uses a different template, defaulting to `~/.local/share/zhaoyue-room/eres2netv2/owner.npy`. The two formats are incompatible. `ROOM_SV_SOCKET` and `ROOM_BRAIN2B_SOCKET` override their respective Unix socket paths.

The same verification section accepts `matchThreshold` (default 0.65, minimum 0.50), `followThreshold` (defaults to the first threshold, minimum 0.40), `followSeconds` (5–30), `minWakeSec` (0.50–3.0) and `minFollowSec` (0.40–3.0). Calibrate thresholds for each microphone. CLI options on `serve` override these settings.

With an initialized instance, `npm run doctor` uses the same Python environment as the room launchers. It opens the local wake and VAD models, checks the voiceprint format, and verifies the files referenced by the configured display. It leaves the microphone, speaker and display unopened. Socket presence alone does not establish that a running service can respond.

### Optional local recording and review

The worker requires an existing primary voiceprint even for a trial. Use the same Python environment, speaker backend and instance configuration as the worker. Trials are off by default. With everyone's agreement, run `python3 capture_trial.py start` from `modules/room-station/voice` and restart the voice worker. Confirm that it reports local recording mode before speaking. For up to 48 hours it records local events and suspends normal room conversation. Use `python3 capture_trial.py status` to see the folder and deadline. Use `python3 capture_trial.py stop` to end early. Normal verification resumes on the next turn.

The running worker creates `review.html` when it notices the trial has ended. To rebuild it or label individual segments, use the completed trial's own directory.

```sh
trial=/path/to/trial-directory
python3 review_capture.py "$trial"
python3 label_segments.py "$trial"
```

Open `review.html` beside the event folders to check whole recordings. For enrollment, open `labels-v2/index.html`, listen, adjust boundaries and label every segment. When available, `quick.html` starts with priority segments. Export JSON there and import it into the full page before finishing. Export the complete v2 JSON to save your work. The whole-recording review file cannot substitute for segment labels.

The pages work offline. The segment pages contain audio, including the optional `--portable` version with embedded WAVs. Keep all recordings, generated pages, browser data and exports private and outside the source tree.

### Optional ERes2NetV2 enrollment

1. For a first installation, finish the [local trial](#optional-local-recording-and-review) with `campplus` before changing backends. Save the trial directory and the complete v2 export. Include at least one complete detected speech segment labeled **本人** lasting at least 0.80 seconds after trimming. Keep selected segments within the service's 30-second limit.
2. Stop the voice worker. Under `room.voice.speakerVerification`, set `backend` to `eres2netv2`, choose a new `templateFile` in a dedicated private directory and set a unique Unix `socketPath`. Point `modelDir` at the directory containing `pretrained_eres2netv2w24s4ep4.ckpt`. Back up existing ERes2NetV2 templates before rebuilding. The next step writes the primary template and slots 1 and 2.
3. In a separate terminal with the same `ZHAOYUE_CONFIG`, use an environment with NumPy, PyTorch, torchaudio and FunASR. From `modules/room-station/voice`, run `python3 sv_server.py` (CUDA by default) and leave it running. Wait for the ready message. The server refuses to take over a live socket.
4. In the voice worker's Python environment, from the same directory, substitute the saved paths and run

```sh
trial=/path/to/trial-directory
labels=/path/to/export.json
python3 enroll_v2.py build-base --trial-dir "$trial" --labels "$labels"
python3 enroll_v2.py status
```

Check for an online service and a `main` template. From the repository root run `npm run doctor`, then `npm run room:voice` with the gateway running. For older trials, omitting `--labels` reads `labels-v2/labels-owner-v2-doubletalk.json` inside the trial directory.

`python3 enroll_v2.py record` only adds or replaces slots 3 and 4. Run it from the voice directory with the microphone free. It leaves user services alone by default. The optional `--pause-service UNIT.service` pauses the named user service for recording and attempts to restart it afterwards.

## Offline tests

```sh
node --test modules/room-station/display/test_performance.mjs
python3 -B -m unittest discover -s modules/room-station/display
python3 -B -m unittest discover -s modules/room-station/voice
```

Use the example wake terms for these tests. The full voice suite requires the Python voice dependencies. Some replay cases skip when optional model or audio fixtures are absent. Tests use ephemeral loopback and Unix sockets. `voice/test_config.py` requires only the Python standard library.

### Optional audio replay

Use an isolated source copy with the wake, speaker and VAD models described above, `mpv` for decoding, and synthetic speech. The scripts never need an enrolled owner voice. Keep the test audio and model files outside the published source tree.

- Put four different phrases from one synthetic speaker in `modules/room-station/voice-comparison/a.mp3` through `d.mp3`. Use a complete sentence for `d.mp3`.
- In `voice/wake-fixtures/` under this module, supply `zhaoyue-wake-sample-0.mp3` with a short or repeated name, `zhaoyue-wake-sample-1.mp3` with the configured greeting, and `zhaoyue-wake-sample-2.mp3` with unrelated speech. Check that the first two samples can trigger your keyword model on their own and immediately before the test sentence.
- Retain the public `test_wavs` from the wake model package, including `zh_2.wav`. These serve as other speakers and unrelated speech.

Run from the repository root. The assistant replay defaults to local simulated devices and responses.

```sh
cd modules/room-station/voice
export ZHAOYUE_WAKE_KEYWORDS="$PWD/keywords.example.txt"
python3 -B -m unittest discover
python3 -B test_wake.py
python3 -B test_barge_in.py
python3 -B test_assistant.py
```

### Optional host telemetry

Use `room.voice.embeddingSocket` for the local BGE socket. In `room.display`, set `raplSnapshot` to a local package-power file, `upsDevice` to a local NUT device name and `upsBridgeFile` to an optional freshness marker. Without an explicit device, the renderer does not call upsc.

With the npm launcher, `room.display.workstation` accepts `enabled`, `listen` (private IPv4 and port), `source` (a specific private IPv4) and an optional `tokenFile`. Prefer a service manager credential exposed through `ZHAOYUE_WORKSTATION_TOKEN_FILE`. Keep the receiver disabled on shared networks and until the previous receiver has stopped. This optional listener only runs in kiosk mode.
