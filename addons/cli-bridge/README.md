# @zhaoyue-soul/addon-cli-bridge

可选的主人专用插件。工具 `codex_task` 支持派发 Codex 或 Antigravity 任务、查询进度、取消和独立重启。默认只读，允许写入时须明确使用 `workspace-write`。后台任务最多同时运行两项。

## 在私有实例中启用

执行任务的系统用户须能运行所选 CLI，且已在对应账号下完成登录。把以下片段合并到 `ZHAOYUE_CONFIG` 指向的私有 JSON，替换示例目录和服务名。按[实例说明](../../docs/INSTANCE.md)执行 `npm run init`、`npm run doctor`，再启动实例。

```json
{
  "addons": {
    "cli-bridge": {
      "toolName": "codex_task",
      "allowedRoots": ["/srv/projects"],
      "defaultCwd": "/srv/projects/example",
      "codexBin": "codex",
      "agyBin": "agy",
      "serviceName": "zhaoyue-soul.service"
    }
  }
}
```

`toolName` 可省略，默认是 `codex_task`。改名时请使用当前实例中唯一的工具名。网关通过 `cli` 角色关联提示词，仍会验证当前主人会话和来源。改名不改变目录白名单、读写模式或重启条件。

- `allowedRoots` 和 `defaultCwd` 可相对实例 JSON 所在目录填写。默认允许本项目根目录，默认工作目录为首个允许目录。也可设 `ZHAOYUE_CLI_ALLOWED_ROOTS`（多个目录用冒号分隔）和 `ZHAOYUE_CLI_DEFAULT_CWD`。工具会核对工作目录的实际路径，拒绝通过符号链接或 `..` 越界。
- `codexBin` 和 `agyBin` 可用绝对路径，或使用运行器能在 `PATH` 找到的命令名。环境变量为 `CODEX_BIN` 和 `AGY_BIN`。运行器沿用启动实例的 Node。Antigravity 还需 Linux Landlock、`/usr/bin/setpriv` 和当前用户的 `~/.gemini/antigravity-cli`，隔离失败会停止派发。请确认 `/usr/bin/setpriv --help` 列出 `--landlock-access` 和 `--landlock-rule`，且内核实际允许启用 Landlock。Debian 13 的 util-linux 2.41.5 已通过隔离测试。Ubuntu 24.04 的 2.39.3 缺少这两个选项，不能派发 Antigravity 任务，Web 主聊不受影响。
- 只允许可信主人使用，尤其是写入和重启权限。工作目录白名单只约束任务起始目录。请单独核对 CLI 自身的沙箱、可读文件、账号权限和网络访问范围。不要把密钥写进任务描述。

## 重启与检查

`restart_self` 独立执行重启。派发开发任务时设置 `restart_fish_soul=true`，只会在可写任务成功后重启。默认使用 `systemd-run --user` 单独运行任务。系统没有该程序或配置 `useSystemdRun: false` 时使用分离子进程，此时重启父服务可能一并结束任务。临时单元启动结果不明确时，先查询任务状态，避免重复派单。

| 配置 | 实际检查 |
| --- | --- |
| `serviceName`，默认 `zhaoyue-soul.service` | 调用 `systemctl --user restart`，确认同名用户单元为 `active`。仅凭单元状态无法确认应用已就绪。 |
| 可选的 `runnerEnv.CODEX_BRIDGE_RESTART_CMD` | 由维护者指定重启命令，经 `bash -c` 执行。该命令替代默认的 systemd 操作，使用绝对路径或配置好 `PATH`，不依赖登录脚本。 |
| 可选的 `healthUrl` | 在上述操作成功后用 GET 探测可信的 HTTP(S) 地址，等待约 25 秒，只接受 2xx，禁止跳转。未配置时跳过 HTTP 检查。 |

服务名兼容 `ZHAOYUE_SOUL_SERVICE` 和 `FISH_SOUL_SERVICE`。探测地址优先取 `healthUrl`，其次为 `runnerEnv` 内和宿主环境中的 `ZHAOYUE_SOUL_HEALTH_URL` 或旧名 `FISH_SOUL_HEALTH_URL`。显式设置 `healthUrl` 为空字符串可以关闭探测。请使用专门的无凭据健康端点。命令错误输出和探测地址不会随重启结果回传。

## 回执和任务文件

派单和独立重启都需要网关本轮核实的主人身份及原会话绑定。主人 QQ 私聊、B 站私信按原渠道回复，Web 和本机任务留在原会话。群聊、访客和房间语音无法派单。

任务文件和日志保存在 `$DSH_HOME/fish-soul/codex-jobs/`。只有实例网关负责回传，运行器不会另行发信。网关关闭、暂停或忙碌时要等其恢复。若服务无法恢复，请在本机查看任务文件。失效绑定和缺少绑定证据的历史记录会标为 `deliveryStatus: "stale"`，停止自动重投。

已核实主人仍可跨端执行 `status` 和 `cancel`。任务文件可能含提示、终端输出和路径。实例更换主人前，应先结束旧任务，妥善保管旧实例目录，给新主人使用独立的私有状态目录。
