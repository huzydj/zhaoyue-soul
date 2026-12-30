# 安全报告与实例边界

公开 Issue 适合讨论可用虚构数据复现的常规使用问题。涉及访问凭据、私人内容、身份验证或越权的问题请私下报告。

## 如何私下报告

1. 在项目的 GitHub 仓库打开 **Security → Advisories → Report a vulnerability**，提交私密报告。请提供版本或提交号、受影响的入口、最小复现步骤和预期行为。用测试账号或模拟数据说明。
2. 如果没有这个按钮，请在公开 Issue 中选择「功能建议」，在标题和两个必填文本框中均填写「请启用私密报告」。等渠道可用后再提交详情。请勿在公开 Issue、PR、讨论或附件中描述敏感细节。
3. 如果凭据已经公开，请先在相应服务撤销或更换凭据。报告中只写凭据类型和影响范围。

**请勿附上** 带登录参数的 Web 地址、令牌、二维码、完整配置、原始日志、聊天记录、屏幕内容、声纹、浏览器资料或备份。即使使用私密报告，也只提交处理问题所需的最少信息。

## 部署与贡献

- Web 登录链接可以访问宿主工具。请保留回环监听，按[实例指南](docs/INSTANCE.md)配置可信访问。只加载可信扩展。
- 配置、凭据、数据库和个人素材存放在独立的私有实例目录。建议实例目录权限为 `0700`，凭据文件为 `0600`。
- 修改入口、扩展或投递逻辑前，请阅读[权限边界](docs/ARCHITECTURE.md#主人入口与实际权限)。同一主会话里的不同来源可有不同执行权限。
- 日常检查使用 `npm run sanitize-check`。发布前按[验收清单](docs/INSTANCE-ACCEPTANCE.md#2-发布内容检查)检查最终文件、媒体、历史和提交身份。实例专用检查词表只留在维护者本机。

## Reporting privately

Use **Security → Advisories → Report a vulnerability** on the GitHub repository. If unavailable, select the **功能建议** (feature request) issue form. Enter only “Please enable private reporting” in the title and both required fields. Wait for the private channel before sharing details. Include the affected version, component, impact and minimal reproduction using synthetic data. Omit credentials, login URLs, raw logs, conversations, recordings and backups. Revoke exposed credentials at the issuing service.
