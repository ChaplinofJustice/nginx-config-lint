/**
 * test-nginx-lint.mjs — Nginx/Apache 配置校验引擎的回归测试。
 * 独立脚本（npm run test:nginx），不并入 test-unit.mjs，避免模板字符串与
 * 配置原文的转义互相污染。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lintConfig, mergeFiles, listRules, RULE_META, sortIssues, groupByCategory, scoreOf, SEVERITY_WHITELIST } from '../src/lib/nginx-config-lint.mjs';
import { formatConfig, parseIgnores, presetDisabledRules, planFix, applyFixes, analyzeComplexity, parseCustomRules } from '../src/lib/nginx-config-edit.mjs';
import { nextClock, remoteIsNewer, parseIceInput, buildIceServers, analyzeSdp, splitCode, joinCode, newSessionId, encodeTicket, decodeTicket, diffLines, mergeRemote, buildPayload, parsePayload } from '../src/lib/nginx-config-collab.mjs';
import { reportHtml, reportMarkdown, reportJson, reportFilename, buildReport } from '../src/lib/nginx-config-report.mjs';

let pass = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
  } catch (e) {
    console.error('FAIL:', name);
    throw e;
  }
}

const codes = (src, flavor = 'nginx') => lintConfig(src, { flavor }).issues.map((i) => i.code);
const has = (src, code, flavor = 'nginx') => codes(src, flavor).includes(code);
const page = (body) => '<VirtualHost *:80>\n' + body + '\n</VirtualHost>\n';

// ---------- 词法 / 结构错误 ----------
t('空输入返回 empty', () => {
  const r = lintConfig('   ');
  assert.equal(r.empty, true);
  assert.equal(r.issues.length, 0);
});

t('未闭合的花括号', () => {
  assert.ok(has('http { server { listen 80; }', 'syntax.unclosed-block'));
});

t('多余的右花括号', () => {
  assert.ok(has('http { server { listen 80; } } }', 'syntax.unexpected-close'));
});

t('未闭合的引号', () => {
  assert.ok(has('http { server_name "a.com; }', 'syntax.unterminated-quote'));
});

t('注释内容不参与解析', () => {
  assert.ok(!has('http {\n # location / { } }\n server { listen 80; }\n}', 'syntax.unexpected-close'));
});

t('正常配置不报语法错误', () => {
  const src = 'user nginx;\nevents { worker_connections 1024; }\nhttp {\n  server {\n    listen 80;\n    location / { root /var/www; }\n  }\n}';
  assert.deepEqual(codes(src).filter((c) => c.startsWith('syntax.')), []);
});

t('location 不能直接放在 http 下', () => {
  assert.ok(has('http { location / { root /x; } }', 'syntax.wrong-context'));
});

t('server 不能放在 server 里', () => {
  assert.ok(has('http { server { server { listen 80; } } }', 'syntax.wrong-context'));
});

t('漏写分号（块头前残留上一句）', () => {
  assert.ok(has('http {\n  server {\n    listen 80\n    location /a/ { root /x; } }\n}', 'syntax.missing-semicolon'));
});

t('同一行两条指令漏分号', () => {
  assert.ok(has('http {\n server {\n  autoindex on location /a { root /x; } }\n}', 'syntax.missing-semicolon'));
});

t('正常的 location 一行写法不误报漏分号', () => {
  const src = 'http {\n server {\n  location /a/ { alias /x/; }\n  location /b/ {\n   root /y;\n  }\n }\n}';
  assert.deepEqual(codes(src).filter((c) => c.startsWith('syntax.')), []);
});

t('表外未知指令不报错（第三方模块）', () => {
  assert.ok(!has('http { server { location / { fancy_module_thing on; } } }', 'syntax.wrong-context'));
});

// ---------- 弃用 ----------
t('listen ... http2 已弃用', () => {
  assert.ok(has('http { server { listen 443 ssl http2; } }', 'deprecated.http2-listen'));
});

t('http2 on 新写法不报弃用', () => {
  assert.ok(!has('http { server { listen 443 ssl; http2 on; } }', 'deprecated.http2-listen'));
});

t('listen ... ssl on 已弃用', () => {
  assert.ok(has('http { server { listen 443 ssl on; } }', 'deprecated.ssl-on'));
});

t('http2_idle_timeout 已弃用', () => {
  assert.ok(has('http { http2_idle_timeout 3m; }', 'deprecated.http2-idle-timeout'));
});

// ---------- 安全 ----------
t('autoindex on', () => {
  assert.ok(has('http { server { location /dl/ { autoindex on; } } }', 'security.autoindex-on'));
});

t('autoindex off 不报', () => {
  assert.ok(!has('http { server { location /dl/ { autoindex off; } } }', 'security.autoindex-on'));
});

t('TLS 站点缺 HSTS', () => {
  assert.ok(has('http {\n server {\n  listen 443 ssl;\n  ssl_certificate a;\n  ssl_certificate_key b;\n }\n}', 'security.missing-hsts'));
});

t('配了 HSTS 就不报缺失', () => {
  const src = 'http {\n server {\n  listen 443 ssl;\n  ssl_certificate a; ssl_certificate_key b;\n  add_header Strict-Transport-Security "max-age=31536000" always;\n }\n}';
  assert.ok(!has(src, 'security.missing-hsts'));
});

t('HSTS 没有 always', () => {
  const src = 'http { server { add_header Strict-Transport-Security "max-age=63072000"; } }';
  assert.ok(has(src, 'security.add-header-without-always'));
});

t('弱协议 SSLv3/TLSv1', () => {
  assert.ok(has('http { server { ssl_protocols SSLv3 TLSv1.2; } }', 'security.ssl-protocols-weak'));
});

t('TLSv1.2 + 1.3 不报弱协议', () => {
  assert.ok(!has('http { server { ssl_protocols TLSv1.2 TLSv1.3; } }', 'security.ssl-protocols-weak'));
});

t('弱密码套件', () => {
  assert.ok(has('http { server { ssl_ciphers HIGH:RC4:3DES; } }', 'security.ssl-ciphers-weak'));
});

t('server_tokens on', () => {
  assert.ok(has('http { server { server_tokens on; } }', 'security.server-tokens-on'));
});

t('deny all 之后又写 allow（顺序反了）', () => {
  assert.ok(has('http { server { location /x { deny all; allow 10.0.0.0/8; } } }', 'security.deny-all-except'));
});

t('allow 在 deny all 之前不报', () => {
  assert.ok(!has('http { server { location /x { allow 10.0.0.0/8; deny all; } } }', 'security.deny-all-except'));
});

t('.git 目录未封禁', () => {
  assert.ok(has('http { server { location ~ /\\.git/ { return 404; } } }'.replace('return 404;', 'root /x;'), 'security.svn-git-exposed'));
});

t('.git 已 deny 不报', () => {
  assert.ok(!has('http { server { location ~ /\\.git/ { deny all; } } }', 'security.svn-git-exposed'));
});

// ---------- 语义：proxy_pass ----------
t('location /api/ + proxy_pass 无 URI 不报（URI 原样透传）', () => {
  assert.ok(!has('http { server { location /api/ { proxy_pass http://up; } } }', 'semantics.proxy-pass-trailing-slash'));
});

t('location /api/ + proxy_pass 带非斜杠结尾 URI', () => {
  assert.ok(has('http { server { location /api/ { proxy_pass http://up/app; } } }', 'semantics.proxy-pass-trailing-slash'));
});

t('location /api/ + proxy_pass 带斜杠结尾 URI 不报', () => {
  assert.ok(!has('http { server { location /api/ { proxy_pass http://up/app/; } } }', 'semantics.proxy-pass-trailing-slash'));
});

t('正则 location 里 proxy_pass 带 URI', () => {
  assert.ok(has('http { server { location ~ \\.php$ { proxy_pass http://up/x; } } }', 'semantics.proxy-pass-uri-ignored'));
});

t('proxy_pass 用了变量不判定', () => {
  assert.deepEqual(
    codes('http { server { location /p/ { proxy_pass http://$backend/app; } } }').filter((c) => c.startsWith('semantics.proxy')),
    [],
  );
});

// ---------- 语义：其它 ----------
t('location 里 rewrite 缺 flag', () => {
  assert.ok(has('http { server { location /a/ { rewrite ^/a/(.*)$ /$1; } } }', 'semantics.rewrite-in-location-missing-flag'));
});

t('rewrite 带 break 不报', () => {
  assert.ok(!has('http { server { location /a/ { rewrite ^/a/(.*)$ /$1 break; } } }', 'semantics.rewrite-in-location-missing-flag'));
});

t('location 以 / 结尾但 alias 没有', () => {
  assert.ok(has('http { server { location /img/ { alias /var/www/img; } } }', 'semantics.alias-trailing-slash'));
});

t('正则 location 里用 alias 提示', () => {
  assert.ok(has('http { server { location ~ \\.jpg$ { alias /var/www/; } } }', 'semantics.alias-regex-location'));
});

t('前缀 location 里 alias 结尾一致不报', () => {
  assert.ok(!has('http { server { location /img/ { alias /var/www/img/; } } }', 'semantics.alias-trailing-slash'));
});

// ---------- 性能 ----------
t('有 http 块但没有 gzip', () => {
  assert.ok(has('http {\n sendfile on;\n server { listen 80; }\n}', 'performance.gzip-missing'));
});

t('有 gzip on 不报', () => {
  assert.ok(!has('http {\n gzip on;\n server { listen 80; }\n}', 'performance.gzip-missing'));
});

t('有 proxy_pass 但没设 proxy_http_version', () => {
  assert.ok(has('http { server { location / { proxy_pass http://up; } } }', 'performance.proxy-http-version'));
});

t('设了 proxy_http_version 1.1 不报', () => {
  const src = 'http { server { location / { proxy_pass http://up; proxy_http_version 1.1; } } }';
  assert.ok(!has(src, 'performance.proxy-http-version'));
});

t('worker_connections 过小', () => {
  assert.ok(has('events { worker_connections 256; }', 'performance.worker-connections-low'));
});

// ---------- 行号与排序 ----------
t('问题行号与真实行号一致', () => {
  const src = 'http {\n  server {\n    autoindex on;\n  }\n}';
  const issue = lintConfig(src).issues.find((i) => i.code === 'security.autoindex-on');
  assert.equal(issue.line, 3);
});

t('sortIssues 先按严重度再按行号', () => {
  const sorted = sortIssues([
    { severity: 'info', line: 1 },
    { severity: 'error', line: 9 },
    { severity: 'warn', line: 2 },
    { severity: 'error', line: 3 },
  ]);
  assert.deepEqual(sorted.map((i) => i.severity + i.line), ['error3', 'error9', 'warn2', 'info1']);
});

t('groupByCategory 分类完整', () => {
  const g = groupByCategory(lintConfig('http { server { location / { autoindex on; } } }').issues);
  assert.ok(g.security && g.security.length >= 1);
});

t('每条规则都有元数据', () => {
  for (const code of Object.keys(RULE_META)) {
    assert.ok(['error', 'warn', 'info'].includes(RULE_META[code].severity), code);
    assert.ok(RULE_META[code].category, code);
  }
});

t('引擎不包含 eval / new Function', () => {
  const src = new URL('../src/lib/nginx-config-lint.mjs', import.meta.url);
  const text = readFileSync(src, 'utf8');
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(code));
});

// ---------- Apache ----------
t('Apache 段落闭合正常', () => {
  assert.deepEqual(codes(page('  DocumentRoot /var/www'), 'apache').filter((c) => c.startsWith('syntax.')), []);
});

t('Apache 段落名不匹配', () => {
  assert.ok(has('<Directory /x>\n</Files>', 'syntax.section-mismatch', 'apache'));
});

t('Apache Options Indexes', () => {
  assert.ok(has(page('  <Directory /var/www>\n    Options Indexes FollowSymLinks\n  </Directory>'), 'security.apache-options-indexes', 'apache'));
});

t('Apache Options -Indexes 不报', () => {
  assert.ok(!has(page('  <Directory /var/www>\n    Options -Indexes +FollowSymLinks\n  </Directory>'), 'security.apache-options-indexes', 'apache'));
});

t('Apache 2.4 弃用写法 SSLProtocol all', () => {
  assert.ok(has(page('  SSLProtocol all -SSLv2'), 'deprecated.apache-ssl-protocol-all', 'apache'));
});

t('Apache Allow from 已废弃', () => {
  assert.ok(has(page('  <Directory /x>\n    Allow from 10.0.0.0/8\n  </Directory>'), 'deprecated.apache-allow-from', 'apache'));
});

t('Apache 443 缺 HSTS', () => {
  assert.ok(has(page('  Listen 443'), 'security.apache-missing-hsts', 'apache'));
});

t('Apache 干净配置零错误', () => {
  const src =
    '<VirtualHost *:80>\n  DocumentRoot /var/www\n  <Directory /var/www>\n    Options -Indexes +FollowSymLinks\n    Require all granted\n    Header always set Cache-Control "max-age=600"\n    AddOutputFilterByType DEFLATE text/html\n    ExpiresActive On\n  </Directory>\n</VirtualHost>\n';
  const r = lintConfig(src, { flavor: 'apache' });
  assert.equal(r.summary.error, 0);
  assert.equal(r.ok, true);
});

t('flavor 默认 nginx', () => {
  assert.equal(lintConfig('http {}').flavor, 'nginx');
});

﻿
// ---------- 新增：add_header 继承 ----------
t('location 里有 add_header 会覆盖 server 级安全头', () => {
  const src = 'http { server { add_header X-Frame-Options DENY always; location /api/ { add_header Cache-Control no-store; } } }';
  assert.ok(has(src, 'security.add-header-inherit'));
});

t('location 补齐全部头不报继承问题', () => {
  const src = 'http { server { add_header X-Frame-Options DENY always; location /api/ { add_header X-Frame-Options DENY always; add_header Cache-Control no-store; } } }';
  assert.ok(!has(src, 'security.add-header-inherit'));
});

// ---------- 新增：alias 穿越 / 隐藏文件 / 状态页 ----------
t('alias 穿越（location 无斜杠 + alias 有斜杠）', () => {
  assert.ok(has('http { server { location /static { alias /var/www/static/; } } }', 'security.alias-traversal'));
});

t('location 与 alias 都以斜杠结尾不报穿越', () => {
  assert.ok(!has('http { server { location /static/ { alias /var/www/static/; } } }', 'security.alias-traversal'));
});

t('根目录未封禁点文件', () => {
  assert.ok(has('http { server { listen 80; root /var/www/html; } }', 'security.hidden-file-exposed'));
});

t('已封禁点文件不报', () => {
  const src = 'http { server { listen 80; root /var/www/html; location ~ /[.](?!well-known/)[^/]+ { deny all; } } }';
  assert.ok(!has(src, 'security.hidden-file-exposed'));
});

t('stub_status 没有访问限制', () => {
  assert.ok(has('http { server { location /nginx_status { stub_status; } } }', 'security.stub-status-open'));
});

t('stub_status 有限制不报', () => {
  assert.ok(!has('http { server { location /nginx_status { stub_status; allow 10.0.0.0/8; deny all; } } }', 'security.stub-status-open'));
});

t('TLS 站点未显式关闭 server_tokens', () => {
  const src = 'http { server { listen 443 ssl; ssl_certificate a; ssl_certificate_key b; add_header Strict-Transport-Security "max-age=1" always; } }';
  assert.ok(has(src, 'security.server-tokens-default'));
});

t('server_tokens off 后不再提示', () => {
  const src = 'http { server_tokens off; server { listen 443 ssl; ssl_certificate a; ssl_certificate_key b; add_header Strict-Transport-Security "max-age=1" always; } }';
  assert.ok(!has(src, 'security.server-tokens-default'));
});

// ---------- 新增：性能 / 语义 / 冲突 ----------
t('静态资源 location 缺缓存', () => {
  assert.ok(has('http { server { location ~* [.](css|js|png)$ { root /var/www; } } }', 'performance.static-cache-missing'));
});

t('静态资源 location 配了 expires 不报', () => {
  assert.ok(!has('http { server { location ~* [.](css|js)$ { expires 30d; } } }', 'performance.static-cache-missing'));
});

t('多 server 缺 default_server', () => {
  const src = 'http { server { listen 80; server_name a.com; } server { listen 80; server_name b.com; } }';
  assert.ok(has(src, 'semantics.default-server-missing'));
});

t('标注了 default_server 不报', () => {
  const src = 'http { server { listen 80 default_server; server_name _; } server { listen 80; server_name b.com; } }';
  assert.ok(!has(src, 'semantics.default-server-missing'));
});

t('location 内 rewrite 用 last 提示', () => {
  assert.ok(has('http { server { location /a/ { rewrite ^/old/(.*)$ /new/$1 last; } } }', 'semantics.rewrite-last-in-location'));
});

t('location 内 rewrite 改写回自身前缀提示循环风险', () => {
  assert.ok(has('http { server { location /a/ { rewrite ^/a/(.*)$ /a/b/$1 last; } } }', 'semantics.rewrite-loop-risk'));
});

t('重复配置块', () => {
  const src = 'http { server { location /a/ { proxy_pass http://b; expires 1d; } location /c/ { proxy_pass http://b; expires 1d; } } }';
  assert.ok(has(src, 'conflict.duplicate-block'));
});

// ---------- 新增：版本兼容 ----------
t('1.20 不支持 http2 指令', () => {
  const r = lintConfig('http { server { listen 443 ssl; http2 on; } }', { version: '1.20' });
  assert.ok(r.issues.some((i) => i.code === 'deprecated.version-not-yet'));
});

t('1.27 已移除 http2_push', () => {
  const r = lintConfig('http { server { location / { http2_push /a.css; } } }', { version: '1.27' });
  assert.ok(r.issues.some((i) => i.code === 'deprecated.version-too-old'));
});

// ---------- 新增：评分 / 规则开关 / 修复示例 ----------
t('评分随问题增加而下降', () => {
  const clean = lintConfig('http { gzip on; sendfile on; expires 1d; open_file_cache max=100; server { listen 80; } }');
  const bad = lintConfig('http { server { location / { autoindex on; proxy_pass http://b; } } }');
  assert.ok(bad.score.overall < clean.score.overall);
});

t('关闭规则后不再报告', () => {
  const src = 'http { server { location /x { autoindex on; } } }';
  const r = lintConfig(src, { disabledRules: ['security.autoindex-on'] });
  assert.ok(!r.issues.some((i) => i.code === 'security.autoindex-on'));
});

t('问题带 fix 示例', () => {
  const r = lintConfig('http { server { location /x { autoindex on; } } }');
  const hit = r.issues.find((i) => i.code === 'security.autoindex-on');
  assert.ok(hit && hit.fix && hit.fix.bad && hit.fix.good);
});

// ---------- 新增：多文件合并 ----------
t('include 能被展开', () => {
  const merged = mergeFiles([
    { path: 'nginx.conf', content: 'http {\n include conf.d/app.conf;\n}' },
    { path: 'conf.d/app.conf', content: 'server { listen 80; autoindex on; }' },
  ]);
  assert.equal(merged.expanded, 1);
  assert.ok(lintConfig(merged.text).issues.some((i) => i.code === 'security.autoindex-on'));
});

t('展开不了 include 时保留原样并记录', () => {
  const merged = mergeFiles([{ path: 'nginx.conf', content: 'http {\n include mime.types;\n}' }]);
  assert.equal(merged.expanded, 0);
  assert.deepEqual(merged.missing, ['mime.types']);
});


﻿
// ---------- 报告导出 ----------
t('report html 自包含且含修复对比', () => {
  const r = lintConfig('http { server { location /x { autoindex on; } } }');
  const html = reportHtml(r, { flavor: 'nginx', version: 'mainline', generatedAt: '2026-12-02T10:00:00Z' }, {});
  assert.ok(html.indexOf('<!doctype html>') === 0);
  assert.ok(html.indexOf('<style>') > 0);
  assert.ok(html.indexOf('autoindex off') > 0, 'html should inline the suggested fix');
  assert.ok(html.indexOf('http://') < 0, 'html must not reference external resources');
});

t('report markdown 有标题/汇总/代码块', () => {
  const r = lintConfig('http { server { location /x { autoindex on; } } }');
  const md = reportMarkdown(r, { flavor: 'nginx', version: 'mainline' }, {});
  assert.ok(md.indexOf('# ') === 0);
  assert.ok(md.indexOf('```') > 0);
  assert.ok(md.indexOf('security.autoindex-on') > 0);
});

t('report json 结构稳定可解析', () => {
  const r = lintConfig('http { server { location /x { autoindex on; } } }');
  const payload = JSON.parse(reportJson(r, { flavor: 'nginx', version: '1.24' }));
  assert.equal(payload.tool, 'nginx-config-lint');
  assert.equal(payload.version, '1.24');
  assert.ok(Array.isArray(payload.issues) && payload.issues.length > 0);
  assert.ok(payload.issues[0].code && payload.issues[0].severity);
});

t('report 文件名带语言与时间戳', () => {
  const name = reportFilename({ flavor: 'apache', generatedAt: '2026-12-02T10:00:00Z' }, 'html');
  assert.match(name, /^config-lint-apache-\d{8}-\d{4}\.html$/);
  const built = buildReport('md', { summary: {}, issues: [], score: null, stats: {} }, { flavor: 'nginx' }, {});
  assert.ok(built.filename.endsWith('.md'));
  assert.equal(built.mime.indexOf('text/markdown'), 0);
});

t('report 空问题列表也有结论行', () => {
  const r = lintConfig('http { access_log /var/log/nginx/a.log; gzip on; sendfile on; expires 1d; open_file_cache max=10; server_tokens off; server { listen 80; } }');
  const html = reportHtml(r, {}, { noIssues: 'NOISSUES' });
  assert.ok(html.indexOf('NOISSUES') > 0);
});



// ---------- 编辑增强（格式化 / 忽略 / 预设 / 修复 / 复杂度 / 自定义规则） ----------
t('formatConfig 统一缩进', () => {
  const out = formatConfig('http{server{listen 80;}}');
  assert.equal(out.text, 'http {\n    server {\n        listen 80;\n    }\n}\n');
});

t('formatConfig 对已规范配置不产生改动', () => {
  const neat = 'http {\n    server {\n        listen 80;\n    }\n}';
  assert.equal(formatConfig(neat).changed, 0);
});

t('parseIgnores 识别 next-line / 整文件', () => {
  const ig = parseIgnores('a; # nginx-lint-disable-next-line\nb;');
  assert.deepEqual([...ig.lines], [2]);
  assert.equal(parseIgnores('# nginx-lint-disable security.autoindex-on').wholeFile, true);
});

t('注释忽略生效于 lint 结果', () => {
  const src = 'http {\n server {\n  server_tokens on;\n  # nginx-lint-disable-next-line\n  autoindex on;\n }\n}';
  const raw = lintConfig(src).issues.map((i) => i.code);
  const filtered = lintConfig(src, { ignoreInfo: parseIgnores(src) }).issues.map((i) => i.code);
  assert.ok(raw.includes('security.autoindex-on'));
  assert.ok(!filtered.includes('security.autoindex-on'));
});

t('presetDisabledRules 各档位递减', () => {
  const rules = listRules();
  const all = presetDisabledRules('all', rules).length;
  const prod = presetDisabledRules('prod', rules).length;
  const minimal = presetDisabledRules('minimal', rules).length;
  assert.equal(all, 0);
  assert.ok(prod > 0 && minimal > prod);
});

t('planFix + applyFixes 能消掉问题', () => {
  const src = 'http {\n    server {\n        server_tokens on;\n        autoindex on;\n    }\n}';
  const before = lintConfig(src);
  const plans = before.issues.map((i) => planFix(i, src)).filter(Boolean);
  const out = applyFixes(src, plans);
  const after = lintConfig(out.text);
  assert.ok(after.summary.total < before.summary.total);
  assert.ok(out.text.includes('server_tokens off;'));
  assert.ok(out.text.includes('autoindex off;'));
});

t('applyFixes 不会因行号漂移丢补丁', () => {
  const src = Array.from({ length: 10 }, (_, i) => 'l' + (i + 1)).join('\n');
  const out = applyFixes(src, [
    { kind: 'insert', at: 2, lines: ['a'] },
    { kind: 'insert', at: 2, lines: ['b'] },
    { kind: 'replace', line: 3, lines: ['x'] },
    { kind: 'swap', a: 6, b: 7 },
  ]);
  assert.equal(out.applied, 4);
  // insert at=2 表示插在第 2 行之前；replace line=3 把原第 3 行换成 x
  assert.deepEqual(out.text.split('\n').slice(0, 6), ['l1', 'a', 'b', 'l2', 'x', 'l4']);
});

t('analyzeComplexity 统计块与规则', () => {
  const src = 'http {\n server {\n  location /a/ { rewrite ^/a/(.*)$ /b/$1 break; }\n  location ~ x { }\n }\n}';
  const cx = analyzeComplexity(src);
  assert.equal(cx.serverBlocks, 1);
  assert.equal(cx.locationBlocks, 2);
  assert.equal(cx.regexLocations, 1);
  assert.equal(cx.rewrites, 1);
});

t('自定义规则导入与命中', () => {
  const parsed = parseCustomRules(JSON.stringify([{ code: 'team.no-root', pattern: 'root\\s+/root', severity: 'error', message: 'no' }]));
  assert.equal(parsed.ok, true);
  const res = lintConfig('server { root /root/www; }', { customRules: parsed.rules });
  assert.ok(res.issues.some((i) => i.code === 'team.no-root'));
});

t('非法自定义规则被拒绝', () => {
  assert.equal(parseCustomRules('not json').ok, false);
  assert.equal(parseCustomRules(JSON.stringify([{ pattern: '(' }])).ok, false);
});

// ---------- 协同纯函数 ----------
t('邀请码往返一致', () => {
  const ticket = { t: 'offer', s: 'abc123', n: 'A', d: { type: 'offer', sdp: 'v=0' } };
  assert.deepEqual(decodeTicket(encodeTicket(ticket)), ticket);
  assert.equal(decodeTicket('!!!'), null);
});

t('newSessionId 长度与字符集', () => {
  const id = newSessionId(() => 0.42);
  assert.equal(id.length, 6);
  assert.match(id, /^[abcdefghijkmnpqrstuvwxyz23456789]{6}$/);
});

t('diffLines 标记新增行', () => {
  const d = diffLines('a\nb', 'a\nb\nc');
  assert.equal(d.lines.length, 3);
  assert.equal(d.lines[2].kind, 'added');
});

t('mergeRemote 版本号大者优先', () => {
  assert.ok(mergeRemote({ version: 1, peerId: 'a' }, { text: 'x', version: 2, peerId: 'b' }));
  assert.equal(mergeRemote({ version: 3, peerId: 'a' }, { text: 'x', version: 2, peerId: 'b' }), null);
});

t('buildPayload / parsePayload 往返', () => {
  const raw = buildPayload('hello', { start: 1, end: 2 }, 5, 'p1');
  const data = parsePayload(raw);
  assert.equal(data.text, 'hello');
  assert.equal(data.v, 5);
  assert.equal(data.p, 'p1');
  assert.equal(parsePayload('nope'), null);
});


// ---------- main 上下文（回归：error_log 误报） ----------
t('error_log 可以放在 main', () => {
  const src = 'user nginx;\nworker_processes auto;\nerror_log /var/log/nginx/error.log;\npid /run/nginx.pid;\nevents {\n    worker_connections 2048;\n}\nhttp {\n}';
  assert.deepEqual(
    lintConfig(src).issues.filter((i) => i.code === 'syntax.wrong-context').map((i) => i.line),
    [],
  );
});

t('include 可以放在 main', () => {
  const src = 'include /usr/share/nginx/modules/*.conf;\nhttp { }';
  assert.deepEqual(
    lintConfig(src).issues.filter((i) => i.code === 'syntax.wrong-context'),
    [],
  );
});

t('server 块直接放在 main 只报一次', () => {
  const hits = lintConfig('server { listen 80; }').issues.filter((i) => i.code === 'syntax.wrong-context');
  assert.equal(hits.length, 1);
});

t('gzip 放在 main 仍然报错（真错误）', () => {
  const hits = lintConfig('gzip on;').issues.filter((i) => i.code === 'syntax.wrong-context');
  assert.equal(hits.length, 1);
});


// ---------- 真实生产配置回归（E:/git/n_nginx_redis） ----------
t('upstream 里的 server 是成员声明，不报 missing-block', () => {
  const src = 'http {\n    upstream be {\n        server 1.1.1.1:80;\n        server 1.1.1.2:80;\n    }\n    server { listen 80; }\n}';
  const codes = lintConfig(src).issues.map((i) => i.code);
  assert.ok(!codes.includes('syntax.missing-block'), '不可把 upstream 成员当 server 块');
  assert.ok(!codes.includes('syntax.wrong-context'), 'upstream 成员不该报上下文错误');
});

t('stream 段里的 upstream / proxy_pass 不按 HTTP 规则校验', () => {
  const src = 'stream {\n    upstream redis {\n        server 127.0.0.1:1025;\n    }\n    server {\n        listen 10025;\n        proxy_pass redis;\n    }\n}';
  const bad = lintConfig(src).issues.filter((i) => i.code === 'syntax.wrong-context' || i.code === 'syntax.invalid-value');
  assert.deepEqual(bad, []);
});

t('ssl_ciphers 的 !MD5 是排除项，不算弱算法', () => {
  assert.ok(!lintConfig('http { server { ssl_ciphers HIGH:!aNULL:!MD5; } }').issues.some((i) => i.code === 'security.ssl-ciphers-weak'));
  assert.ok(lintConfig('http { server { ssl_ciphers HIGH:RC4; } }').issues.some((i) => i.code === 'security.ssl-ciphers-weak'));
});

t('同域名不同端口不算 server_name 冲突', () => {
  const src = 'http {\n server { listen 8081; server_name a.com; }\n server { listen 8082; server_name a.com; }\n}';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'syntax.duplicate-server-name'));
});

t('同端口同域名才算 server_name 冲突', () => {
  const src = 'http {\n server { listen 80; server_name a.com; }\n server { listen 80; server_name a.com; }\n}';
  assert.ok(lintConfig(src).issues.some((i) => i.code === 'syntax.duplicate-server-name'));
});

t('仅端口不同的 server 不算重复块', () => {
  const src = 'http {\n server { listen 8081; proxy_pass http://a:1; }\n server { listen 8082; proxy_pass http://a:2; }\n}';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'conflict.duplicate-block'));
});

t('TLS server 未配 ssl_protocols 会提示', () => {
  const src = 'http {\n server { listen 443 ssl; ssl_certificate a; ssl_certificate_key b; }\n}';
  assert.ok(lintConfig(src).issues.some((i) => i.code === 'security.ssl-protocols-unset'));
});

t('配了 ssl_protocols 就不再提示', () => {
  const src = 'http {\n ssl_protocols TLSv1.2 TLSv1.3;\n server { listen 443 ssl; ssl_certificate a; ssl_certificate_key b; }\n}';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.ssl-protocols-unset'));
});


// ---------- 用户实测反馈修复（第 12 轮） ----------
t('server_name 含逗号会报错', () => {
  const hit = lintConfig('http { server { listen 80; server_name a.com, b.com; } }').issues.filter((i) => i.code === 'syntax.server-name-comma');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].params.serverName, 'a.com,');
});

t('正常的 server_name 不报逗号问题', () => {
  assert.ok(!lintConfig('http { server { listen 80; server_name a.com b.com; } }').issues.some((i) => i.code === 'syntax.server-name-comma'));
});

t('if 里写 add_header 会提示', () => {
  const src = 'http { server { location / { if ($x = y) { add_header A b; } } } }';
  assert.ok(lintConfig(src).issues.some((i) => i.code === 'semantics.add-header-in-if'));
});

t('没有 access_log 会提示', () => {
  const src = 'http { log_format m "$remote_addr"; server { listen 80; } }';
  assert.ok(lintConfig(src).issues.some((i) => i.code === 'performance.access-log-missing'));
});

t('有 access_log 就不提示', () => {
  const src = 'http { access_log /var/log/a.log; server { listen 80; } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'performance.access-log-missing'));
});

t('仅端口/域名不同的 server 不再判为完全重复', () => {
  const src = 'http {\n server { listen 8081; server_name a.com; location / { proxy_pass http://x:1; } }\n server { listen 8082; server_name b.com; location / { proxy_pass http://x:1; } }\n}';
  const r = lintConfig(src);
  assert.ok(!r.issues.some((i) => i.code === 'conflict.duplicate-block'), '不可判为完全重复');
});

t('结构相同的 server 判为模板化（不是重复）', () => {
  const body = 'server { listen P; server_name N; ssl_certificate c; location / { proxy_pass http://B; } }';
  const src = 'http {\n ' + [1, 2, 3].map((i) => body.replace('P', String(8000 + i)).replace('N', 'h' + i + '.com').replace('B', 'x:' + i)).join('\n ') + '\n}';
  const r = lintConfig(src);
  const tpl = r.issues.find((i) => i.code === 'conflict.template-servers');
  assert.ok(tpl, '应提示模板化');
  assert.equal(tpl.params.count, '3');
  assert.ok(!r.issues.some((i) => i.code === 'conflict.duplicate-block'));
});

t('问题对象带该行真实原文', () => {
  const r = lintConfig('http {\n  server {\n    autoindex on;\n  }\n}');
  const hit = r.issues.find((i) => i.code === 'security.autoindex-on');
  assert.equal(hit.original, 'autoindex on;');
});


// ---------- 第 13 轮：版本适配 / stream ACL / 3DES ----------
t('1.20 上 listen ... http2 不报弃用', () => {
  const src = 'http { server { listen 443 ssl http2; } }';
  assert.ok(!lintConfig(src, { version: '1.20' }).issues.some((i) => i.code === 'deprecated.http2-listen'));
  assert.ok(!lintConfig(src, { version: '1.18' }).issues.some((i) => i.code === 'deprecated.http2-listen'));
});

t('1.26 起才报 http2 参数弃用', () => {
  const src = 'http { server { listen 443 ssl http2; } }';
  assert.ok(lintConfig(src, { version: '1.26' }).issues.some((i) => i.code === 'deprecated.http2-listen'));
  assert.ok(lintConfig(src, { version: 'mainline' }).issues.some((i) => i.code === 'deprecated.http2-listen'));
});

t('stream 转发端口无 allow/deny 会报', () => {
  const src = 'stream {\n upstream r { server 127.0.0.1:1025; }\n server { listen 10025; proxy_pass r; }\n}';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.stream-no-acl');
  assert.ok(hit, '应提示 stream 无访问控制');
  assert.equal(hit.params.count, '1');
});

t('stream 级 allow/deny 后不再报', () => {
  const src = 'stream {\n allow 192.168.1.0/24;\n deny all;\n server { listen 10025; proxy_pass r; }\n}';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.stream-no-acl'));
});

t('server 级 allow/deny 后不再报', () => {
  const src = 'stream {\n server {\n  listen 10025;\n  proxy_pass r;\n  allow 10.0.0.0/8;\n  deny all;\n }\n}';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.stream-no-acl'));
});

t('HIGH 别名未排除 3DES 会提示且只报一条', () => {
  const one = 'http { server { ssl_ciphers HIGH:!aNULL:!MD5; } }';
  assert.ok(lintConfig(one).issues.some((i) => i.code === 'security.ssl-ciphers-high-3des'));
  const many = 'http {\n server { ssl_ciphers HIGH:!aNULL:!MD5; }\n server { ssl_ciphers HIGH:!aNULL:!MD5; }\n server { ssl_ciphers HIGH:!aNULL:!MD5; }\n}';
  assert.equal(lintConfig(many).issues.filter((i) => i.code === 'security.ssl-ciphers-high-3des').length, 1);
});

t('排除 3DES 后不再提示', () => {
  const src = 'http { server { ssl_ciphers HIGH:!aNULL:!MD5:!3DES:!RC4; } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.ssl-ciphers-high-3des'));
});

t('access_log 缺失锚到被注释的那一行', () => {
  const src = 'http {\n    log_format main "$remote_addr";\n    # access_log /var/log/a.log main;\n    server { listen 80; }\n}';
  const hit = lintConfig(src).issues.find((i) => i.code === 'performance.access-log-missing');
  assert.equal(hit.line, 3);
});


t('邀请码分片可拼回', () => {
  const longStr = 'x'.repeat(2000);
  const parts = splitCode(longStr, 800);
  assert.equal(parts.length, 3);
  assert.ok(parts[0].indexOf('NL1/3 ') === 0);
  const joined = joinCode(parts.join('\n'));
  assert.equal(joined.total, 3);
  assert.equal(joined.complete, true);
  assert.equal(joined.code.length, 2000);
});

t('短码不分片', () => {
  const parts = splitCode('abc', 800);
  assert.equal(parts.length, 1);
  assert.equal(joinCode('abc').total, 1);
  assert.equal(joinCode('abc').complete, true);
});


// ---------- 第 15 轮：多人合并 / ICE 配置 ----------
t('Lamport 时钟单调递增', () => {
  const a = nextClock({ lc: 3, seq: 1 }, null);
  assert.equal(a.lc, 4);
  const b = nextClock(a, { lc: 9, seq: 2 });
  assert.equal(b.lc, 10);
  assert.equal(b.seq, 3);
});

t('远端更新判定：时钟大者赢', () => {
  assert.equal(remoteIsNewer({ lc: 1, seq: 1, peerId: 'a' }, { text: 'x', lc: 2, seq: 0, peerId: 'b' }), true);
  assert.equal(remoteIsNewer({ lc: 3, seq: 0, peerId: 'a' }, { text: 'x', lc: 2, seq: 9, peerId: 'b' }), false);
  assert.equal(remoteIsNewer({ lc: 2, seq: 1, peerId: 'a' }, { text: 'x', lc: 2, seq: 1, peerId: 'b' }), true);
});

t('载荷带 Lamport 时钟', () => {
  const p = parsePayload(buildPayload('hello', null, { lc: 7, seq: 3 }, 'p1', 'base'));
  assert.equal(p.lc, 7);
  assert.equal(p.sq, 3);
  assert.equal(p.base, 'base');
});

t('ICE 配置解析与校验', () => {
  const r = parseIceInput(['stun:a.com:3478', 'turn:t.com:3478 | u | p', 'turn:bad'].join('\n'));
  assert.equal(r.servers.length, 2);
  assert.equal(r.errors.length, 1);
  assert.equal(r.servers[1].username, 'u');
});

t('TURN 缺少凭据会被标记', () => {
  const r = parseIceInput('turn:t.com:3478 | u');
  assert.equal(r.errors[0].reason, 'TURN_NEEDS_CREDENTIALS');
});

t('buildIceServers 去重并保留默认 STUN', () => {
  const all = buildIceServers([{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.equal(all.length, 1);
});

t('SDP 候选类型识别', () => {
  const info = analyzeSdp(['a=candidate:1 1 udp 1 1.2.3.4 5 typ host', 'a=candidate:2 1 udp 1 5.6.7.8 9 typ srflx'].join('\n'));
  assert.equal(info.host, 1);
  assert.equal(info.srflx, 1);
  assert.equal(info.hasNatHole, true);
});


// ---------- 第 19 轮：测试报告核对修复 ----------
t('多行注释 /* */ 不触发解析错误', () => {
  const src = ['http {', '/* server {', '    listen 80;', '    location /x { return 200; }', '} */', '  server { listen 80; }', '}'].join('\n');
  const codes = lintConfig(src).issues.map((i) => i.code);
  assert.ok(!codes.includes('syntax.missing-semicolon'), '/* 不应被判为漏分号');
  assert.ok(!codes.includes('syntax.wrong-context'), '注释里的 server 不应报上下文错误');
});

