# DSH 主循环扩展 v1

本项目在原生 DSH 循环里增加三个介入时机。补丁对应 npm 锁定的 `@deepseek-ai/dsh` 和 `@deepseek-ai/dsh-agent-loop` 版本 `0.4.0-rc.2`，由项目自行维护。上游许可见 [LICENSE-DSH](LICENSE-DSH)。

## 安装与排错

在独立源码目录执行以下命令。首次安装按[快速开始](../../README.md)在自检前初始化。使用已有实例时，让 `doctor` 读取计划启用的实例配置。

```sh
npm ci
npm run loop:check
npm run doctor -- --sources --models
```

安装成功时可见 `[OK] DSH 0.4.0-rc.2 · 主循环扩展 v1`。

- `postinstall` 只处理项目内的 `node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js`。[安装器](loop.mjs)从本地 CLI 解析依赖，检查版本、真实路径和原文件 SHA-256，应用[补丁](agent-loop.patch)并核对结果 SHA-256，最后用同目录临时文件替换。已经匹配时不重写。无需全局 DSH、额外加载器或系统补丁命令。
- `loop:check` 只读检查项目内的安装。`init`、`doctor` 和 `start` 会在启动宿主前核对实例指定的 `DSH_APP_DIR` 和 `DSH_HOST_MODULES`。自定义 `DSH_BIN` 包装器必须启动这份宿主，文件检查无法推断包装器的行为。插件也会在请求开始时核对接口版本。
- 跳过安装脚本、混用不同版本或文件被覆盖时，请在新的源码目录按锁文件重新执行 `npm ci`。若仍失败，请保留首条报错和版本信息，检查安装策略及外部宿主路径。不要修改校验值强行通过。
- 切换前保存原源码、原依赖和停写后的实例备份。回退时停止新进程，切回成套的原源码和依赖，再按[升级说明](../../docs/MIGRATION.md)检查状态。避免两个网关同时使用一份实例，也不要在运行目录里单独撤掉补丁。

## 调用约定

| 时机 | 宿主保证 | 昭玥行为 |
| --- | --- | --- |
| `agent/request` | 每次尝试提供独立的 `attempt`。仅在本次事件返回前允许一次 `attempt.register(prepare, project?)` | [请求适配器](../../packages/soul-core/lib/loop-request.js)收集路由、历史和画面处理函数。同一职责重复注册会报错 |
| 接纳输入后、调用模型前 | `project(request)` 同步返回消息数组。新数组和消息会冻结，保留原信号、工具、配置与请求标记 | 先整理历史，再检查桌宠授权并加入临时画面，最后据此计算缓存位置。临时画面不会写进会话 |
| `agent/step-settling` | 工具结果收尾后、`step/end` 前同步通知一次，含 `agent`、`turn` 和 `step`。宿主不等待异步工作 | [压缩插件](../../packages/owner-compaction/index.mjs)同步写入必要的草稿修正。观察者故障会记警告，步骤仍然关闭 |

桌宠通过 `plan.prepareEvidence` 在准备阶段按实际选型异步核对备用模型和授权。投影仍同步执行，临时读图权限仅供这次尝试。

`prepare(llm, seed, signal)` 返回这次调用的句柄。DSH 仍校验基础选型，按实际句柄记录请求头和用量。请求头会影响后续模型选择，临时覆盖的恢复仍由[订阅路由](../../packages/soul-core/lib/siwc-routing.js)负责。新尝试即使沿用同一信号也必须重新注册。没有注册时执行原生准备流程。接管后抛错或投影无效会终止本次调用，避免宿主自动改用原模型发送。昭玥明确安排的适配器中间件和三级回退继续生效。

## 更新 DSH 时

1. 保留已验收版本。在独立副本取得新依赖，检查上游是否已有等效接口。安装脚本被禁用的研究副本不能直接运行实例。
2. 核对事件传递、模型校验、消息冻结、请求标记、工具清理、重试和步骤关闭的顺序。若仍需要补丁，基于新宿主生成最小差异，独立审阅原件与结果后更新版本和两端摘要。
3. 从空依赖目录执行 `npm ci` 和 `npm test`。快速复核可运行 `node --test scripts/test-dsh-loop.mjs packages/soul-core/test/loop-request.mjs`。再按[实例验收](../../docs/INSTANCE-ACCEPTANCE.md)检查 Web、新旧版本冷启恢复、补话撤回和桌宠共享结束。
