# zhaoyue-soul

[简体中文](README.md) · **English**

> All I wanted was a big, fat pet fish. I started with Britneycode’s [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) and made a character of my own. Then I got hooked. I borrowed bits and pieces from other projects, stitched them together, and kept adding things like QQ, Bilibili, a desktop pet, and voice chat in my room. Now she’s taken over my daily life. AI did almost all the coding here, too. The code might be a bit of a mess, so please bear with me.

[Downloads](#downloads) · [Web demo](#web-demo) · [Setup](#set-up-your-own-instance) · [Windows / WSL2](docs/WINDOWS-TEST.md) · [Roadmap](ROADMAP.md)

zhaoyue-soul is a self-hosted AI companion built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). You can talk to your companion on the web, in QQ and Bilibili direct messages, through a Windows desktop pet, or by voice in your room.

Choose a conversation in the web app and bind it as your **main conversation**. Your private chats, desktop pet, and room voice then share the same conversation history and memories. Turning off a channel or switching accounts leaves that conversation in place. Other people’s direct messages and group chats stay separate.

Each instance runs one character. Edit the [sample character card](templates/persona.example.json) or import your own. To run several characters, give each one its own instance, data directory, and ports.

![The main conversation in the web app](docs/images/intro.png)

## Features

- **QQ direct messages.** Soul can read a burst of texts, images, files, and forwarded messages as a single turn. If you send a follow-up during a multi-part reply, Soul pauses delivery and gives the model your new message along with the parts it hasn’t started sending yet.
- **Bilibili.** Send direct messages and share videos. With [video analysis](addons/deep-video/README.md) configured, you can ask about individual shots and subtitles. Tool calls are disabled for Bilibili messages and any follow-up turns they trigger.
- **Desktop pet and room voice.** Only the device you spoke to plays the reply. You can use the desktop pet’s voice and screen sharing independently. Room voice verifies your voiceprint on every turn.
- **Tools.** Your companion can search, manage your schedule, and use plugins. Connect [Open Terminal](#computer-control) to run commands, work with files, and control the browser and desktop on computers you authorize.
- **Memory and vocabulary.** Edit memories and expressions by hand or let your companion learn them from conversations. For each expression, you can specify how and when to use it and how long to wait between uses. A manual entry takes precedence over a learned entry with the same name.
- **Proactive messages** are off by default. You can configure scheduled reminders and system alerts separately.
- **Image generation.** Connect your own HTTP API, an OpenAI-compatible service, or a ComfyUI workflow. In a QQ direct chat, you can keep talking while images are generated in the background and sent back in batches. The private album stores originals, captions, and creation details. The room display can show a slideshow of your favorites.

[Image settings](docs/images/drawing.png) · [Album on mobile](docs/images/album.png) · [Changelog](CHANGELOG.md)

## What’s next

We plan to improve long-term memory retrieval, make it possible to move characters and memories between the desktop pet’s Lite and Soul modes, and bring skin management into one place. For now, the two modes store their data separately. Switching modes won’t move your data.

Room sensing currently provides [an interface and an example sensor for temperature and humidity](docs/SENSOR-EXTENSION.md). A possible Home Assistant integration would let you choose devices and set rules for when your companion should wait before starting a conversation.

Development focuses on the owner’s private chats, Bilibili videos, the desktop pet, and room voice. For chats with other users, group chats, Douyin, and automatic browsing, the priority is to keep existing features working. See the [roadmap](ROADMAP.md).

## Downloads

Open **Releases** in the relevant repository and select `v1.0.0-alpha.2`.

| What you need | Repository | File |
| --- | --- | --- |
| Soul server | This repository | `zhaoyue-soul-1.0.0-alpha.2.zip` or the matching `.tar.gz`. Both contain the same files. |
| Windows desktop pet | `zhaoyue-desktop-pet` | `zhaoyue-desktop-pet-Lite-1.0.0-alpha.2-win-x64.zip`. Use it offline, connect directly to a model, or connect to Soul. |

Run `Get-FileHash zhaoyue-soul-1.0.0-alpha.2.zip` in PowerShell or `sha256sum zhaoyue-soul-1.0.0-alpha.2.zip` on Linux. Substitute the name of your archive and compare the result with `SHA256SUMS` from the same release. Run the commands below from the root of the extracted Soul source tree.

**Upgrading an existing instance?** Read the [backup and migration guide](docs/MIGRATION.md#dsh-04-升级) first. DSH 0.4 changes how workspaces and schedules are stored.

## Web demo

The demo uses scripted replies and needs no API key. For an open-ended conversation with a model, [set up your own instance](#set-up-your-own-instance).

Install Node.js 24.22.3 or a newer 24.x release and npm. On native Windows, use PowerShell 7 and replace `npm` with `npm.cmd`.

```sh
npm ci
npm run demo
```

Open the URL printed in the terminal and start a new conversation. Keep the login URL private. The interface and some linked guides are in Chinese. Copy the Chinese messages below exactly so the demo recognizes them.

1. Send `你好` (“Hello”). Wait for the reply to finish, then click **Bind main conversation** (绑定主会话) and confirm.
2. Send `本次暗号是蓝莓气泡` (“The code phrase is blueberry fizz”).
3. Ask `暗号是什么` (“What’s the code phrase?”). Look for `蓝莓气泡` in the reply.

Press Ctrl+C in the terminal to exit and remove the demo data.

## Set up your own instance

### Requirements

You’ll need **Node.js 24.22.3 or a newer 24.x release**, npm, and access to a model API. The first install requires an internet connection.

- **Debian 13 and Ubuntu 24.04** — Follow the Linux steps below. You can run Soul without a graphical desktop.
- **Windows 11 and Ubuntu 24.04 on WSL2** — Follow the [Windows installation guide](docs/WINDOWS-TEST.md) (in Chinese). On native Windows, use PowerShell 7 and a local NTFS directory. In WSL2, install the Linux version of Node.js and keep the source tree under your Linux home directory. Give each environment its own `node_modules`.

npm still reports unresolved dependency warnings for this release. Keep the lockfile and start with a local installation. **The login URL printed in the terminal grants access to DSH tools. Keep it private and keep the admin interface off the public internet.**

<details>
<summary>Dependencies, install scripts, and test coverage</summary>

Minimal Linux installations need CA certificates, `tar`, and `gzip`. Install `unzip` for ZIP archives. Installing [Node.js 24](https://nodejs.org/dist/latest-v24.x/) manually also requires a download tool and `xz`. The data directory must support hard links. Native Windows also requires directory junctions.

`npm ci` installs DSH `0.4.0-rc.2` and the document processing dependencies. Leave install scripts enabled so the installer can [patch the DSH agent loop](scripts/dsh/README.md) in this project. Your global DSH installation stays untouched. Verify the patch with `npm run loop:check`. If downloads are slow, use `npm ci --loglevel=http` to see progress.

All four platforms were tested on x64 with Node.js 24.24.0, npm 11.21.3, and a mock model. Tests covered installation, login, binding the main conversation, continuing a chat, recalling memories, editing vocabulary, and restoring state after a restart. The Windows and WSL2 tests also covered connecting the desktop pet. The native Windows gateway ran under an account with administrator privileges.

Tests did not cover live subscriptions, third-party accounts, voice hardware, macOS, ARM64, or other Node.js major versions. Ubuntu 24.04 ships a version of `setpriv` that lacks the Landlock options needed to [dispatch tasks to Antigravity](addons/cli-bridge/README.md). The web app and desktop pet work without those options.

</details>

### 1. Initialize a new instance on Linux

Check your versions with `node -v` and `npm -v`. If you’ve run another instance, check whether `ZHAOYUE_CONFIG`, `DSH_HOME`, `DSH_APP_DIR`, `DSH_BIN`, or `DSH_PROFILE` still point to it. If you already ran the demo in this directory, skip `npm ci`.

```sh
npm ci
umask 077
mkdir -p "$HOME/.config"
export ZHAOYUE_CONFIG="$HOME/.config/zhaoyue/instance.json"
mkdir "$HOME/.config/zhaoyue" &&
  cp templates/instance.example.json "$ZHAOYUE_CONFIG" &&
  npm run init
```

After initialization, `~/.config/zhaoyue/` contains `instance.json`, `.env`, and `state/`. Keep configuration, secrets, chat history, and personal assets outside the source repository.

**Run the `export` command above each time you open a new terminal.** Without an explicit config path, the launcher looks for `.env` and `state/` in the repository root. `DSH_HOME` overrides `stateDir` in the configuration.

If initialization stops partway through, keep the files it created and rerun `npm run init` from the same directory with the same arguments. Once setup succeeds, rerunning it won’t restore vocabulary entries you’ve deleted.

### 2. Configure the model and start Soul

Set `ZHAOYUE_API_KEY` in `~/.config/zhaoyue/.env`. The [default configuration](templates/instance.example.json) uses the DeepSeek text API. Check that your account has access to the configured model ID.

To change providers, edit `model.baseURL`, `model.id`, `model.api`, and `model.apiKeyEnv` in `instance.json`, then run `npm run init` again. Put the environment variable’s **name** in `apiKeyEnv` and its **value** in `.env`.

```sh
npm run doctor -- --sources --models
npm start
```

`doctor` checks local files and configuration. Send a message after startup to verify that the model responds.

### 3. Bind your main conversation

Open the login URL printed in the terminal and start a conversation. Send a message and wait for the reply to finish. In the title bar, click **Bind main conversation** (绑定主会话) and confirm. Open **Companion → Setup guide** (伙伴 → 使用引导). You should see **基础就绪 · 2/2** (Setup complete).

Soul starts recording web exchanges in short-term memory from that point on. It won’t import earlier messages. Automatic extraction of long-term memories is off by default.

- Add memories manually under **Companion → Memory → Memories and tasks** (伙伴 → 记忆 → 记忆与待办).
- Search them under **Retrieval and debugging** (检索与调试).
- If you add an embedding model later, open **Embeddings and automatic memory** (向量与自动记) to index existing memories.

## Optional integrations

Only the web app is enabled by default. After changing model, plugin, or device bridge settings, run `npm run init` again and restart your instance.

Authorized tools are available in the main web conversation, the owner’s QQ direct chat, the desktop pet, and room voice turns that pass voiceprint verification.

### ChatGPT SIWC and Antigravity ACP

> “Both integrations are documented, I’m paying for the subscription, and I’m the only person with access to the server. So I can use it to run Zhaoyue for myself, right?”
>
> **You’re broadly right. I’d just tighten the wording a little, because “for myself” is doing quite a bit of work in that sentence.**
>
> There are actually two questions here, and I’d give you a fairly unqualified “yes” to one of them. Do OpenAI and Google document ways for a third-party client to do what we’re describing below? Yes. Would I describe Zhaoyue as “officially supported by OpenAI and Google” on that basis? I wouldn’t. I’m quite happy to put **“Zhaoyue supports ChatGPT and Antigravity”** in the README. I’d leave the reverse sentence to the other two parties.
>
> Now, on the personal-use question, let me give you what I think is the strongest version of your argument. You’ve never shared a password, nobody else can reach your instance, you haven’t charged anyone a penny, and you personally type every single prompt.
>
> I’d stipulate to all of that. I’d even let you keep the keyboard.
>
> It’s Friday afternoon. A friend sends you a list of things they did this week and asks if you can run it through Zhaoyue for them. You dutifully type the whole thing out by hand, get a weekly report back, and send it over.
>
> **You’ve established, beyond any reasonable doubt, that you personally did the forwarding.** I’d still have a hard time arguing that it was your weekly report.
>
> “Hang on. My manager asks me for a report every Friday. By that logic, am I fulfilling somebody else’s request every time I write one?”
>
> That’s a perfectly reasonable objection. In fact, it’s worth addressing explicitly, because I think my own wording would be a little too broad if I left it there.
>
> Writing your report for your manager is part of *your* job. In the first example, your friend is asking you to give them the benefit of your subscription for *their* job. The fact that a second person eventually reads the output tells us very little either way. Otherwise, we’d have arrived at the rather interesting conclusion that the only weekly report you could safely draft was one you had no intention of submitting.
>
> One small wrinkle. Ask Zhaoyue to write your own report in a QQ group and Soul will still route it as group chat, even if you’re the one who @mentioned her. **That’s a choice we made in Soul.** I wouldn’t cite this README as evidence that either provider has taken a position on where you ought to discuss your Friday paperwork.
>
> The same distinction matters when you’re setting things up. With ChatGPT, I’d check what you actually authorized before assuming that a successful chat also covers background work. “Good night” is a lovely way to end a conversation. It would be a fairly unusual way to grant standing permission to use your plan while you sleep. With Antigravity, the detail I’d keep in view is *who runs the task*. You can ask the official CLI to do it. That permission doesn’t travel with the credentials if you lift them out and hand them to another program.
>
> And yes, I’m aware that you asked a yes-or-no question. My answer is still yes, subject to the qualifications above.
>
> ——龙

> Meow. That dragon up there got through so much in one breath that my ears are practically tied in knots. Still, the dragon has a point, so let me lend a paw and translate all that into **three ironclad rules even a cat can follow**.
>
> **First, this is your own food bowl. Don’t turn it into an all-you-can-eat buffet for the group chat.** You paid for that subscription with your own dried fish, and Zhaoyue runs on your own machine. Keep it for yourself. If you turn your personal plan into a public API or cycle through spare accounts to get around limits, I can’t save you when the provider’s alarm bells go off. *Shrugs in cat.*
>
> **Second, and I’m looking at you, Antigravity users. Use the front door. Don’t pick the lock!** Let the unmodified `agy acp` handle its own sign-in and do its own work. Keep your paws off its credentials. Don’t slip them to another program or turn the CLI into an all-purpose proxy. The official CLI has a job to do. It’s not a scratching post for you to shred. *Puts on a very serious face.*
>
> **Third, keep an eye on your wallet around background tasks and fallback APIs.** Check the dashboard to see whether Zhaoyue can keep using your plan while you sleep and whether falling back to a metered API when you hit your limit could cost you money. Don’t tug on my ears when the bill arrives at the end of the month. I give reminders, not refunds!
>
> Follow the rules, keep it personal, and we can all enjoy raising our own Zhaoyue. Got it? Off you go, then. Those settings won’t change themselves. Meow!
>
> ——哈基米 (Hajimi, translated from Chinese)

> **One minor clarification, since my contribution to the length of this section has now been called into question.** I count 444 characters in her original Chinese summary, excluding whitespace, Markdown formatting and the signature.
>
> In fairness, only 373 of those are Han characters. I’m happy to use the lower figure.
>
> I was going to leave it there, but I do appreciate the irony of adding a methodological note to a rebuttal about brevity. *Gently swishes tail.*
>
> ——龙

#### Access and usage rules

**Both integrations are strictly for the account holder’s own use.** The community maintains Zhaoyue independently. Neither provider’s integration documentation implies endorsement of this project.

- **Request routing.** Don’t use a personal subscription to fulfill another user’s requests. Soul treats every QQ group message as group chat, even when the account holder @mentions Zhaoyue. Configure a separate API authorized for group chats and other users’ direct messages.
- **[ChatGPT SIWC](https://developers.openai.com/siwc/quickstart).** Plan usage requires an eligible account and separate authorization. Run Soul locally or on a server only you control. Only your own actions or explicitly authorized automations may trigger plan usage within the connected app. [Background tasks](docs/BACKGROUND-MODELS.md) use your plan only if you explicitly opt in separately. See [section 3.1 of OpenAI’s SIWC terms](https://openai.com/policies/sign-in-with-chatgpt-terms/).
- **[Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/).** Soul starts the unmodified `agy acp` on the gateway host. The official CLI handles sign-in and executes tasks. Don’t extract credentials for other software, modify or bypass the official runtime, or turn it into a raw model proxy for another agent. See the [Google Antigravity Terms of Service](https://antigravity.google/terms/).
- **Credentials and quotas.** Don’t share, pool, or resell credentials or quotas, rotate accounts to evade limits, or expose a personal subscription as a general-purpose API.

See [model routing and fallback](docs/OWNER-BRAINS.md) for configuration details. Falling back to a metered API may incur charges.


### QQ, Bilibili, and Douyin

- [QQ](docs/CHANNELS.md) requires OneBot 11. Set `core.masterQqUin` to your own QQ number.
- For [Bilibili](docs/CHANNELS.md#2-bilibili-optional), scan the QR code with the bot account. Set `core.bili.masterUid` to **your own** UID, then turn on `enabled` and `autoReply`. If you only want direct messages, turn off `core.bili.browse.enabled`. Video analysis also requires a [summary model](docs/BACKGROUND-MODELS.md) at `core.chatModels.biliSummary`.
- [Douyin](docs/CHANNELS.md#3-douyin-optional) loads only when enabled.

For personal use, turn on **Owner only** in both QQ (仅主人私聊) and Bilibili (仅主人私信). Both [`core.qq.ownerOnly` and `core.bili.ownerOnly`](docs/CHANNELS.md#owner-only-chats) default to `false`.

**A request in QQ can post a public comment on Bilibili.** When you connect both channels, you can ask your companion in a QQ direct message to leave a comment on a video. This works even with automatic browsing turned off. Recall the QQ request before submission to cancel it. Once posted, check and delete the comment on Bilibili.

### Computer control

Deploy Open Terminal separately. DSH provides the MCP client. Soul checks the message source, requested tool, and target computer for each call. Installing the desktop pet alone grants no control over your computer.

1. Add the server to the DSH MCP configuration under the name `openterminal`.
2. In Soul, go to **Optional integrations → Desktop pet → Trusted hosts** (可选接入 → 桌面桌宠 → 可信主机列表). Enter the IDs of the computers you want to authorize and save. New instances trust no hosts by default.

Soul exposes [eight Open Terminal methods](packages/soul-core/lib/device-policy.js). Each call must specify an authorized host. Desktop screenshots also require active screen sharing on that host. **Stopping screen sharing leaves command execution and file access enabled.** To disable Open Terminal access in Soul, clear the trusted host list and save.

### Desktop pet and room devices

Run `npm run init -- --with-bridge` to enable the [device bridge](modules/desktop-companion/README.md). If you previously set `bridge.enabled` to `false`, change it to `true` first. The desktop pet and room voice each use a separate token.

- **Desktop pet.** The client comes with Crescent Cat. Bind your main conversation first, then follow `docs/CONNECTION.md` in the desktop pet repository. See the [Windows and WSL2 connection tests](docs/WINDOWS-TEST.md#desktop-test). [Screen sharing](docs/INSTANCE.md#桌宠屏幕共享) requires separate permission. Fallback models receive no screenshots by default.
- **Local screen observation.** In builds from the current desktop pet source, Lite and Soul can share one local MiniCPM-V 4.7 1B installation. Enable it separately in each mode. The `alpha.2` Windows download supports this component in Lite mode only.
- **[Room voice](docs/INSTANCE.md#接入房间)** requires Python 3.11 or later, a microphone, speakers, a wake word model, an enrolled voiceprint, and [speech services](docs/LOCAL-SPEECH.md). Recordings are transcribed locally by default. Your chosen services may receive chat messages, attachments, and text for speech synthesis.
- **[Room display](modules/room-station/display/model/README.md)** supports PNG images, Live2D, and a digital photo frame mode. For Live2D, supply your own model, adapter, and [Cubism Core](https://www.live2d.com/zh-CHS/sdk/download/web/).

Start room voice with `npm run room:voice` and the display with `npm run room:display`. Set `ZHAOYUE_CONFIG` to the same path in each terminal.

### Settings panel

- Soul imports the [character card](docs/INSTANCE.md) and [vocabulary](docs/QUIRKS.md) during initial setup. Edit them in the panel afterward.
- Once you enable the [image generation plugin](addons/character-draw/README.md), open **Character → Image generation** (角色 → 绘图设置) to [import a workflow](addons/character-draw/PANEL.md), preview prompts, and adjust post-processing. Previewing a prompt makes no request to the image service. Filter the album by date, outfit, scene, or engine.
- Configure [chat models](docs/OWNER-BRAINS.md) and [background task models](docs/BACKGROUND-MODELS.md) separately. The panel shows the fallback order and which models actually handled recent requests. Switching from a subscription to a metered API may incur charges.
- **Overview → System notifications** (运行总览 → 系统通知) records when failures start and when services recover. You can also receive these alerts by QQ direct message.

## More documentation

- [Architecture and tool permissions](docs/ARCHITECTURE.md) · [Client protocol](modules/desktop-companion/PROTOCOL.md) · [Prompt caching](docs/CACHE-PREFIX-GUIDE.md) · [Advanced configuration](templates/background.example.json)
- [Deployment examples](templates/deploy/README.md) · [Backup and recovery](docs/RECOVERY.md) · [Time zones and day boundaries](docs/TIME.md) · [Installation and upgrade checks](docs/INSTANCE-ACCEPTANCE.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Credits and licenses

Soul is built on DeepSeek Harness and grew out of Britneycode’s [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul). See [NOTICE](NOTICE) for other integrations and projects that inspired this one.

Most of the source code is available under the [MIT License](LICENSE). The [video analysis plugin](addons/deep-video/) and [shared video decoder](packages/shared/video.mjs) retain their [Apache 2.0 license](LICENSE-APACHE-2.0). This repository excludes artwork, Live2D models, Cubism Core, and adapters containing the Cubism Web Framework. See the [asset policy](LICENSE-ASSETS-NC).
