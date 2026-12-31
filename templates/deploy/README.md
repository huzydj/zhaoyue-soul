# Optional Linux deployment

First [initialize a private instance](../../docs/INSTANCE.md) and check it with `npm run doctor`. This directory contains examples. Keep the actual service unit, login state, credentials and media outside the checkout.

## Running the gateway as a user service

The [example unit](zhaoyue-soul.service.example) uses `%h/.config/zhaoyue/instance.json`. The launcher loads the adjacent private `.env` and follows the JSON file's `stateDir`. Change `ZHAOYUE_CONFIG` in the unit if you keep the file elsewhere. The unit clears inherited DSH path overrides. Also check the private `.env` for any overrides you no longer use.

Locate the Node.js 24 executable and copy the example into your user service directory.

```sh
node --version
node -p process.execPath
mkdir -p "$HOME/.config/systemd/user"
cp -n templates/deploy/zhaoyue-soul.service.example "$HOME/.config/systemd/user/zhaoyue-soul.service"
```

Edit the copied unit. Replace `/path/to/zhaoyue-soul` with the absolute checkout path. Replace `/path/to/node24/bin` in both `PATH` and `ExecStart` with the directory containing the Node.js 24 executable. DSH uses the same `PATH` for its launcher.

Verify the selected state directory using `npm start -- --print-cmd` with the same `ZHAOYUE_CONFIG`. Stop any previous process serving this instance before enabling the unit.

```sh
systemctl --user daemon-reload
systemctl --user enable --now zhaoyue-soul.service
```

After changing a provider, plugin or bridge setting, run `npm run init` and `npm run doctor` with the same private file, then restart the user service. Treat the journal as private because DSH can print authenticated access links.

## Optional integrations

For QQ, follow the [NapCat setup guide](../../docs/CHANNELS.md). Compose reads its environment separately from the gateway. Supply the same private mount directory in both environments when overriding the default.

With the optional `web-search-routing` addon, choose how to [read pages](../../docs/INSTANCE.md#网页读取) independently of search. Direct reads stay on the gateway. An extractor receives the URL and HTML, while a remote reader receives only the URL. Both return JSON with a `text` field. For an Open WebUI external loader, select the dedicated mode that posts a `urls` list and reads `page_content` from the first item. Use a trusted HTTP(S) endpoint on loopback or a private IPv4 LAN, or an HTTPS domain for a cloud service. The service URL must contain no credentials, query, or fragment. Redirects are blocked.

The local extractor at `http://127.0.0.1:8039/extract` and the Open WebUI loader at `http://127.0.0.1:8039/` can use the regular file `web-fetch.key` in this instance's `stateDir` (mode `0600`). Configure cloud credentials separately in the panel. Changing the endpoint or mode clears the saved service key. Existing instances retain their old environment settings until the first explicit page-service edit.