t('upstream 的 ip_hash / least_conn 无参不报 missing-arg', () => {
  const src = 'http {\n upstream be {\n  ip_hash;\n  server 127.0.0.1:8081;\n }\n server { listen 80; }\n}';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'syntax.missing-arg'));
});

t('location 内 if 报 if-is-evil', () => {
  const src = 'http { server { location /t { if ($request_method = POST) { return 405; } } } }';
  assert.ok(lintConfig(src).issues.some((i) => i.code === 'semantics.if-is-evil'));
});

t('server 层 if 不报 if-is-evil', () => {
  const src = 'http { server { if ($host != $server_name) { return 301 x; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'semantics.if-is-evil'));
});

t('alias 均带斜杠不报穿越', () => {
  const src = 'http { server { location /assets/ { alias /var/www/static/; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.alias-traversal'));
});

t('access_log 变量路径不报 invalid-value', () => {
  const src = 'http { server { access_log /var/log/nginx/$host.log main; } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'syntax.invalid-value'));
});


// ---------- 第 21 轮：一键修复覆盖面扩展 ----------
t('ssl-protocols-weak 可一键修复', () => {
  const src = 'http { server { ssl_protocols TLSv1 TLSv1.1 TLSv1.2; } }';
  const r = lintConfig(src);
  const hit = r.issues.find((i) => i.code === 'security.ssl-protocols-weak');
  const plan = planFix(hit, src);
  assert.ok(plan, '应有修复方案');
  assert.ok(applyFixes(src, [plan]).text.indexOf('TLSv1.2 TLSv1.3') >= 0);
});

