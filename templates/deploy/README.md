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

For the optional `web-search-routing` addon, the local HTML extraction service receives page URLs and HTML. Enable it only for a trusted local service by putting its bearer token in a regular file named `web-fetch.key` directly under this instance's `stateDir`. Use permissions `0600`. The default endpoint is `http://127.0.0.1:8039/extract`. The `ZHAOYUE_WEB_EXTRACT_URL` setting in the private `.env` takes precedence over the panel setting. The service receives the bearer token, page URL and HTML. Choose a trusted HTTP(S) endpoint on `127.0.0.1`, `[::1]`, `localhost` or a private IPv4 LAN address (10/8, 172.16/12 or 192.168/16). Credentials, query strings and fragments in that URL are rejected. Redirects are blocked. Restart after changing the endpoint or token. If the token is absent or the service is unavailable, native HTTP fetching still works.
