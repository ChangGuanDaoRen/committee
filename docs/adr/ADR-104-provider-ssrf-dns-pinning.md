# ADR-104：Provider SSRF 与 DNS Pinning

- 状态：已实施（POC-12.1）
- 日期：2026-12-24

## 决策

生产 Provider 必须显式 `allowedHosts`；解析全部 A/AAAA，拒绝私有/保留/混合地址；
连接固定已验证 IP，TLS 仍校验原 Hostname；禁止重定向、UserInfo、Fragment 和
任意 path。test_only 仅允许回环 HTTP 与 requestOverride。