t('ssl-ciphers-weak 可一键修复为安全套件', () => {
  const src = 'http { server { ssl_ciphers HIGH:RC4:3DES; } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.ssl-ciphers-weak');
  const plan = planFix(hit, src);
  assert.ok(plan);
  assert.ok(applyFixes(src, [plan]).text.indexOf('ECDHE') >= 0);
});

t('rewrite last 可一键改为 break', () => {
  const src = 'http { server { location /a/ { rewrite ^/a/(.*)$ /b/$1 last; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'semantics.rewrite-last-in-location');
  const plan = planFix(hit, src);
  assert.ok(plan);
  assert.ok(applyFixes(src, [plan]).text.indexOf('break;') >= 0);
});

t('alias 斜杠不匹配可一键修复', () => {
  const src = ['http {', '  server {', '    location /img/ {', '      alias /var/www/img;', '    }', '  }', '}'].join('\n');
  const hit = lintConfig(src).issues.find((i) => i.code === 'semantics.alias-trailing-slash');
  const plan = planFix(hit, src);
  assert.ok(plan);
  assert.ok(applyFixes(src, [plan]).text.indexOf('/var/www/img/;') >= 0);
});

t('default-server-missing 可一键加 default_server', () => {
  const src = ['http {', '  server {', '    listen 80;', '    server_name a.com;', '  }', '  server {', '    listen 80;', '    server_name b.com;', '  }', '}'].join('\n');
  const hit = lintConfig(src).issues.find((i) => i.code === 'semantics.default-server-missing');
  const plan = planFix(hit, src);
  assert.ok(plan);
  assert.ok(applyFixes(src, [plan]).text.indexOf('default_server') >= 0);
});

