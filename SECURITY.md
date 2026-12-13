# 安全策略 (Security Policy)

## 漏洞反馈

如发现影响自托管部署的安全问题（例如鉴权绕过、SSRF、XSS、路径穿越或敏感信息泄露），请勿直接在公开 Issue 中贴出可复现的攻击载荷，请通过 GitHub Security Advisories（私有漏洞报告）联系维护者。

## 自托管安全基线

- **必须设置强 `ADMIN_TOKEN`**：通过 `.env` 配置至少 32 字节随机串（如 `openssl rand -hex 32`），切勿提交 `.env` 到代码仓库。
- **反向代理与 HTTPS**：公网部署时请置于 HTTPS 反向代理或 CDN 之后，确保管理员与用户同步 Cookie 启用安全传输。
- **受限访问场景**：小范围共享时可在 `/admin` 开启「邀请码门禁」，阻断未授权匿名访问书库接口。
- **上传与外部请求**：服务端已对 WebDAV/S3 与 TTS 自定义地址启用内网/回环 IP（SSRF）拦截，EPUB 章节渲染会剥离危险标签与事件属性；升级时请保持 `npm run check` 门禁通过。
