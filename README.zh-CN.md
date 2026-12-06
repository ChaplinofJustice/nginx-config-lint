# nginx-config-lint

纯前端（浏览器端）运行的 **Nginx / Apache 配置静态体检引擎**。粘贴配置文本即可本地检查语法错误、已废弃指令、安全隐患与语义陷阱——**不上传、不联网、不执行配置**。

> [English README](./README.md) | 中文版

## 在线试用（官方实例）

> 👉 **https://www.iyunwei.com/zh-CN/t/nginx-lint/** ← 直接粘贴配置试用，无需安装

## 能力

- **词法/结构解析**：手写 tokenizer，正确处理注释（`#` 与 `/* */`）、单双引号转义、多行字符串；nginx 与 Apache 两种 flavor
- **~60 条规则**，六大类：
  - `syntax` — 上下文错误、漏分号、未闭合块、重复 server_name 等
  - `deprecated` — 按 nginx 版本收敛（`listen ... http2` 在 1.25.1+ 才弃用，`ssl on` 在 1.15.0+）
  - `security` — alias 目录穿越（全场景）、add_header 继承陷阱、弱 SSL、隐藏文件暴露等
  - `performance` — gzip/sendfile/缓存头缺失、worker_connections 等
  - `semantics` — proxy_pass 四象限路径拼接、if is evil、rewrite 循环等
  - `conflict` — 重复配置块、模板残留 server
- **Gixy 对齐**：alias 穿越检测与 add_header 继承检测判定逻辑对齐 [Gixy](https://github.com/yandex/gixy)（Yandex 出品，业界标杆）：exact location（`= `）豁免、regex location 降级提示、`^~` 前缀纳入穿越检测、add_header 差集只对 5 个关键响应头计算
- **修复示例**：每条规则附「错误写法 → 正确写法」对比；一键修复（`nginx-config-edit.mjs`）
- **协作**：ICE 通道多人实时协同编辑（`nginx-config-collab.mjs`）
- **报告**：HTML / Markdown / JSON 三种导出（`nginx-config-report.mjs`）

## 快速开始

```bash
# 五个模块零依赖，Node 18+ 直接跑测试
node scripts/test-nginx-lint.mjs   # 180 项断言
```

浏览器集成：五个 `src/lib/nginx-config-*.mjs` 模块**零 import、零 DOM 依赖**（纯函数），`lintConfig(text, { flavor, version })` 返回结构化 issues（含行号、原文、修复示例）。

```js
import { lintConfig } from './src/lib/nginx-config-lint.mjs';
const result = lintConfig(nginxConfText, { flavor: 'nginx', version: '1.22.0' });
// result.issues[] → { code, severity, category, line, column, params, original, fix }
```

## 模块结构

| 模块 | 职责 |
|---|---|
| `nginx-config-lint.mjs` | 解析器 + 规则引擎（核心） |
| `nginx-config-view.mjs` | 语法高亮视图模型 |
| `nginx-config-edit.mjs` | 一键修复 / 复杂度分析 / 自定义规则 |
| `nginx-config-report.mjs` | HTML / Markdown / JSON 报告导出 |
| `nginx-config-collab.mjs` | ICE 实时协作通道 |

## 能力边界（如实声明）

静态体检，**不是 `nginx -t` 的替代品**：不加载上层配置、不展开 include 内容、不感知模块编译情况。版本由调用方传入，用于弃用与兼容判断。

## 贡献

欢迎所有人提交代码：新规则、解析器边界 case、文档、翻译，任何能让引擎更好的东西都欢迎。

两种贡献方式：

- **代码**：向 `main` 提 PR。模块保持零依赖、零 DOM；提交前跑 `node scripts/test-nginx-lint.mjs`（180 项断言）。
- **错报 / 漏报**：开 issue，附上配置片段、触发的规则 code（或本应触发却没触发的规则）、你的预期行为。一个 issue 只聚焦一条规则。

维护承诺：**所有错报/漏报 issue 将在 7 个工作日内处理——要么修复规则，要么说明原因。** PR 合并同样在这个窗口内。

## 许可证

**收入门槛许可证**（见 [LICENSE](./LICENSE)）：年收入低于 **1000 万美元**的企业或个人可免费商用（含嵌入产品）；超过门槛或需超范围使用，须事先取得版权方（爱运维 / iyunwei.com）书面许可。

规则逻辑参考：alias 穿越与 add_header 继承两组规则的判定逻辑对齐 Gixy（Apache-2.0），未包含其源码。

---

Copyright (c) 2026 iyunwei.com (爱运维)
