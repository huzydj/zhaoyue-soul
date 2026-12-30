# Local display assets

The room display supports three modes. Keep artwork, models and local settings in the instance directory. None are required for voice alone.

## PNG avatar

Point `room.display.modelPath` to a UTF-8 file ending in `.sprite.json`, for example `"modelPath": "model/pet.sprite.json"`. Paths are relative to the instance JSON. A single transparent PNG and this manifest are enough.

```json
{"version": 1, "idle": "idle.png"}
```

The display runs this mode in the browser's Canvas API. No Cubism Core, Web Framework or adapter is loaded. It uses gentle motion and whole images, so a Live2D rig cannot be imported as a PNG manifest. Compatible Windows desktop clients accept the same manifest and PNGs. Keep each pose on the same canvas, preferably a tall portrait with padding above the head.

```json
{
  "version": 1,
  "idle": "idle.png",
  "talk": "open.png",
  "blink": "eyes-closed.png",
  "talkBlink": "open-eyes-closed.png",
  "listening": "listen.png",
  "thinking": "think.png",
  "retry": "listen.png",
  "moods": {
    "happy": { "idle": "smile.png", "talk": "smile-open.png" }
  }
}
```

Omit any frames you do not have. Mouth changes follow playback level, including silence. A mood can override the four face frames for a reply. Supported moods are `happy`, `playful`, `warm`, `shy`, `surprised`, `sad`, `angry`, `sleepy` and `focused`.

Use ordinary PNG files in the same directory without links, URL syntax or subdirectories. Match the filename case exactly. Avoid names that differ only in case. Each name must fit within 128 UTF-16 code units and 255 UTF-8 bytes. Export each frame upright. Both clients use the original pixels and ignore EXIF orientation tags. The manifest limit is 64 KiB. Each PNG can be up to 16 MiB and 4096 pixels per side, with a combined limit of 64 million pixels across unique frames. Restart the display after changing resources.

## Favorites frame

On Linux, run the display under the same account and with the same state directory as the gateway. Enable the frame from the [private album](../../../../addons/character-draw/PANEL.md). It shows a small slide when the avatar is idle and hides it during the conversation. Use `"room": { "display": { "frameOnly": true } }` for a full-screen frame that needs no model or SDK. This mode skips the workstation metrics listener.

Only the current authorized JPEG preview is served to the local browser. Unfavorite a photo or disable the frame to withdraw it, including before uninstalling the plugin. No other machine needs access to the display port.

After `npm ci`, developers with Chromium and Python Playwright on Linux can run `python3 scripts/smoke-display.py` from the repository root. It uses temporary solid colors to check mouth and pose changes, rotation, and revocation.

## Live2D assets

The optional room display loads local files only. The repository ships PixiJS 6.5.10. Supply the two JavaScript files below and a compatible model separately. Voice-only setups can skip these steps.

## Install the renderer