t('stub-status-open 可一键加访问限制', () => {
  const src = 'http { server { location /status { stub_status; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.stub-status-open');
  const plan = planFix(hit, src);
  assert.ok(plan);
  assert.ok(applyFixes(src, [plan]).text.indexOf('deny all') >= 0);
});

t('hidden-file-exposed 可一键加封禁规则', () => {
  const src = 'http { server { listen 80; root /var/www/html; } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.hidden-file-exposed');
  const plan = planFix(hit, src);
  assert.ok(plan);
  assert.ok(applyFixes(src, [plan]).text.indexOf('deny all') >= 0);
});

t('version-not-yet 不提供自动修复（改了会启动失败）', () => {
  const src = 'http { server { http2 on; } }';
  const hit = lintConfig(src, { version: '1.22' }).issues.find((i) => i.code === 'deprecated.version-not-yet');
  assert.ok(hit);
  assert.equal(planFix(hit, src), null);
});


// ---------- 第 22 轮：三个漏报 + 两个精度优化 ----------
t('alias 都无斜杠报穿越（warn, mode=no-slash）', () => {
  const src = ['http {', '  server {', '    location /static {', '      alias /var/www/assets;', '    }', '  }', '}'].join('\n');
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.alias-traversal');
  assert.ok(hit, '应报 alias 穿越');
  assert.equal(hit.severity, 'warn');
  assert.equal(hit.params.mode, 'no-slash');
});

