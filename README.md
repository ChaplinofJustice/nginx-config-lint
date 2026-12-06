# nginx-config-lint

A **browser-side static health-check engine for Nginx / Apache configuration files**. Paste a config and get syntax errors, deprecated directives, security issues and semantic pitfalls checked **locally — nothing is uploaded, nothing is fetched, nothing is executed**.

> [中文文档](./README.zh-CN.md) | English

## Live demo (official instance)

> 👉 **https://www.iyunwei.com/zh-CN/t/nginx-lint/** ← paste a config and try it, no install needed

## What it does

- **Lexer / structure parsing**: hand-written tokenizer that correctly handles comments (`#` and `/* */`), quote escaping and multi-line strings; supports both `nginx` and `apache` flavors
- **~60 rules** in six categories:
  - `syntax` — wrong context, missing semicolons, unclosed blocks, duplicate `server_name`, etc.
  - `deprecated` — version-aware (e.g. `listen ... http2` is only deprecated from 1.25.1+, `ssl on` from 1.15.0+)
  - `security` — alias path traversal (all scenarios), `add_header` inheritance trap, weak SSL, hidden-file exposure, etc.
  - `performance` — missing gzip/sendfile/cache headers, `worker_connections`, etc.
  - `semantics` — `proxy_pass` four-quadrant path concatenation, `if is evil`, rewrite loops, etc.
  - `conflict` — duplicate blocks, template leftover servers
- **Gixy-aligned**: the alias traversal and `add_header` inheritance checks follow the detection logic of [Gixy](https://github.com/yandex/gixy) (Yandex's industry-standard analyzer): exact locations (`= `) are exempt, regex locations get a downgraded hint, `^~` prefix locations are covered by traversal checks, and `add_header` diffs are computed only against 5 key response headers
- **Fix samples**: every rule ships with a "bad → good" example; one-click fixes (`nginx-config-edit.mjs`)
- **Collaboration**: ICE-based multi-user real-time co-editing (`nginx-config-collab.mjs`)
- **Reports**: HTML / Markdown / JSON export (`nginx-config-report.mjs`)

## Quick start

```bash
# Zero-dependency modules, runs on Node 18+
node scripts/test-nginx-lint.mjs   # 180 assertions
```

Browser integration: the five `src/lib/nginx-config-*.mjs` modules are **zero-import, zero-DOM** (pure functions). `lintConfig(text, { flavor, version })` returns structured issues (line, original text, fix sample).

```js
import { lintConfig } from './src/lib/nginx-config-lint.mjs';
const result = lintConfig(nginxConfText, { flavor: 'nginx', version: '1.22.0' });
// result.issues[] → { code, severity, category, line, column, params, original, fix }
```

## Module layout

| Module | Responsibility |
|---|---|
| `nginx-config-lint.mjs` | Parser + rule engine (core) |
| `nginx-config-view.mjs` | Syntax-highlighted view model |
| `nginx-config-edit.mjs` | One-click fixes / complexity analysis / custom rules |
| `nginx-config-report.mjs` | HTML / Markdown / JSON report export |
| `nginx-config-collab.mjs` | ICE real-time collaboration channel |

## Scope limits (stated honestly)

A static health check — **not a replacement for `nginx -t`**: it does not load upper-level configs, does not expand `include` contents, and does not know which modules were compiled in. The version is supplied by the caller for deprecation/compatibility checks.

## Contributing

Everyone is welcome to contribute — new rules, parser edge cases, docs, translations, anything that makes the engine better.

Two ways to contribute:

- **Code**: open a PR against `main`. Keep the modules zero-dependency and DOM-free, and run `node scripts/test-nginx-lint.mjs` (180 assertions) before submitting.
- **False positives / missed detections (错报 / 漏报)**: open an issue with the config snippet, the rule code that fired (or the one that should have fired), and what you expected. One rule per issue, please.

Maintenance commitment: **every reported false positive or missed detection gets reviewed within 7 working days — either the rule is fixed, or the behavior is explained.** PRs are merged in the same window.

## License

**Revenue-threshold license** (see [LICENSE](./LICENSE)): free commercial use — including embedding in products — for individuals and companies with annual revenue **below USD 10 million**; above the threshold, or for any use beyond the granted scope, prior **written permission** from the copyright holder (爱运维 / iyunwei.com) is required.

Rule logic reference: the alias traversal and `add_header` inheritance rules follow Gixy's detection logic (Apache-2.0); no Gixy source code is included.

---

Copyright (c) 2026 iyunwei.com (爱运维)
