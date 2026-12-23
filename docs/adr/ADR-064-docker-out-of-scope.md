# ADR-064：Docker 继续不属于本阶段范围

- 状态：已实施（POC-11）
- 日期：2026-12-23

## 决策

POC-11 不安装、不调用、不测试、不扩展 Docker；不修改既有 Docker 源码/测试/workflow。
Docker 相关失败如实保留并单列，不计入本阶段成功。

## 理由

本机没有 Docker；把 Docker 混进验收会制造「全绿」假象。