t('alias loc无斜杠+alias有斜杠也报 error', () => {
  const src = 'http { server { location /static { alias /var/www/assets/; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.alias-traversal');
  assert.ok(hit);
  assert.equal(hit.severity, 'error');
});

t('alias 都带斜杠不报', () => {
  const src = 'http { server { location /static/ { alias /var/www/assets/; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.alias-traversal'));
});

t('proxy_pass keep-strip 场景报语义提示', () => {
  const src = 'http { server { location /api3 { proxy_pass http://127.0.0.1:8080/; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'semantics.proxy-pass-trailing-slash');
  assert.ok(hit, '应报 keep-strip');
  assert.equal(hit.params.mode, 'keep-strip');
});

t('proxy_pass 透传（无 URI）不报', () => {
  const src = 'http { server { location /api2/ { proxy_pass http://127.0.0.1:8080; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'semantics.proxy-pass-trailing-slash'));
});

t('HSTS 按 server 粒度：一个 server 有 HSTS，另一个 HTTPS 无仍报', () => {
  const src = ['http {', '  server {', '    listen 80;', '    add_header Strict-Transport-Security "x" always;', '  }', '  server {', '    listen 443 ssl;', '    server_name b.com;', '  }', '}'].join('\n');
  const hits = lintConfig(src).issues.filter((i) => i.code === 'security.missing-hsts');
  assert.equal(hits.length, 1, '无 HSTS 的 HTTPS server 应报 1 次');
});

