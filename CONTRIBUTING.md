# Contributing to zhaoyue-soul

Thank you for your interest in contributing to **zhaoyue-soul**!

## Coordinating changes

Start with the [development and versioning guide](docs/DEVELOPMENT.md). The same workflow applies to people and coding agents. Record the base commit and existing edits, agree on shared interfaces and give each file one writer. Recheck the combined change against the latest base before handing it over.

Keep ordinary changes under `Unreleased` when they affect users. The release maintainer updates the version, internal package references and lockfile together when cutting a candidate. The Windows client has its own release history. For protocol changes, record the gateway and client versions tested together.

## Engineering Philosophy

1. **Simple, practical, end-to-end runnable**: Prefer solving real problems at the cleanest single boundary rather than layering defensive wrappers, speculative feature flags, or heavyweight abstraction frameworks.
2. **Low hardcoding, swappable components**: Environment-specific parameters (hosts, ports, model IDs, character names, sensor entities, file paths) belong in configuration or environment variables with sane neutral defaults.
3. **Preserve security & privacy boundaries**: Never relax channel-level tool authorization (`isOwnerTurnAuthorized`, `roomToolAllowed`), `realpath` path-traversal guards, or `0600` token/state permissions.
4. **Respect KV-cache prefix stability**: Read [`docs/CACHE-PREFIX-GUIDE.md`](docs/CACHE-PREFIX-GUIDE.md) before changing anything that touches system prompts, tool lists, or history projection.

## Local Development Workflow

```bash
# Use Node.js 24.22.3 or a later 24.x release and install dependencies from the lockfile
npm ci

# Run fast smoke tests
npm run test:quick

# On Linux, the full offline suite needs Python 3.11+ for recovery tests.
# Set ZHAOYUE_FFMPEG_BIN / ZHAOYUE_PYTHON when needed.
npm test

# Check common text files while developing
npm run sanitize-check

# Check the complete source snapshot before opening a PR
npm run sanitize-check -- --release
```

CI checks the checkout and an unpacked Git archive before installing dependencies, then runs the quick suite, selected panel and retrieval tests, and a Web-only smoke test. To reproduce the browser step locally, use Python 3.13 in a separate virtual environment and install Playwright with `python -m pip install playwright==1.62.0`. Run `python scripts/smoke-web.py` from the repository root. If Chrome or Chromium is missing, install the bundled browser with `python -m playwright install --with-deps chromium`. The test uses a fresh temporary instance and a local mock model to open a chat, bind the owner, verify a second reply and check the journal. It needs no API key or messaging account. Run `python scripts/smoke-web.py --demo` separately to check the disposable demo, including conversation history, isolation from other instances and cleanup on exit.

## Module Guidelines

- Declare workspace dependencies and import the published package subpaths. The [module check](scripts/check-core-modules.mjs) runs inside `npm test`. It checks static cycles, workspace declarations and imports that reach through package boundaries.
- Use `@zhaoyue-soul/core/sdk` for the plugin API. For narrower integrations, use `@zhaoyue-soul/shared/voice-text` for pure text cleanup or `@zhaoyue-soul/core/voice`, `/conversation` and `/compaction` for voice, history settings and compaction respectively. Hosts constructing `ChatGateway` must import the class from `@zhaoyue-soul/core/gateway`. Scripts use `@zhaoyue-soul/core/cli`, `/cli/doctor` and `/cli/snapshot`. Read-only observers can pass their existing connection to `@zhaoyue-soul/core/observer`. See the [architecture guide](docs/ARCHITECTURE.md) for runtime ownership.
- Use `@zhaoyue-soul/shared/hostdeps` for DSH package discovery. Keep optional channel runtime imports inside the activation path, following the [Douyin adapter](addons/douyin/index.js).
- **No core monkey-patching**: New bridges, tools, or hardware integrations should register via `gateway.registerChannelBridge`, `gateway.registerOwnerTool`, `gateway.registerSensorProvider`, or `gateway.registerNoticeHook`.
- **Keep optional dependencies optional**: External binaries (`ffmpeg`, `mpv`), ML weights (`sherpa-onnx`), and personal media fixtures must never be committed to git; tests that require them should skip cleanly with a descriptive message when absent.
- **Documentation sync**: Update the relevant doc under `docs/` or module `README.md` whenever you change public config keys, HTTP/SSE endpoints, or extension APIs.

For extra privacy checks, point `ZHAOYUE_SANITIZE_FILE` to a JSON array of private literal search terms outside the repository. Keep that file local. In a Git checkout, release mode reads the working copies of tracked files and unignored new files. In an unpacked source tree, `--release` skips installed `node_modules` directories. Before installing dependencies in a fresh extraction, run `npm run sanitize-check -- --archive` to reject `.git` and `node_modules` anywhere in the package. It rejects unexpected binaries, links and text files over 2 MiB. Review each PNG, GIF or WebP under `docs/images/` for private content, metadata and usage rights. The automated image check only verifies the signature.

Keep the separately acquired Cubism Core, Framework-based display adapter and user avatar files out of the release. The check covers known files including `vendor/core.js`, `vendor/cubism.js` and `dist/cubism4.min.js`. Inspect renamed assets manually.

Check the [final archive and any history you intend to publish](docs/INSTANCE-ACCEPTANCE.md) separately. Working files can differ from the staged or committed versions.
