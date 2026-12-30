# Windows 原生与 WSL2 手测指南

本版已在 Windows 11 x64 和 WSL2 Ubuntu 24.04 中验证。测试使用 Node.js 24.24.0、npm 11.21.3、独立实例、Windows 侧的 Chromium 和模拟模型。两条路线都通过了首聊、主会话绑定、续聊、面板、记忆写入与检索、词包保存、重启后恢复，以及 .NET 桌宠从同一主会话继续对话。网关与客户端一起重启后，重复请求仍返回原回执。语音、屏幕共享和真实外部登录需要单独验证。

[返回 README](../README.md) · [实例配置](INSTANCE.md) · [词包规则](QUIRKS.md)

这里测试自托管 Web 对话。两条路线分别使用独立目录、配置、端口、npm 缓存和会话，任选一条即可。实际支持范围见 README。按顺序完成所选路线，再做[Web 验收](#两条路线共用的-web-验收清单)、[桌宠选测](#desktop-test)和[清理](#安全清理)。本页覆盖 DSH 本机登录链接。第三方账号授权回调、麦克风和图形显示需另测。

| 路线 | 准备 | 从 Windows 打开的地址 |
| --- | --- | --- |
| A · 原生 | PowerShell 7.2+、Windows 版 Node.js 24.22.3 或更新的 24.x 版本、npm、源码 ZIP | `127.0.0.1:39181` |
| B · WSL2 | 已有 WSL2 Ubuntu、Bash、tar、ss、curl、Linux 版 Node.js 24.22.3 或更新的 24.x 版本、npm、源码 tar.gz | `127.0.0.1:39191` |

- 使用普通用户，另开测试终端。原生实例的配置和数据请放在支持文件硬链接的本地 NTFS 卷，数据目录还需要支持目录联接。沿用现有权限，不要调整系统策略或防火墙。准备浏览器、可访问 npm 的网络和首发附件。下例按解包后含 `zhaoyue-soul/` 的首发包编写。若附有 `SHA256SUMS`，先核对文件的 SHA-256。下载平台自动生成的源码包时，按实际解压目录替换下方的 `zhaoyue-soul`。
- 缺少满足上述版本要求的 Node 24 时，可先从 [Node.js 官方下载目录](https://nodejs.org/dist/latest-v24.x/)选择本平台和架构的压缩包，按官方校验值核对。下方提供便携用法，无需换掉系统 Node。
- 安装和离线自检无需真实账号。聊天会把内容发送至所选模型服务并可能计费，模板默认连接 DeepSeek。请用虚构内容、独立测试密钥和专用的浏览器访客窗口。没有密钥时，完成依赖安装后可单独运行 `npm.cmd run demo`（WSL2 用 `npm run demo`），按 [README](../README.md#先在-web-聊起来) 体验临时对话。演示使用独立的随机端口和临时目录，不能用于下文的重启验收。测试期间不要打开现役实例、接入实际消息渠道或复用已有桌宠配置。
- 保留启动终端。**任一步失败就先停下，记下第一条错误和版本。** 归档检查 `--archive` 要在 `npm ci` 之前运行，安装后再次检查会发现 `node_modules`。请勿执行 `npm audit fix --force`、更改系统权限或结束其他应用。换路线时新开终端，重新解压一份源码。

## A · 原生 PowerShell

### 1. 建立临时目录

打开 PowerShell 7，运行 `pwsh -NoProfile` 进入一次性子会话。下列命令只改变当前进程及其子进程。路径提示处粘贴不带引号的完整路径。

```powershell
$ErrorActionPreference = 'Stop'
$PSVersionTable.PSVersion
if (Test-NetConnection -ComputerName 127.0.0.1 -Port 39181 -InformationLevel Quiet -WarningAction SilentlyContinue) {
    throw '39181 已占用，请停止本次测试'
}
$zip = (Get-Item -LiteralPath (Read-Host '首发 ZIP 路径')).FullName
Get-FileHash -LiteralPath $zip -Algorithm SHA256
```

核对校验值后执行。

```powershell
$base = [IO.Path]::GetTempPath()
$trial = Join-Path $base ('zys-native-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $trial | Out-Null
Set-Location -LiteralPath $trial
New-Item -ItemType File -Path '.zys-test' | Out-Null
Get-ChildItem Env: | Where-Object -Property Name -Match '^(DSH_|ZHAOYUE_|FISH_|NPM_CONFIG_|DEEPSEEK_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$|NODE_PATH$|NPM_TOKEN$|NODE_AUTH_TOKEN$)' |
    ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }
$env:HOME = $env:USERPROFILE = $trial
$env:APPDATA = Join-Path $trial 'roaming'
$env:LOCALAPPDATA = Join-Path $trial 'local'
$env:TEMP = $env:TMP = Join-Path $trial 'tmp'
New-Item -ItemType Directory -Path $env:APPDATA,$env:LOCALAPPDATA,$env:TEMP,'instance' | Out-Null
$env:NPM_CONFIG_CACHE = Join-Path $trial 'npm-cache'
$env:NPM_CONFIG_USERCONFIG = (New-Item -ItemType File -Path '.npmrc').FullName
Expand-Archive -LiteralPath $zip -DestinationPath $trial
```

若已有符合要求的 Windows 版 Node 24 和 npm，可跳过下段。否则使用官方 `win-x64.zip` 或匹配本机的 Windows 版 Node 24 压缩包。

```powershell
Expand-Archive -LiteralPath (Read-Host 'Node 24 ZIP 路径') -DestinationPath $trial
$portable = Get-ChildItem -Directory -Filter 'node-v24.*-win-*'
$env:PATH = "$($portable.FullName);$env:PATH"
```

### 2. 安装、初始化和自检

```powershell
Set-Location -LiteralPath (Join-Path $trial 'zhaoyue-soul')
node.exe -p "process.platform+' '+process.version"
npm.cmd --version
```

确认输出为 `win32 v24.x` 且不低于 24.22.3，继续执行。只用 `npm.cmd`，不需要修改 PowerShell 执行策略。

```powershell
$env:ZHAOYUE_CONFIG = Join-Path $trial 'instance\instance.json'
$env:ZHAOYUE_WEB_HOST = '127.0.0.1'
$env:ZHAOYUE_WEB_PORT = '39181'
Copy-Item -LiteralPath 'templates\instance.example.json' -Destination $env:ZHAOYUE_CONFIG
npm.cmd run sanitize-check -- --archive && npm.cmd ci && npm.cmd run loop:check && npm.cmd run init && npm.cmd run doctor -- --sources --models && npm.cmd start -- --print-cmd
```

检查 `instance` 下是否新建了 `.env` 和 `state`，打印的 `dshHome` 是否属于本轮临时目录，监听参数是否为 `127.0.0.1` 和 `39181`。打印的原生启动程序应为 `node.exe`，第一个参数指向此份源码安装的 DSH 入口。未填模型密钥时的提示属正常。如遇 Windows ACL 提示，请确认测试目录的访问权限，勿把实例放进共享目录。若有 `[FAIL]`，先看下方排错表，不要输入密钥。

### 3. 启动

使用模板所选模型时，可用 [Read-Host](https://learn.microsoft.com/zh-cn/powershell/module/microsoft.powershell.utility/read-host) 掩码输入密钥。临时密钥经进程环境传给测试网关，不写入命令或配置。更换模型服务前先按[配置指南](INSTANCE.md)修改本次实例并重新初始化和自检。

```powershell
$env:ZHAOYUE_API_KEY = Read-Host '测试模型 API Key' -MaskInput
npm.cmd start
```

等待终端打印登录链接，直接前往[Web 验收](#两条路线共用的-web-验收清单)。

## B · WSL2 Ubuntu

### 1. 选择现有发行版

在 Windows PowerShell 查看[发行版和版本](https://learn.microsoft.com/zh-cn/windows/wsl/basic-commands)，并检查 Windows 端的临时端口。没有 WSL2 或返回 `True` 时跳过此路线，不改默认发行版或系统设置。

```powershell
wsl.exe --list --verbose
Test-NetConnection -ComputerName 127.0.0.1 -Port 39191 -InformationLevel Quiet -WarningAction SilentlyContinue
Get-FileHash -LiteralPath (Read-Host '首发 tar.gz 的 Windows 路径') -Algorithm SHA256
```

核对校验值，确认 `VERSION` 为 `2`。将 `Ubuntu` 换成列表中的实际名称，以普通 Linux 用户进入。

```powershell
wsl.exe --distribution Ubuntu --exec bash --noprofile --norc
```

### 2. 在 Linux 文件系统中解压

接下来都在 Bash 执行。[推荐放在 Linux 文件系统](https://learn.microsoft.com/zh-cn/windows/wsl/filesystems)中。只从 Windows 读取压缩包，不复用 Windows 的 `node_modules`。测试目录放在 Linux 主目录下，避免发行版空闲退出后 `/tmp` 被清空。

```bash
id -u
ss -lnt 'sport = :39191'
```

Linux 用户 ID 须非零，端口列表应只有表头。提示时粘贴不带引号的 Windows 绝对路径，进入一次性 Bash 子会话。

```bash
read -r -p '首发 tar.gz 的 Windows 路径 ' archive
archive=$(wslpath -a "$archive") && test -f "$archive" &&
trial=$(mktemp -d "$HOME/zys-wsl.XXXXXXXX") && mkdir "$trial/home" &&
env -i HOME="$trial/home" TRIAL="$trial" ARCHIVE="$archive" PATH=/usr/local/bin:/usr/bin:/bin \
  LANG=C.UTF-8 TERM="$TERM" HISTFILE=/dev/null bash --noprofile --norc
```

确认进入新 shell 后执行。

```bash
umask 077
[[ "$TRIAL" = */zys-wsl.???????? && "$HOME" = "$TRIAL/home" ]] &&
cd "$TRIAL" && touch .zys-test && mkdir instance tmp && tar -xzf "$ARCHIVE" &&
export TMPDIR="$TRIAL/tmp" npm_config_cache="$TRIAL/npm-cache"
```

子会话只保留标准 Linux 搜索路径。若其中已有符合要求的 Node 24 和 npm，跳过下段。否则用 Windows 下载的官方 `linux-x64.tar.xz` 或适合本机的 Linux 包，解压需 `xz`。

```bash
read -r -p 'Node 24 tar.xz 的 Windows 路径 ' nodefile
mkdir node24 && tar -xJf "$(wslpath -a "$nodefile")" --strip-components=1 -C node24 &&
export PATH="$TRIAL/node24/bin:$PATH"
```

### 3. 安装、初始化和启动

```bash
cd "$TRIAL/zhaoyue-soul"
command -v node npm
node -p "process.platform+' '+process.version"
npm --version
```

版本应为 `linux v24.x` 且不低于 24.22.3，两个命令都应来自 Linux。若解析到了 `/mnt/` 下的 Windows 程序，请先使用上述 Linux 便携包。

```bash
export ZHAOYUE_CONFIG="$TRIAL/instance/instance.json"
export ZHAOYUE_WEB_HOST=127.0.0.1 ZHAOYUE_WEB_PORT=39191
test ! -e "$ZHAOYUE_CONFIG" && cp templates/instance.example.json "$ZHAOYUE_CONFIG" &&
npm run sanitize-check -- --archive && npm ci && npm run loop:check &&
npm run init && npm run doctor -- --sources --models && npm start -- --print-cmd
```

检查 `dshHome` 指向本次 `zys-wsl.*` 目录里的 `instance/state`，端口为 `39191`。没有自检失败后，临时输入模型密钥。

```bash
read -rs -p '测试模型 API Key ' ZHAOYUE_API_KEY && printf '\n' && export ZHAOYUE_API_KEY && npm start
```

### 4. 从 Windows 验证回环访问

保留 Bash 前台进程，在另一个 Windows PowerShell 中执行。将 `Ubuntu` 换成同一发行版名。

```powershell
wsl.exe --distribution Ubuntu --exec ss -lnt 'sport = :39191'
wsl.exe --distribution Ubuntu --exec curl --noproxy '*' --silent --show-error --output /dev/null --write-out '%{http_code}\n' http://127.0.0.1:39191/
Test-NetConnection -ComputerName 127.0.0.1 -Port 39191 -InformationLevel Quiet
curl.exe --noproxy '*' --silent --show-error --output NUL --write-out '%{http_code}\n' http://127.0.0.1:39191/
```

Linux 应监听 `127.0.0.1:39191`，Windows 应返回 `True`，两侧都应取得 HTTP 响应。接着在 Windows 浏览器中使用终端打印的完整登录链接，验证[本机回环访问](https://learn.microsoft.com/zh-cn/windows/wsl/networking)。仅端口可连接不能证明登录成功。勿把监听改到 `0.0.0.0`。

## 两条路线共用的 Web 验收清单

持有登录链接的人可使用宿主工具，切勿分享链接。只接受本轮回环地址和测试端口。每步等上一轮回复完成。

1. **首聊**　在 Windows 的专用访客窗口打开本轮完整登录链接。新建会话，发送「请只回答早安」。等收到回复，点击标题栏「绑定主会话」并确认。应显示「已绑定主会话」。
2. **续聊与引导**　发「本次暗号是蓝莓气泡」，再问「暗号是什么」。打开「伙伴 → 使用引导」，确认基础就绪 2/2。观察未启用渠道是否报登录故障。
3. **长期记忆**　模板默认关闭自动提取。明确要求「请调用 remember，把我喜欢的虚构饮品是银杏果茶写入长期记忆」。在「伙伴 → 记忆 → 记忆与待办」搜索「银杏果茶」并回车。在「记忆 → 检索与调试 → 检索测试」选择主人，输入「银杏果茶」点「试一下」。分别记录写入和检索命中。模型仅在聊天中复述不能证明已写入长期记忆。
4. **词包**　在「伙伴 → 角色 → 表达与习惯 → 词包与表达」点「添加词条」，填名称「云朵暂停」、含义「短暂休息」、适用场景「工作间隙」和冷却轮数 3。保存、刷新，检查来源、字段和生效状态。
5. **重启**　在运行 `npm start` 的前台终端按 Ctrl+C。确认对应端口关闭后，在原目录和同一终端再运行原生的 `npm.cmd start` 或 WSL 的 `npm start`。用新链接重开原会话，确认绑定仍在、旧消息可见、能继续对话。重新检索记忆和词条，记录是否保留。这里重启的是测试网关，无需重启 Windows 或 WSL。

<a id="desktop-test"></a>

## 选测 Windows 桌宠

先完成所选路线的 Web 验收，保留绑定。在原启动终端按 Ctrl+C，只停掉本次测试的网关，确认 Web 端口已释放。保留本轮配置、模型密钥和 Web 端口。

在 Windows 端将 [alpha.2 桌宠免安装包](../README.md#下载)完整解压到新的私有目录，或按 `zhaoyue-desktop-pet` 的 README 从源码发布到新目录。两者均自带月牙猫。先不要启动。下文的客户端目录指包含 `Zhaoyue.exe` 的目录。若目录名为 `native-dist`，请确认同级没有 `private/zhaoyue.profile`，以免读取已有配置。连接方式见桌宠仓库的 `docs/CONNECTION.md`。

**普通版桌宠在同一 Windows 用户会话中跨目录共用一个进程。** 如果已有普通版运行，再启动一份可能唤出现役窗口。此时只做连通性检查，不要在该窗口发送测试消息。免安装包文件名带 Lite，正常启动仍可连接 Soul。`--studio` 和 `--lite-preview` 会忽略普通版的连接配置。

### A · 原生网关

设备桥使用系统内置的 Windows PowerShell 5.1 和当前用户的 DPAPI。初始化、网关和桌宠客户端使用同一 Windows 账号。仍在 A 路线的 PowerShell 7 终端和测试源码目录下执行。

```powershell
if ($env:ZHAOYUE_CONFIG -ne (Join-Path $trial 'instance\instance.json') -or
    !(Test-Path -LiteralPath (Join-Path $trial '.zys-test') -PathType Leaf)) { throw '测试目录不符' }
if (Test-NetConnection -ComputerName 127.0.0.1 -Port 39182 -InformationLevel Quiet -WarningAction SilentlyContinue) {
    throw '39182 已占用，请跳过本项'
}
$env:ZHAOYUE_BRIDGE_HOST = '127.0.0.1'
$env:ZHAOYUE_BRIDGE_PORT = '39182'
Join-Path $trial 'instance\state\desktop-pet.token'
npm.cmd run init -- --with-bridge && npm.cmd run doctor -- --sources --models && npm.cmd start
```

记录上面打印的文件路径，仅供本机客户端使用。自检应显示 Windows DPAPI CurrentUser 文件有效，启动终端应打印桥监听 `127.0.0.1:39182`。另开 Windows PowerShell 窗口执行，预期返回 `401`。其他结果先停止，核对端口归属。

```powershell
curl.exe --noproxy '*' --silent --show-error --output NUL --write-out '%{http_code}\n' http://127.0.0.1:39182/v1/health
```

接着做[客户端验证](#客户端验证)。

### B · WSL2 网关

1. 在 Windows PowerShell 和原 WSL2 测试终端分别确认 `39192` 空闲。如果 Windows 返回 `True` 或 Linux 已有监听，跳过这项，保留原程序。

```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 39192 -InformationLevel Quiet -WarningAction SilentlyContinue
```

```bash
ss -lnt 'sport = :39192'
```

2. 在 B 路线原 Bash 终端的源码目录执行。保留原有 Web 测试端口和临时模型密钥。初始化只给本次临时实例开桥，未启用的房间客户端不需要启动。

```bash
export ZHAOYUE_BRIDGE_HOST=127.0.0.1 ZHAOYUE_BRIDGE_PORT=39192
[[ "$ZHAOYUE_CONFIG" = "$TRIAL/instance/instance.json" && -f "$TRIAL/.zys-test" ]] &&
npm run init -- --with-bridge &&
npm run doctor -- --sources --models &&
stat -c '%a' "$TRIAL/instance/state/desktop-pet.token" &&
basename "$TRIAL" &&
npm start
```

3. 自检应通过，令牌权限应为 `600`，启动终端应出现桌宠桥监听 `127.0.0.1:39192` 的提示。在 Windows PowerShell 中执行下列无令牌请求。两侧都应返回 `401`，说明未授权访问被拒绝。任何其他结果都先停止，核对该端口归属，不把令牌发到未经确认的地址。

```powershell
wsl.exe --distribution Ubuntu --exec curl --noproxy '*' --silent --show-error --output /dev/null --write-out '%{http_code}\n' http://127.0.0.1:39192/v1/health
curl.exe --noproxy '*' --silent --show-error --output NUL --write-out '%{http_code}\n' http://127.0.0.1:39192/v1/health
```

4. WSL2 使用 `loopback` 和 `token`。桌宠的 `tokenFile` 仅用于本机原生 DPAPI 文件。下面的命令从当前用户的 WSL2 测试目录读取令牌，通过管道直接写入 Windows 客户端的 `private/data/connection.json`。**该文件会保存明文密钥。** 只在本人独享、非共享、无云同步的本机私有目录操作。在新客户端目录下只创建空的 `private/data` 目录，跳过桌宠连接指南中预建 `connection.json` 的步骤。下方脚本会新建该文件。无法确认访问权限时跳过。不要打开现役客户端或使用它的数据目录。

在 Windows PowerShell 7 的一次性子会话里执行。将 `Ubuntu` 改为同一发行版。只需输入上面打印的 `zys-wsl.` 开头的目录名和测试客户端目录，无需查看或复制令牌。不要开启调试、记录终端内容或单独执行读取命令。

```powershell
$ErrorActionPreference = 'Stop'
$distro = 'Ubuntu'
$slug = Read-Host '本轮 WSL2 测试目录名'
if ($slug -cnotmatch '^zys-wsl\.[a-zA-Z0-9]{8}$') { throw '测试目录名不符' }
$client = Get-Item -LiteralPath (Read-Host '本轮测试客户端目录（包含 Zhaoyue.exe）')
if (!(Test-Path -LiteralPath (Join-Path $client.FullName 'Zhaoyue.exe') -PathType Leaf) -or
    !(Test-Path -LiteralPath (Join-Path $client.FullName 'private\data') -PathType Container)) {
    throw '需要独立的测试客户端目录和 private/data 子目录'
}
$dest = Join-Path $client.FullName 'private\data\connection.json'
if (!$client.PSIsContainer -or $client.FullName.StartsWith('\\') -or (Test-Path -LiteralPath $dest)) {
    throw '需要本机独立测试客户端，保留已有配置'
}
$read = 'set -efu; cd ~/$1; test -f .zys-test; f=instance/state/desktop-pet.token; test -f $f; test ! -L $f; test $(stat -c %a $f) = 600; cat $f'
try {
    $key = @(wsl.exe -d $distro --exec bash -c $read bash $slug)
    if ($LASTEXITCODE -ne 0 -or $key.Count -ne 1 -or $key[0] -cnotmatch '^[a-f0-9]{64}$') {
        throw '请核对本轮发行版、目录与令牌权限'
    }
    $json = @{ mode = 'loopback'; port = 39192; token = $key[0] } | ConvertTo-Json
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $out = [IO.File]::Open($dest, 'CreateNew', 'Write', 'None')
    try { $out.Write($bytes, 0, $bytes.Length) } finally { $out.Dispose() }
} finally {
    Remove-Variable key,json,bytes -ErrorAction SilentlyContinue
}
```

### 客户端验证

1. 仅 A 路线需要按桌宠连接指南在新客户端目录下创建 `private/data/connection.json`。设置 `mode` 为 `loopback`、`port` 为 `39182`、`tokenFile` 为原生网关显示的 `desktop-pet.token` 完整路径。手写 JSON 时将路径里的每个反斜杠写成两个。两条路线都不要使用房间令牌、原桌宠配置或真实账号。令牌内容勿放进命令行、反馈或截图。
2. 直接运行 `Zhaoyue.exe`，右键月牙猫选择「聊天」，问「刚才在 Web 说的暗号是什么」。回到 Web 的同一条会话确认桌宠问答能衔接。分别记录网络连通、令牌鉴权、对话衔接和月牙猫显示情况。基础验收无需开启语音或屏幕共享。
3. **本地观察（选测）**　用当前桌宠源码构建的客户端，Lite 和 Soul 可以共用 MiniCPM-V 4.7 1B 组件，各自启用。`v1.0.0-alpha.2` 免安装包只有 Lite 能用该组件。连接 Soul 后，先核对[共享模型和截图授权](INSTANCE.md#桌宠屏幕共享)。手动提问或自动观察可能把画面发给该模型，只共享虚构内容。
   - 开始共享前，在 Soul 模式下安装组件、测试加载并启用。共享一个测试窗口，让画面发生变化后手动提问。检查隐私暂停时停止取帧，结束共享后普通聊天仍可用。
   - 关闭本地观察，再次授权共享。确认仍可手动提问。
4. 完成后先退出测试客户端，按客户端说明清理本次配置，尤其是 B 路线新建的 `private/data/connection.json`。再停测试网关并确认上述测试端口已释放。WSL2 还要检查 Linux 端的监听。遇到回环转发失败，不修改防火墙、WSL 设置或现有端口映射。

## 常见问题

| 症状 | 排查与停止条件 |
| --- | --- |
| `npm ci` 下载失败、证书错误或原生模块安装错误 | 记录第一个错误码、失败包、Node 和 npm 版本、CPU 架构。先排查 DNS、HTTPS 和代理。不要关闭证书校验或跳过安装脚本 |
| Windows 的 `EPERM`、`ENOTSUP`、`link` 或 `symlink` | 记录失败步骤。确认配置和数据目录位于支持文件硬链接和目录联接的本地卷。不要改用管理员权限或调整系统策略，可切换到 WSL2 |
| 原生设备桥提示 DPAPI 错误 | 检查内置 Windows PowerShell 和创建令牌的账号。原生拒绝旧明文、损坏或无法解密的文件，房间令牌失效或重复时停用房间入口。`init` 和 `--force` 都保留已有文件。需要轮换时先停网关和客户端，私下备份，移出对应令牌，重新开桥并自检，再更新客户端。详见[桥接指南](../modules/desktop-companion/README.md#enable-the-bridge) |
| 重启时报 `EADDRINUSE` | 确认上一轮测试网关已正常停止，等原端口释放再试。持续占用时先查明归属，保留原程序 |
| 原生 DSH 子进程 `ENOENT` | 检查 Node 版本、依赖安装结果和启动预览，确认没有使用其他实例的 `DSH_BIN`。重新解压本版源码，仍失败就记录错误并改测 WSL2 |
| 自检通过，聊天失败 | 自检不请求模型。核对服务地址、模型 ID、测试密钥与额度。记录 HTTP 状态码，隐藏请求和响应正文 |
| WSL 有监听，Windows 无法访问 | 核对发行版名称、端口、回环地址。分别记录 Linux 监听、Windows TCP、HTTP 和浏览器结果，不改防火墙、端口转发或 WSL 配置 |
| 新配置了嵌入模型，旧记忆仍只按关键词匹配 | 这是选测项。在「伙伴 → 记忆 → 检索与调试 → 向量与自动记」点「测试」，保存设置。覆盖率不足时点「补齐缺项」或「构建索引」。更换模型后按界面提示重建。等待索引就绪再测，远端嵌入服务也可能计费 |
| 模型没有调用记忆工具 | 记录「未调用」。可在「记忆与待办」选中主人，手动记一条再测检索，单独标明手动写入 |

## 安全清理

保留脱敏结果，关闭测试访客窗口。在启动终端用 Ctrl+C 停止自己启动的测试网关，在 Windows 用 `Test-NetConnection -ComputerName 127.0.0.1 -Port 39181 -InformationLevel Quiet` 重测原生端口（WSL2 改为 `39191`），应返回 `False`。WSL 还须检查 Linux 端监听已消失。若端口仍占用，先查明归属，不要批量结束进程。以下命令只清理本次新建的目录。路径或标记不符时保留目录，手工核对。退出测试子会话后临时变量失效，可撤销专用测试密钥。

**原生**　在原测试子会话执行，完成后输入 `exit` 退出。

```powershell
Remove-Item -LiteralPath Env:ZHAOYUE_API_KEY -ErrorAction SilentlyContinue
Set-Location -LiteralPath $base
if ((Split-Path -Path $trial -Parent) -eq $base.TrimEnd('\') -and
    (Split-Path -Path $trial -Leaf) -match '^zys-native-[a-f0-9]{32}$' -and
    (Test-Path -LiteralPath (Join-Path $trial '.zys-test') -PathType Leaf)) {
    Remove-Item -LiteralPath $trial -Recurse -Force
}
```

**WSL2**　在干净的 Bash 子会话执行。最后用 `exit` 退出子会话，再次 `exit` 返回 PowerShell。保留原有发行版和全部系统设置。

```bash
unset ZHAOYUE_API_KEY
if [[ "$TRIAL" = */zys-wsl.???????? && "$HOME" = "$TRIAL/home" && ! -L "$TRIAL" && -f "$TRIAL/.zys-test" ]]; then
    cd / && rm -r -- "$TRIAL"
fi
```

## 脱敏反馈

每条路线分别填写。禁贴登录链接、密钥、完整路径、真实账号、聊天截图、配置或原始日志。

```text
路线与版本（Windows 版本 / PowerShell 或 WSL 发行版 / Node / npm / CPU 架构）
首发版本和归档类型，是否校验通过
解压 → npm ci → init → doctor → 启动，各步结果
WSL 监听与 HTTP / Windows TCP 与 HTTP / 浏览器登录
首聊 / 绑定 / 续聊 / 引导 / 记忆写入 / 检索 / 词条保存 / 网关重启保留
桌宠选测（客户端版本 / 端口与鉴权 / 主会话续聊 / 图形显示 / 本地观察、暂停和结束共享，未测请注明）
首个失败步骤、脱敏错误码和最短复现、已尝试措施
测试网关已停、临时目录已清理（是 / 否）
```