t('http 级 HSTS 全体继承不报', () => {
  const src = ['http {', '  add_header Strict-Transport-Security "x" always;', '  server { listen 443 ssl; }', '  server { listen 443 ssl; }', '}'].join('\n');
  assert.equal(lintConfig(src).issues.filter((i) => i.code === 'security.missing-hsts').length, 0);
});

t('add_header 继承检测列出全部丢失头', () => {
  const src = ['http {', '  add_header X-Frame-Options DENY always;', '  add_header X-Content-Type-Options nosniff always;', '  add_header X-XSS-Protection "1" always;', '  server {', '    add_header Strict-Transport-Security "x" always;', '    location /api {', '      add_header Content-Type application/json;', '    }', '  }', '}'].join('\n');
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.add-header-inherit');
  assert.ok(hit);
  assert.equal(hit.params.count, '3', '只对 5 个 interesting headers 报差集，strict-transport-security 不在列表内');
  assert.ok(hit.params.missing.indexOf('x-frame-options') >= 0);
});

// ============================================================
// Gixy 对齐测试矩阵（gixy-align）
// 依据 Gixy (yandex/gixy master) 语义重写三组规则的验收用例。
// 命名带 gixy-align 前缀便于识别；预期部分用例在 client 未完成时会 FAIL。
// ============================================================

