# 整实例加密备份与隔离恢复

内置记忆备份适合取回单库。要恢复完整实例，还需要原始会话、投递回执、附件、工作区、私有插件、账号状态、角色资源和相配的源码。`scripts/recovery.py` 用于 Linux，默认布局为实例目录下的 `instance.json` 和 `state/`。需要 Python 3.11+、Node 24、age 与 zstd。脚本只负责本机归档和校验，异地存储、保留期限和告警由部署者选择。

## 配置备份

在私有实例目录保存 `recovery.json`。以下例子使用与实例同级的源码目录。先在独立位置备妥可解密的 age 身份，收件人文件每行一个公钥，至少有一个收件人对应验收身份。将一份可用的恢复身份和可信脚本另外离线保管。身份不得进入备份或公开仓。

```json
{
  "source": "../zhaoyue-soul",
  "spool": "~/.local/share/companion-recovery",
  "recipients": "~/.config/companion-recovery/recipients.txt",
  "identity": "~/.config/companion-recovery/recovery.agekey",
  "external": {},
  "exclude": [],
  "required": ["state/.zhaoyue-instance", "state/profiles/web/package.json"]
}
```

- 备份目录 0700，身份与私有配置 0600。路径相对 `recovery.json` 解析，支持 `~/`。源码、实例、备份库彼此分开。只使用自己信任的配置与程序。
- `external` 将归档内相对名称映射到额外的普通文件，例如服务单元、实例外的声纹模板。只列确有恢复需要的文件。`required` 中缺少任何实例文件都会中止备份。`exclude` 是实例内的精确相对文件或目录名，不支持通配符。
- 源码归档跳过 Git 元数据、依赖安装树和本机生成目录。实例保留数据库、WAL、当前登录、插件、设置、工作区和资源。排除可再生成的 SHM、指定虚拟环境、试录、房间运行时入口和可重建的 profile 包链接。其余遇到软链接或特殊文件时停止。独立存储驱动、外部服务、大模型、授权素材和宿主依赖的安装来源。
- 复制前后逐项核对目录清单和文件签名。在线持续写入会让这一轮失败，保留原有包。多进程有跨文件业务事务时，在停写窗口生成检查点。需要临时明文空间，使用本人独占的文件系统并留足余量。

```sh
# 从私有实例目录执行
umask 077
tool=../zhaoyue-soul/scripts/recovery.py
python3 -IB "$tool" backup --config recovery.json
python3 -IB "$tool" backup --config recovery.json --daily
python3 -IB "$tool" health --config recovery.json
```

手动包和日包互相独立。`--daily --cutoff 23:15` 将每天本地时间 23:15 到次日 23:15 归为同一窗口，重跑校验已有日包，不能覆盖同名存档。备份先做严格快照检查，再以 age 加密两个层次，最后解密至临时目录，逐文件比对清单、大小、SHA-256 和数据库。两层都含私有数据，使用同一收件人集，任一有效身份都能解开整包。仅转移验收后的 `.tar.zst.age` 密文，另行保存可信摘要。`.json` 回执是发布完成标记。

`health` 校验本机最新日包的摘要和年龄，超过 30 小时、存在缺口或待恢复标记时返回失败。`review` 指需要人工核对的业务状态，可包含正常排程。`gaps` 指引用缺口。对已有缺口的历史快照仍保留救援副本。日包回执不能证明异地交付，需单独核验备份目标和回读结果。

## 演练恢复

在无网络、无设备、无法访问现役状态的独立目录使用可信脚本。若仅剩备份包和独立脚本，可先省略 `--audit` 解包校验，再用可信源码执行严格检查。不要自动执行归档里的文件。

```sh
# ARCHIVE 是密文，DIGEST 取自单独保管的可信回执，RESTORED 必须尚不存在
umask 077
python3 -IB scripts/recovery.py restore --archive "$ARCHIVE" --identity "$IDENTITY" \
  --to "$RESTORED" --sha256 "$DIGEST" --audit
node scripts/check-snapshot.mjs --from "$RESTORED/instance/state" --strict \
  --baseline "$RESTORED/audit.json"
```

1. 查看 `OFFLINE.json`、`audit.json`、`snapshot.json`，复核时间点和账号归属。原 `restore-pending.json` 会被隔离到 `external/quarantine/`。核对未确认发送、定时任务、未完成导入、浏览器登录和主会话。不要整批重发。
2. 向新的同级目录还原 `source/` 与 `instance/`。核对源码、插件和设备资源，再按锁文件安装依赖。重建外部服务和运行时。路径变化时，按[迁移说明](MIGRATION.md)重新定位会话及 profile。单纯挪目录不能更新 DSH 的路径索引。
3. 两个 `.zhaoyue-offline` 文件分别位于实例和 `state/` 根目录。标准启动器允许 `init`、`doctor` 和 `--print-cmd`，拒绝实际启动。此标记不能隔离裸 DSH、直接运行的脚本、宿主服务或网络。演练期间保持外部隔离。
4. 正式接管前停旧写端，保存回滚点，复核同一时点的快照并确认只有一套实例会处理消息。由维护者显式解除两个标记，再按依赖关系启动。确认网关、语音、显示与备份健康后再恢复定时任务。