1. Review the [Cubism Core agreement](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html) and download the [official Cubism SDK for Web](https://www.live2d.com/en/sdk/download/web/). Extract `Core/live2dcubismcore.min.js` into a directory outside the source tree, for example `~/.config/zhaoyue/display/`.
2. Use [pixi-live2d-display 0.4.0](https://github.com/guansss/pixi-live2d-display/tree/v0.4.0). Its Cubism 4 bundle includes the [Cubism Web Framework](https://github.com/guansss/CubismWebFramework/blob/master/LICENSE.md). Review the [Live2D Open Software License](https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html) and applicable distribution terms in addition to the adapter's [MIT license](../vendor/pixi-live2d-display-LICENSE.txt).

On Linux, extract only the pinned adapter file from the published npm package and verify its SHA-256 before use.

```sh
mkdir -p "$HOME/.config/zhaoyue/display"
cd "$HOME/.config/zhaoyue/display" || exit 1
npm pack --ignore-scripts pixi-live2d-display@0.4.0 &&
tar -xOf pixi-live2d-display-0.4.0.tgz package/dist/cubism4.min.js > cubism4.min.js &&
echo 'af1267e6d52759b245766c578d905bfa025b532d5c3cc727c370957c4409e21b  cubism4.min.js' | sha256sum -c -
```

## Configure the instance

Merge these paths into the instance JSON. Relative paths resolve from its directory. The example puts the model in a `model/` directory next to the configuration file.

```json
{
  "room": {
    "display": {
      "modelPath": "model/Avatar.model3.json",
      "cubismCore": "~/.config/zhaoyue/display/live2dcubismcore.min.js",
      "cubismAdapter": "~/.config/zhaoyue/display/cubism4.min.js"
    }
  }
}
```

When a script setting is omitted, the display checks its original local path under `modules/room-station/display/`. These are `vendor/core.js` for Core and `vendor/cubism.js` for the adapter. An explicit path takes priority, including when the file is missing. Startup reports missing or empty files before opening a browser. Keep these files outside release archives.

## Add a model

Set `room.display.modelPath` in the instance JSON to the main Cubism 4 `.model3.json` file. You can keep the entire model outside this repository. Without an explicit path the first matching file in this directory is used. `ZHAOYUE_DISPLAY_MODEL` overrides the configuration with an absolute path or a filename in this directory.

Keep referenced model data, textures, expressions, physics and motions underneath the manifest's directory. The server exposes those referenced files through `/model/`. An optional sibling `controls.json` supplies the `parameters` and `parts` control lists. Models without idle motions or custom expressions can still load.

The optional `room.display.backgroundPath` defaults to `display/room.webp`.

Keep model files, the Cubism Core runtime and any proprietary art under their respective licenses. This source preview includes no model or artwork.

## Optional avatar profile

Set `room.display.avatarProfile` to a separate UTF-8 JSON file outside the repository. Resolve a relative path from the instance JSON. Only put presentation settings in this file. The local renderer reads the validated values from `GET /controls`. The profile does not expose new manual controls or grant any device access.

For example, to lift the brows while listening and add a small smile on a warm reply, use the following profile if your model has these parameter IDs.

```json
{
  "version": 1,
  "phases": { "listening": { "ParamBrowLY": 0.15, "ParamBrowRY": 0.15 } },
  "moods": { "warm": { "ParamMouthForm": 0.2 } },
  "mouthMax": 0.8,
  "speechNod": 0.3,
  "idleBreath": false,
  "maskSize": 512,
  "tail": []
}
```

* Only `version` is required. Keys in `phases` are `idle`, `listening`, `retry`, `thinking` and `speaking`. While preparing audio after a reply arrives, the thinking pose eases back to neutral.
* The nine [moods](../../../desktop-companion/PROTOCOL.md#avatar-expression) apply during speech. Values are signed offsets in the model’s own units. A mood overrides the phase offset for the same parameter. The renderer blends each offset over the current frame, so holding a pose never accumulates drift. Missing IDs, blink and lip-sync axes are ignored. Keep clothing selectors and physics outputs out of the profile. An explicit motion takes priority over automatic accents.
* `mouthMax` scales playback amplitude from 0 to 1 and defaults to 1. `speechNod` adds up to 0–2 degrees of downward pitch at full playback level and defaults to 0. Silent pauses close the mouth. Use `idleBreath: false` when the idle motion already drives breathing. The default keeps the adapter’s breathing.
* `maskSize` can request 256, 512, 1024 or 2048 pixels on compatible adapters. It affects the clipping mask. The GPU must still support the model’s largest texture. Leave the setting out to keep the adapter default.
* Both displays ignore individual phase and mood offsets outside ±10. Cubism model manifests support UTF-8 with or without a BOM. Blank optional file references are ignored in memory. The original file stays intact.
* `tail` lists controllable tail parameters in order. An empty list disables the extra wag. Leave the field out to keep the original tail mapping.

The same profile can also be used as `avatar.json` next to a desktop model. An optional `desktop` object controls framing on the desktop only. Set `zoom` between 0.65 and 4, `x` between -0.5 and 0.5 and `y` between -1 and 1. The room service checks these values and omits them from its response.

### Short accents

An optional `accents` map gives each cue a brief motion. A listening reaction can use a small upward brow movement.

```json
{
  "version": 1,
  "accents": {
    "listening": { "duration": 0.8, "tracks": { "ParamBrowLY": [0, 0.3, 0] } }
  }
}
```

Use `listening`, `retry`, `thinking` or a supported mood as the key. A track contains 2 to 151 evenly spaced parameter offsets within ±10. Each cue accepts 1 to 16 tracks and a positive duration of at most 5 seconds. Start and end with zero and leave room for the underlying pose. The first matching mood can arrive during speech. Caption updates do not retrigger the motion. Manual motion and expression controls take precedence.

Without a profile, the existing named expressions, motion groups and playback behavior remain available. To check a profile locally, try `window.zhaoyue.setDialogue({phase:"speaking",speaker:"assistant",text:"Hello",mood:"warm"})`, then `window.zhaoyue.setMouth(0.5)` in the display browser console. Call `window.zhaoyue.resetDialogue()` to release the preview.