// ---------- alias 矩阵：前缀 location × alias 斜杠 ----------
t('gixy-align: location /static + alias /var/www/static/ → alias-traversal error', () => {
  const src = 'http { server { location /static { alias /var/www/static/; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.alias-traversal');
  assert.ok(hit, '应报 alias 穿越');
  assert.equal(hit.severity, 'error');
});

t('gixy-align: location /static + alias /var/www/static → alias-traversal warn (mode=no-slash)', () => {
  const src = 'http { server { location /static { alias /var/www/static; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.alias-traversal');
  assert.ok(hit, '应报 alias 穿越');
  assert.equal(hit.severity, 'warn');
  assert.equal(hit.params.mode, 'no-slash');
});

t('gixy-align: location /static/ + alias /var/www/static/ → 无问题', () => {
  const src = 'http { server { location /static/ { alias /var/www/static/; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.alias-traversal'));
});

t('gixy-align: location /static/ + alias /var/www/static → alias-trailing-slash', () => {
  const src = 'http { server { location /static/ { alias /var/www/static; } } }';
  assert.ok(has(src, 'semantics.alias-trailing-slash'));
});

t('gixy-align: location ^~ /static + alias /var/www/static/ → alias-traversal (Gixy 对 ^~ 也查)', () => {
  const src = 'http { server { location ^~ /static { alias /var/www/static/; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.alias-traversal');
  assert.ok(hit, 'Gixy 对 ^~ 前缀 location 也查穿越');
  assert.equal(hit.severity, 'error');
});

t('gixy-align: location = /static + alias /var/www/static/ → 完全豁免（exact）', () => {
  const src = 'http { server { location = /static { alias /var/www/static/; } } }';
  const codes = lintConfig(src).issues.map((i) => i.code);
  assert.ok(!codes.includes('security.alias-traversal'), 'exact location 豁免穿越检查');
  assert.ok(!codes.includes('semantics.alias-trailing-slash'), 'exact location 豁免斜杠匹配检查');
});

t('gixy-align: location = /static.gif + alias /var/www/static.gif → 完全豁免', () => {
  const src = 'http { server { location = /static.gif { alias /var/www/static.gif; } } }';
  const codes = lintConfig(src).issues.map((i) => i.code);
  assert.ok(!codes.includes('security.alias-traversal'));
  assert.ok(!codes.includes('semantics.alias-trailing-slash'));
});

t('gixy-align: location ~ \\.jpg$ + alias → alias-regex-location（保持）', () => {
  const src = 'http { server { location ~ \\.jpg$ { alias /var/www/; } } }';
  assert.ok(has(src, 'semantics.alias-regex-location'));
});

t('gixy-align: location ~* \\.JPG$ + alias → alias-regex-location（保持）', () => {
  const src = 'http { server { location ~* \\.JPG$ { alias /var/www/; } } }';
  assert.ok(has(src, 'semantics.alias-regex-location'));
});

// ---------- proxy_pass 矩阵 ----------
t('gixy-align: location = /api + proxy_pass http://up/v1; → 不报 prefix-mismatch（exact 豁免）', () => {
  const src = 'http { server { location = /api { proxy_pass http://up/v1; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'semantics.proxy-pass-trailing-slash'), 'exact location 豁免 trailing-slash 检查');
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'semantics.proxy-pass-uri-ignored'), 'exact location 不报 uri-ignored');
});

t('gixy-align: location /api/ + proxy_pass unix:/tmp/backend.sock; → 不报 proxy-pass-*', () => {
  const src = 'http { server { location /api/ { proxy_pass unix:/tmp/backend.sock; } } }';
  const codes = lintConfig(src).issues.map((i) => i.code);
  assert.ok(!codes.some((c) => c.startsWith('semantics.proxy')), 'unix: socket 目标跳过 proxy_pass 检查');
});

t('gixy-align: location /api/ + proxy_pass http://up; → 不报（透传）', () => {
  const src = 'http { server { location /api/ { proxy_pass http://up; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'semantics.proxy-pass-trailing-slash'));
});

t('gixy-align: location /api/ + proxy_pass http://up/app; → proxy-pass-trailing-slash（保持）', () => {
  const src = 'http { server { location /api/ { proxy_pass http://up/app; } } }';
  assert.ok(has(src, 'semantics.proxy-pass-trailing-slash'));
});

t('gixy-align: location ~ \\.php$ + proxy_pass http://up/x; → proxy-pass-uri-ignored（保持）', () => {
  const src = 'http { server { location ~ \\.php$ { proxy_pass http://up/x; } } }';
  assert.ok(has(src, 'semantics.proxy-pass-uri-ignored'));
});

// ---------- add_header 继承矩阵 ----------
t('gixy-align: server 有 X-Frame-Options + location 有 Cache-Control → add-header-inherit, missing 含 X-Frame-Options', () => {
  const src = 'http { server { add_header X-Frame-Options DENY always; location /api/ { add_header Cache-Control no-store; } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.add-header-inherit');
  assert.ok(hit, '应报 add_header 继承缺失');
  assert.ok(hit.params.missing.indexOf('x-frame-options') >= 0, 'missing 应含 x-frame-options');
});

t('gixy-align: server 有 X-Powered-By（非 interesting）+ location 只有 Cache-Control → 不报', () => {
  const src = 'http { server { add_header X-Powered-By byme always; location /api/ { add_header Cache-Control no-store; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.add-header-inherit'), '非 interesting header 不参与差集比较');
});

t('gixy-align: server 有 X-Frame-Options + if 块里有 add_header Cache-Control → 报（if 参与）', () => {
  const src = 'http { server { add_header X-Frame-Options DENY always; location /api/ { if ($x = y) { add_header Cache-Control no-store; } } } }';
  const hit = lintConfig(src).issues.find((i) => i.code === 'security.add-header-inherit');
  assert.ok(hit, 'if 块里的 add_header 也参与继承比较');
});

t('gixy-align: location 无参数（畸形配置）不报穿越', () => {
  const src = 'http { server { location { alias /var/www/static/; } } }';
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'security.alias-traversal'), '空 location 不报穿越（nginx -t 会拒，属畸形配置）');
  assert.ok(!lintConfig(src).issues.some((i) => i.code === 'semantics.alias-trailing-slash'), '空 location 也不报斜杠不匹配');
});

t('gixy-align: severity 白名单收敛——所有 issue.severity 均为合法值且 warn 计分正确', () => {
  // alias-traversal 两种 mode：带斜杠 error、不带 warn；确认 override 路径产出的 severity
  // 全部落在白名单内，且 warn 计入 scoreOf（weight 7，非静默 0 分）
  const src = 'http { server { location /static { alias /var/www/static/; } location /img { alias /var/www/img; } } }';
  const issues = lintConfig(src).issues.filter((i) => i.code === 'security.alias-traversal');
  assert.equal(issues.length, 2, '两种 mode 各报一条');
  assert.equal(issues[0].severity, 'error', 'alias 带斜杠 → error');
  assert.equal(issues[1].severity, 'warn', 'alias 不带斜杠 → warn');
  for (const it of issues) assert.ok(SEVERITY_WHITELIST.has(it.severity), 'severity 必须在白名单内');
  const scored = scoreOf(lintConfig(src).issues);
  assert.ok(scored.security < 100, 'error+warn 均计入 security 扣分，不静默归零');
});

console.log('[test-nginx-lint] ' + pass + ' assertions passed.');
